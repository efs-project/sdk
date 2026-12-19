/**
 * fetchVerified - the off-chain fetch/verify/mirror engine. Given an ordered
 * list of mirror URIs and an attested `contentHash`, try each transport and
 * gateway in order with a per-attempt timeout and sequential failover, read the
 * full bytes under a hard size cap, hash them, and report a trust-relative
 * `VerificationStatus`. Freeze-independent: nothing here touches attestations.
 *
 * Security doctrine (future-proofing.md §2/§4):
 *   - Verify before trust: hash the full bytes against `contentHash`; a CID or a
 *     gateway's word is never trusted. (A raw CIDv1 shares the canonical sha2-256
 *     digest — specs/10 §4 — but dag-pb/chunked CIDs do not; the CID stays a
 *     locator, never a verification input, in this engine.)
 *   - nosniff: NEVER decide handling from the response `Content-Type`. We return
 *     the declared type as informational only and never execute fetched bytes.
 *   - Hard size cap: stream and abort past the cap to defend against zip-bombs
 *     and error-page poisoning (an HTML 404 body would otherwise hash-mismatch
 *     silently after a large download).
 *   - SSRF guard: block private/loopback/link-local/metadata hosts (Node is
 *     where it bites; the browser guards itself).
 *   - AbortSignal: the caller can cancel the whole operation.
 */

import { type ContentHash, type VerificationStatus, verifyContent } from '../content/hash.js'
import type { TransportName } from '../types.js'
import { type SsrfGuardOptions, checkSsrf } from './ssrf.js'
import {
  type GatewayCandidate,
  type ResolveOptions,
  type ResolvedTransport,
  TRANSPORT,
  resolveTransport,
  summarizeUri,
  transportCandidates,
  transportKeyForScheme,
  uriScheme,
  validateSwarmGateways,
} from './transport.js'
import { Web3MirrorSkippedError, web3MirrorSkip } from './web3.js'

/** True when a response URL is present and on another origin than the request
 * (an unparseable one counts as crossed). Absent or empty means unknown (test
 * doubles, some fetch polyfills) and is not treated as a redirect. */
function crossOrigin(responseUrl: string | undefined, requested: URL): boolean {
  if (typeof responseUrl !== 'string' || responseUrl === '') return false
  try {
    return new URL(responseUrl).origin !== requested.origin
  } catch {
    return true
  }
}

/** Default per-attempt timeout (ms). */
export const DEFAULT_TIMEOUT_MS = 10_000
/** The platform timer ceiling (2^31 − 1 ms ≈ 24.8 days): `setTimeout` with a
 * larger delay TRUNCATES to ~1 ms (Node emits TimeoutOverflowWarning), which
 * would abort every attempt immediately — so it is the validation bound. */
export const MAX_TIMEOUT_MS = 2_147_483_647
/** Default hard size cap (bytes) ~50 MB. */
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024

/** A mirror to try: a bare URI or an object carrying one. */
export type Mirror = string | { uri: string }

function mirrorUri(m: Mirror): string {
  return typeof m === 'string' ? m : m.uri
}

/**
 * Resolve a `web3://` mirror URI to its on-chain (SSTORE2) bytes. Injected by the
 * read path (which threads its `publicClient` into {@link readWeb3Bytes}); the
 * mirror engine itself stays chain-free. Absent ⇒ `web3://` mirrors are recorded as
 * a failed attempt (the original NotImplemented seam), so a later mirror can win.
 */
export type Web3Reader = (
  uri: string,
  opts?: { maxBytes?: number; signal?: AbortSignal },
) => Promise<Uint8Array>

/** Options for {@link fetchVerified}. */
export type FetchVerifiedOptions = ResolveOptions &
  SsrfGuardOptions & {
    /** Per-attempt timeout in ms (default {@link DEFAULT_TIMEOUT_MS}). */
    timeoutMs?: number
    /** Hard cap on bytes read per attempt (default {@link DEFAULT_MAX_BYTES}). */
    maxBytes?: number
    /** Caller cancellation for the whole operation. */
    signal?: AbortSignal
    /** Inject a `fetch` implementation (tests stub this). Defaults to global. */
    fetchImpl?: typeof fetch
    /**
     * Allow plaintext `http://` mirrors and `http://` redirect targets. Default
     * `false` — ADR-0010 names `https://` as the web transport, and an attacker-
     * authored mirror could otherwise downgrade retrieval to cleartext (bytes are
     * hash-checked, but availability/privacy/provenance are not). Set `true` only
     * when the caller trusts the source (e.g. a local dev mirror). */
    allowInsecureHttp?: boolean
    /** Resolve a `web3://` mirror to its on-chain bytes (see {@link Web3Reader}).
     * When provided, `web3://` mirrors become a real transport; when absent they
     * stay the NotImplemented seam (recorded as a failed attempt). */
    web3Reader?: Web3Reader
  }

/** One failed attempt, kept so callers can surface why every mirror failed. */
export type AttemptError = {
  uri: string
  url?: string
  scheme: TransportName
  reason: string
  /** Set when the mirror was deliberately not read rather than tried and failed: a
   * `web3://` mirror naming a path, a query or another chain ({@link Web3MirrorSkippedError}).
   * The reason says why. Never set for a content-hash mismatch. */
  skipped?: true
}

/** The result of a successful {@link fetchVerified}. */
export type FetchVerifiedResult = {
  /** The full verified bytes (whatever the hash status, these are the bytes). */
  bytes: Uint8Array
  /** Trust-relative status of the bytes against `expectedHash`. */
  verification: VerificationStatus
  /** The transport's declared media type - INFORMATIONAL ONLY (nosniff). */
  contentType?: string
  /** The mirror URI the bytes came from. */
  mirrorUsed: string
  /** The concrete URL fetched (absent for inline `data:`). */
  urlUsed?: string
  /** Every attempt that failed before success, in order. */
  attempts: readonly AttemptError[]
}

/** Thrown when every mirror/gateway attempt failed. Carries the attempt log. */
export class AllMirrorsFailedError extends Error {
  override readonly name = 'AllMirrorsFailedError'
  readonly attempts: readonly AttemptError[]
  constructor(attempts: readonly AttemptError[]) {
    const detail = attempts.map((a) => `${a.url ?? a.uri}: ${a.reason}`).join('; ')
    super(`all mirrors failed: ${detail || '(no mirrors provided)'}`)
    this.attempts = attempts
  }
}

/** Compute the trust-relative status of the bytes against the claim. ONE
 * decode/verify implementation lives in the contentHash codec (`verifyContent`,
 * specs/10 §6) — this engine deliberately does not re-implement claim parsing,
 * so the accepted-form rules (f/base16, b/base32, registered codes only,
 * digest-level compare) cannot drift between the read path and the engine. */
/** The scheme to record for a mirror that failed to PARSE: the same key a
 * resolved transport would report (`ar` → `arweave`), or `unknown` when absent
 * or implausibly long (the raw scheme is attacker-authored text). */
function attemptScheme(uri: string): TransportName {
  const scheme = uriScheme(uri.trim())
  return scheme === undefined || scheme.length > 32 ? 'unknown' : transportKeyForScheme(scheme)
}

function statusFor(bytes: Uint8Array, expectedHash: string | undefined): VerificationStatus {
  return verifyContent(bytes, expectedHash)
}

/**
 * Read a `Response` body into bytes under a hard cap. Aborts (via the provided
 * controller) and throws if the declared or actual size exceeds `maxBytes`.
 */
async function readCapped(
  res: Response,
  maxBytes: number,
  abort: AbortController,
): Promise<Uint8Array> {
  // Early rejection on an honest Content-Length (cheap; not trusted for
  // handling, only as an upper-bound fast-path).
  const declared = res.headers.get('content-length')
  if (declared !== null) {
    const n = Number(declared)
    if (Number.isFinite(n) && n > maxBytes) {
      abort.abort()
      throw new Error(`declared size ${n} exceeds cap ${maxBytes}`)
    }
  }

  const body = res.body
  if (!body) {
    // No readable stream ⇒ the cap CANNOT be enforced during the read: an
    // `arrayBuffer()` fallback would buffer the ENTIRE (attacker-sized) body
    // before any check ran — Content-Length is attacker-controlled and may be
    // absent or understated, so a post-hoc check does not bound the
    // allocation. Fail the attempt (failover proceeds); every real fetch
    // (undici, browsers) exposes a stream — bodyless responses are
    // mock/polyfill territory, and a mock that wants this path must provide a
    // `body` stream like the real platform does.
    throw new Error('response body is not streamable — the size cap cannot be enforced')
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          abort.abort()
          throw new Error(`stream exceeded cap ${maxBytes} bytes`)
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock?.()
  }

  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

/**
 * Settle when `p` settles OR when `signal` aborts — whichever is first. The
 * underlying promise is NOT cancelled (an in-flight RPC without an abortable
 * transport keeps running, orphaned); the point is that the CALLER settles, so
 * a per-attempt timeout can force failover past a transport that never
 * resolves. The orphan's eventual rejection is swallowed (no unhandled
 * rejection).
 */
function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      p.catch(() => {}) // orphaned — swallow its eventual rejection
      reject(new DOMException('This operation was aborted', 'AbortError'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

/** Link an outer abort signal to an inner controller, once. */
function linkAbort(outer: AbortSignal | undefined, inner: AbortController): () => void {
  if (!outer) return () => {}
  if (outer.aborted) {
    inner.abort()
    return () => {}
  }
  const onAbort = () => inner.abort()
  outer.addEventListener('abort', onAbort, { once: true })
  return () => outer.removeEventListener('abort', onAbort)
}

/** Max redirect hops to follow before giving up (each re-checked for SSRF). */
const MAX_REDIRECTS = 5

/** Read the capped body and capture the declared (informational) content type. */
async function finishResponse(
  res: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<{ bytes: Uint8Array; contentType?: string }> {
  // Refuse compressed responses BEFORE reading the body. undici auto-inflates
  // gzip/br/zstd, so a tiny compressed body can balloon past maxBytes during the
  // read (and chained encodings were unbounded pre-undici-7.18.2, CVE-2026-22036).
  // Mirror bytes are raw and hash-verified, so transport compression is never
  // wanted; rejecting it here means the decompression stream is never pumped.
  const encoding = res.headers.get('content-encoding')
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new Error(`refusing compressed response (content-encoding: ${encoding})`)
  }
  const bytes = await readCapped(res, maxBytes, controller)
  // Content-Type is informational ONLY (nosniff): captured, never acted on.
  const declaredType = res.headers.get('content-type') ?? undefined
  return declaredType !== undefined ? { bytes, contentType: declaredType } : { bytes }
}

/** Try a single concrete HTTP(S) URL. Returns bytes + declared type + the FINAL
 * URL actually fetched (after any redirects), or throws. */
async function fetchOne(
  url: URL,
  opts: FetchVerifiedOptions,
  scheme: TransportName,
): Promise<{ bytes: Uint8Array; contentType?: string; finalUrl: string }> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const doFetch = opts.fetchImpl ?? globalThis.fetch
  if (typeof doFetch !== 'function') {
    throw new Error('no fetch implementation available (provide opts.fetchImpl)')
  }

  const controller = new AbortController()
  const unlink = linkAbort(opts.signal, controller)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let current = url
    for (let hop = 0; ; hop += 1) {
      // redirect: 'manual' is load-bearing security: a public mirror must not
      // be able to 30x us toward a private/metadata host without re-running the
      // SSRF guard on the new target (P1). In Node/undici this surfaces the 3xx
      // + Location; in a browser it yields an opaque redirect, where the browser
      // enforces SSRF/CORS itself, so we let it follow there.
      const res = await doFetch(current.href, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { accept: 'application/octet-stream, */*', 'accept-encoding': 'identity' },
      })

      if (res.type === 'opaqueredirect') {
        // Browser path: the redirect chain is OPAQUE — the destination cannot be
        // inspected, so none of the per-hop guards the Node path runs (SSRF
        // private-host check, http-downgrade check, hop cap) can be applied.
        // Following it "because the browser enforces safety" is NOT sound: CORS
        // gates response READING, not whether the redirected request REACHES a
        // private-network endpoint, and Private Network Access is not universal —
        // a malicious mirror could still aim requests at local services. Fail
        // this attempt closed; a non-redirecting mirror/gateway can still win.
        throw new Error(
          'opaque redirect (browser): destination cannot be safety-checked (SSRF/downgrade guards need the Location) — refusing to follow; use a direct (non-redirecting) gateway',
        )
      }

      // A custom `fetchImpl` that ignores `redirect: 'manual'` would follow hops
      // itself, past every per-hop guard (SSRF, plaintext, the Bee no-redirect
      // rule). Refuse a response it says was redirected or that came from
      // another origin; a real fetch with 'manual' never produces either.
      if (res.redirected || crossOrigin(res.url, current)) {
        throw new Error(
          "the fetch implementation followed a redirect; EFS needs redirect: 'manual' so each hop can be checked",
        )
      }

      if (res.status >= 300 && res.status < 400) {
        // A Bee read only contacts the explicitly configured roots, never a
        // gateway's redirect destination. Let the next configured gateway win.
        if (scheme === 'bzz') throw new Error('Bee gateway redirected; expected a direct response')
        if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (> ${MAX_REDIRECTS})`)
        const location = res.headers.get('location')
        if (!location) throw new Error(`HTTP ${res.status} redirect with no Location`)
        let next: URL
        try {
          next = new URL(location, current)
        } catch {
          throw new Error(`invalid redirect Location: ${location}`)
        }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw new Error(`redirect to non-http(s) scheme (${next.protocol})`)
        }
        // Same downgrade defense as resolveTransport: a redirect must not steer us
        // from https onto plaintext http unless the caller opted in. (We follow
        // redirects manually with redirect:'manual', so this hop-by-hop re-check is
        // authoritative in Node/undici.)
        if (next.protocol === 'http:' && opts.allowInsecureHttp !== true) {
          throw new Error('redirect to plaintext http:// (set allowInsecureHttp to opt in)')
        }
        const ssrf = checkSsrf(next, opts)
        if (ssrf.blocked) throw new Error(`redirect to SSRF-blocked host (${ssrf.reason})`)
        current = next
        continue
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`)
      }
      return { ...(await finishResponse(res, maxBytes, controller)), finalUrl: current.href }
    }
  } finally {
    clearTimeout(timer)
    unlink()
  }
}

/**
 * Fetch bytes from the first reachable mirror/gateway and verify them against
 * `expectedHash`. Tries mirrors in order; within a mirror, tries each candidate
 * gateway URL in order; SSRF-blocked URLs are skipped (recorded as attempts).
 *
 * `data:` URIs short-circuit to their inline bytes (no network). `web3://` reads its
 * on-chain (SSTORE2) bytes via the injected `web3Reader` when one is provided;
 * without a reader it throws NotImplemented (recorded as a failed attempt so a later
 * mirror can still win).
 *
 * @throws {AllMirrorsFailedError} if no mirror yielded bytes.
 */
export async function fetchVerified(
  mirrors: readonly Mirror[],
  expectedHash: ContentHash | string | undefined,
  opts: FetchVerifiedOptions = {},
): Promise<FetchVerifiedResult> {
  // `fetchVerified` is public SDK surface, so a direct caller can pass a non-finite or
  // non-positive `maxBytes`. Every downstream cap check is a `>` comparison, so `NaN` never
  // rejects an oversized `data:`/HTTP/web3 payload and `Infinity` disables the hard ceiling.
  // Reject up front. (The higher-level `fetchRef` validates too — this keeps the engine safe
  // on its own.)
  if (opts.maxBytes !== undefined && (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0)) {
    throw new RangeError(
      `fetchVerified: \`maxBytes\` must be a finite positive number (got ${opts.maxBytes}). Omit it for the ${DEFAULT_MAX_BYTES}-byte default ceiling.`,
    )
  }
  // Same class (proactive sweep): a NaN timeout makes `setTimeout` fire
  // IMMEDIATELY (treated as 0), aborting every attempt before its first byte —
  // a confusing all-mirrors-failed instead of a config error.
  if (
    opts.timeoutMs !== undefined &&
    (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0 || opts.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new RangeError(
      `fetchVerified: \`timeoutMs\` must be a positive number ≤ ${MAX_TIMEOUT_MS} (got ${opts.timeoutMs}) — platform timers truncate larger values to ~1 ms, which would abort every attempt immediately. Omit it for the ${DEFAULT_TIMEOUT_MS} ms default.`,
    )
  }
  // A bad gateway entry is a CONFIGURATION error: fail the call now, not as a
  // per-mirror attempt that stays invisible whenever another mirror succeeds.
  validateSwarmGateways(opts.swarmGateways)
  const attempts: AttemptError[] = []
  // A content-hash MISMATCH does not end the search (ADR-0020): a lying gateway
  // or a stale mirror must not hide a later copy that verifies. Keep the FIRST
  // mismatching result so a caller still gets those bytes, with status
  // `mismatch`, when no source verifies. Other statuses (`malformed-claim`,
  // `no-claim`) are properties of the claim, not of the bytes, so no other
  // source can do better: those return at once.
  let firstMismatch: FetchVerifiedResult | undefined
  const settle = (
    result: FetchVerifiedResult,
    attempt: Omit<AttemptError, 'reason'>,
  ): FetchVerifiedResult | undefined => {
    if (result.verification !== 'mismatch') return result
    attempts.push({ ...attempt, reason: 'content-hash mismatch: bytes do not match the claim' })
    firstMismatch ??= result
    return undefined
  }

  for (const mirror of mirrors) {
    const uri = mirrorUri(mirror)
    // A short, safe form for error/attempt records — never copies a full (possibly
    // oversized) data: payload into an Error message or AllMirrorsFailedError.
    const safeUri = summarizeUri(uri)
    // Honor cancellation BEFORE resolving — resolveTransport decodes inline data:
    // payloads, so an already-aborted caller must not pay that allocation/hash.
    // The abort PROPAGATES as itself (throwIfAborted rethrows the caller's own
    // reason): converting it into AllMirrorsFailedError misclassified a user
    // cancellation as a mirror outage.
    opts.signal?.throwIfAborted()
    let resolved: ResolvedTransport
    try {
      resolved = resolveTransport(uri, {
        maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
        ...(opts.allowInsecureHttp !== undefined
          ? { allowInsecureHttp: opts.allowInsecureHttp }
          : {}),
      })
    } catch (err) {
      attempts.push({ uri: safeUri, scheme: attemptScheme(uri), reason: errMsg(err) })
      continue
    }

    // Inline data: - no network, no SSRF, just decode + verify. Still enforce
    // the size cap: a giant data: URI (from untrusted metadata) must not bypass
    // maxBytes just because no fetch is involved.
    if (resolved.inline) {
      const bytes = resolved.inline.bytes
      const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
      if (bytes.byteLength > maxBytes) {
        attempts.push({
          uri: safeUri,
          scheme: resolved.scheme,
          reason: `inline payload ${bytes.byteLength} bytes exceeds cap (${maxBytes})`,
        })
        continue
      }
      const verification = statusFor(bytes, expectedHash)
      const settled = settle(
        {
          bytes,
          verification,
          ...(resolved.inline.contentType !== undefined
            ? { contentType: resolved.inline.contentType }
            : {}),
          mirrorUsed: uri,
          attempts,
        },
        { uri: safeUri, scheme: resolved.scheme },
      )
      if (settled) return settled
      continue
    }

    // web3:// — read the on-chain (SSTORE2) bytes via the injected reader, when one
    // is provided. No network/SSRF: the bytes come off the chain client. Still cap
    // the size + verify like any mirror (the on-chain store is a locator, not the
    // hash). With no reader, fall through to httpUrls() → the NotImplemented seam.
    if (resolved.scheme === TRANSPORT.web3 && opts.web3Reader) {
      // Same cancellation envelope as an HTTP attempt: the caller's signal is
      // linked and the per-attempt timeout armed, so a stalled RPC or a hostile
      // manager's long chunk walk cannot block failover past `timeoutMs`, and
      // aborting the documented whole-operation signal actually stops the read.
      const controller = new AbortController()
      const unlink = linkAbort(opts.signal, controller)
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      try {
        const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
        // Thread the cap INTO the reader so it stops mid-walk (the bundled
        // readWeb3Bytes throws once the running total exceeds it) instead of
        // accumulating every chunk first. The post-check below stays as defense.
        // RACE the reader against the signal: the per-chunk signal checks inside
        // readWeb3Bytes only run BETWEEN RPCs — a single readContract/getCode
        // that never settles (a transport with no timeout of its own) would
        // otherwise hold this await open past the timer, blocking failover.
        const bytes = await raceAbort(
          opts.web3Reader(uri, { maxBytes, signal: controller.signal }),
          controller.signal,
        )
        if (bytes.byteLength > maxBytes) {
          attempts.push({
            uri: safeUri,
            scheme: resolved.scheme,
            reason: `on-chain payload ${bytes.byteLength} bytes exceeds cap (${maxBytes})`,
          })
          continue
        }
        const verification = statusFor(bytes, expectedHash)
        const settled = settle(
          { bytes, verification, mirrorUsed: uri, attempts },
          { uri: safeUri, scheme: resolved.scheme },
        )
        if (settled) return settled
        continue
      } catch (err) {
        attempts.push({
          uri: safeUri,
          scheme: resolved.scheme,
          reason: errMsg(err),
          // By name too: a custom web3Reader built on another copy of the SDK throws an
          // error that is not an instance of this copy's class.
          ...(err instanceof Web3MirrorSkippedError ||
          (err as { name?: unknown } | null)?.name === 'Web3MirrorSkippedError'
            ? { skipped: true as const }
            : {}),
        })
        continue
      } finally {
        clearTimeout(timer)
        unlink()
      }
    }

    // Expand to candidate URLs, one per gateway (may throw for web3:// - the clear
    // seam - or for a fault of the mirror itself). A gateway that cannot be built
    // is a skipped candidate: it costs that gateway, never the other gateways.
    let candidates: GatewayCandidate[]
    try {
      candidates = transportCandidates(resolved, opts)
    } catch (err) {
      attempts.push({ uri: safeUri, scheme: resolved.scheme, reason: errMsg(err) })
      continue
    }
    if (candidates.length === 0) {
      attempts.push({
        uri: safeUri,
        scheme: resolved.scheme,
        reason:
          resolved.scheme === 'bzz'
            ? 'no Bee gateway configured; pass swarmGateways with a Bee gateway URL (e.g. https://bee.example)'
            : `transport "${resolved.scheme}" has no HTTP resolution path`,
      })
      continue
    }

    for (const candidate of candidates) {
      const { url, label, base } = candidate
      if (url === undefined) {
        attempts.push({
          uri: safeUri,
          url: label,
          scheme: resolved.scheme,
          reason: candidate.error,
        })
        continue
      }
      // Plaintext-HTTP guard for EVERY concrete URL — not just direct http:// mirrors
      // and redirects. An `http://` IPFS/Arweave gateway (opts.ipfsGateways/arweaveGateways)
      // resolves to a plaintext URL here, so enforce the same downgrade check before the
      // network call unless explicitly opted in.
      if (url.protocol === 'http:' && opts.allowInsecureHttp !== true) {
        attempts.push({
          uri: safeUri,
          url: label,
          scheme: resolved.scheme,
          reason: 'plaintext http URL (set allowInsecureHttp to permit)',
        })
        continue
      }

      // SSRF guard before any network call.
      const ssrf = checkSsrf(url, opts)
      if (ssrf.blocked) {
        attempts.push({
          uri: safeUri,
          url: label,
          scheme: resolved.scheme,
          reason: `SSRF-blocked host (${ssrf.reason})`,
        })
        continue
      }

      // Cooperative cancellation between gateway attempts — propagated AS the
      // abort (the caller's own reason), same rule as the mirror loop: an
      // aborted first gateway must not surface as a mirror OUTAGE just because
      // the transport had another candidate URL.
      opts.signal?.throwIfAborted()

      try {
        const { bytes, contentType, finalUrl } = await fetchOne(url, opts, resolved.scheme)
        const verification = statusFor(bytes, expectedHash)
        const settled = settle(
          {
            bytes,
            verification,
            ...(contentType !== undefined ? { contentType } : {}),
            mirrorUsed: uri,
            urlUsed: finalUrl,
            attempts,
          },
          { uri: safeUri, url: label, scheme: resolved.scheme },
        )
        if (settled) return settled
        // Mismatch: try the next gateway / mirror (the attempt is already logged).
      } catch (err) {
        attempts.push({
          uri: safeUri,
          url: label,
          scheme: resolved.scheme,
          // A fetch implementation may quote the URL it was given, at any redirect
          // hop, and a bad redirect Location is quoted too: keep the gateway's base
          // path (possibly a secret) out of the reason.
          reason: elideBasePath(errMsg(err), url, label, base),
        })
        // Sequential failover - try the next gateway / mirror.
      }
    }
  }

  // If the loop drained BECAUSE the caller aborted mid-attempt (the per-attempt
  // failure was logged and the loop advanced), the cancellation wins over the
  // mirror-outage framing.
  opts.signal?.throwIfAborted()
  // Nothing verified, but something answered: return the first mismatching bytes
  // (status `mismatch`) so forensic callers can inspect them; strict reads throw.
  if (firstMismatch) return firstMismatch
  throw new AllMirrorsFailedError(attempts)
}

/**
 * Remove a gateway's base path from an error reason: the first-hop URL becomes its
 * label, and the base path (as served and percent-decoded) becomes `/…` wherever else
 * it appears, e.g. in a later hop's URL or a quoted redirect Location.
 */
function elideBasePath(reason: string, url: URL, label: string, base: string): string {
  let out = reason.split(url.href).join(label)
  if (base === '') return out
  const forms = [base]
  try {
    forms.push(decodeURIComponent(base))
  } catch {
    // A malformed escape: the served form alone.
  }
  for (const form of forms.sort((a, b) => b.length - a.length)) out = out.split(form).join('/…')
  return out
}

/**
 * The reader's own answer to "can `fs.read` ever follow this mirror?", for the write
 * check (ADR-0025). Returns the reason a read would fail it on EVERY attempt, or
 * `undefined` when some read could follow it. Built from the same steps
 * {@link fetchVerified} takes per mirror, with the read options at their most
 * permissive (a read's options are not known at write time):
 *
 * - `web3://`: {@link web3MirrorSkip} (ADR-0023: a path, a query or another chain).
 * - {@link resolveTransport} with `allowInsecureHttp`: an unknown scheme, or a
 *   malformed locator, throws there on every read.
 * - Inline `data:` is followed. `bzz://` is followed when the read names a Swarm
 *   gateway, so it counts as followed.
 * - Otherwise {@link transportCandidates} with default gateways: none (today
 *   `magnet:`) means no read can fetch it.
 *
 * Pure: no RPC, no fetch.
 *
 * @throws {RangeError} when `chainId` is not a non-negative safe integer.
 */
export function mirrorNotFollowedReason(
  uri: string,
  chainId: number | undefined,
): string | undefined {
  const safe = summarizeUri(uri).slice(0, 64)
  if (uriScheme(uri) === 'web3') {
    try {
      return web3MirrorSkip(uri, chainId)?.message
    } catch (err) {
      if (err instanceof RangeError) throw err
      return `${safe}: ${errMsg(err)}`
    }
  }
  let resolved: ResolvedTransport
  try {
    resolved = resolveTransport(uri, { allowInsecureHttp: true })
  } catch (err) {
    return errMsg(err) // UnsupportedUriError names the (summarized) URI itself
  }
  if (resolved.inline || resolved.scheme === TRANSPORT.bzz) return undefined
  let candidates: GatewayCandidate[]
  try {
    candidates = transportCandidates(resolved)
  } catch (err) {
    return `${safe}: ${errMsg(err)}`
  }
  if (candidates.length === 0) {
    return `${safe}: transport "${resolved.scheme}" has no HTTP resolution path`
  }
  return undefined
}

function errMsg(err: unknown): string {
  if (err instanceof Error) {
    // AbortError shows up as a timeout/cancel on this path.
    if (err.name === 'AbortError') return 'timed out or aborted'
    return err.message
  }
  return String(err)
}
