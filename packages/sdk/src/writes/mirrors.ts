/**
 * `efs.mirrors.*` — the standalone **MIRROR** retrieval-method primitive
 * (add / remove / list). Completes write parity: `fs.write` already publishes
 * MIRRORs inline (the web3:// on-chain mirror, plus any caller `opts.mirrors`),
 * but there was no way to add a retrieval method to an EXISTING DATA after the fact.
 *
 * A MIRROR is a cardinality-N edge `MIRROR(refUID = dataUID, data =
 * (transportDefinition, uri))` from the connected attester (MirrorResolver.sol;
 * ADR-0011/0015). It is the SAME attestation shape the file-write DAG emits inline
 * for a file's retrieval methods — here exposed as a standalone verb that authors
 * exactly one MIRROR on an existing DATA.
 *
 *  - `add(dataUID, { uri, transport? })` → {@link WriteReceipt} — publish one MIRROR
 *    (ONE signature). The transport anchor is resolved up front (see
 *    {@link resolveMirrorTransport}): an explicit `transport` UID wins, else it is
 *    derived from the URI's scheme. MIRROR is NOT cardinality-1 (ADR-0015) — `add`
 *    never supersedes a prior mirror; the same DATA may carry many.
 *  - `remove(mirrorUID)` → `Hex` — revoke a MIRROR by its own UID (via
 *    `efs.eas.revoke`, MIRROR schema). MIRROR is revocable (the schema PERMITS it and
 *    MirrorResolver REQUIRES `revocable=true` at write time), so a revoke is always valid.
 *  - `list(dataUID, { lens })` → {@link MirrorRecord}[] — the active mirrors the lens
 *    attester(s) placed on the DATA, with their transport + URI (lens-scoped on-chain
 *    via `EFSFileView.getDataMirrors`; revoked excluded). The trusted read path; the
 *    cross-attester `getDataMirrorsAllAttesters` is deliberately NOT exposed here
 *    (it is a debug/discovery surface — a foreign URI must never auto-render, ADR-0056).
 *
 * Writes route through the SAME Submitter seam as `fs.write`/`graph.*`
 * (`submitEdgePlan` → `submitLayeredTier1`); the read reuses the vendored
 * `EFSFileView` ABI (the same `getDataMirrors` the fetch engine reads).
 */

import type { Address, Hex } from 'viem'
import type { EfsDeployment } from '../chain/deployments.js'
import { easAbi } from '../eas/abi.js'
import { EfsError, MirrorsNotFollowed, isDefiniteSendRefusal } from '../errors.js'
import { graphLensAttesters } from '../lenses/input.js'
import type { Lens } from '../lenses/resolve.js'
import { mirrorNotFollowedReason } from '../mirror/fetch.js'
import {
  summarizeUri,
  transportAnchorSegment,
  transportKeyForScheme,
  uriScheme,
} from '../mirror/transport.js'
import { read } from '../reads/context.js'
import type { ReadPublicClient } from '../reads/context.js'
import { scanActiveMirrors } from '../reads/mirror-scan.js'
import {
  type ResolvePublicClient,
  isMissingTransportAnchor,
  resolvePathToAnchor,
} from '../reads/resolve.js'
import type { WriteReceipt } from '../types.js'
import { type EdgeSubmitContext, submitEdgePlan } from './edge-submit.js'
import { buildMirrorPlan, checkMirrorsFollowed, validateMirrorUri } from './edge.js'

/** Options for {@link MirrorsNs.add}. */
export interface MirrorAddOptions {
  /** The retrieval URI to publish (`ipfs://…`, `ar://…`, `web3://…`, `https://…`, …).
   * MirrorResolver requires it non-empty and within `MAX_URI_LENGTH` (8192 bytes). */
  uri: string
  /**
   * An explicit `/transports/<scheme>` anchor UID (32-byte hex) to use as the MIRROR
   * `transportDefinition`. When supplied it WINS — the scheme is not consulted. Pass
   * this for any scheme the SDK cannot derive automatically (the deployment has no
   * `transports` entry and there is no `/transports/<scheme>` anchor on-chain). */
  transport?: Hex
}

/** Options for {@link MirrorsNs.remove}. */
export interface MirrorRemoveOptions {
  /** Revoke even when it leaves the mirror's attester no mirror on the DATA that the
   * SDK's reads follow (ADR-0025). Without it such a remove throws
   * `MirrorsNotFollowed` before anything is sent. */
  allowUnfollowedMirrors?: boolean
}

/** Options for {@link MirrorsNs.list} (lens-scoped, like the other reads). */
export interface MirrorListOptions {
  /** The attester(s) whose active mirrors to read. A single `Address` (the common
   * case), an ordered list, or a {@link Lens} (`lens()`, `identity()`), as `fs.*` take.
   * Defaults to the connected attester. Lens-scoped on-chain:
   * only the named attester's mirrors are returned, so a foreign attester's mirror can
   * never surface under someone else's lens (ADR-0056 / overview load-bearing invariants). */
  lens?: Lens | Address | readonly Address[]
}

/** One active MIRROR on a DATA, scoped to the attester who placed it. Mirrors the
 * on-chain `EFSFileView.MirrorItem`. */
export interface MirrorRecord {
  /** The MIRROR attestation's own UID (the handle to revoke it via `remove`). */
  uid: Hex
  /** The `/transports/<scheme>` anchor UID this mirror's URI resolves through. */
  transportDefinition: Hex
  /** The retrieval URI. */
  uri: string
  /** The attester who authored the mirror. */
  attester: Address
}

/**
 * Resolve the `/transports/<scheme>` anchor UID for a mirror — the SAME resolution
 * `writes/file.ts` does for the inline web3:// mirror, generalized to any scheme and
 * extended with an on-chain path fallback:
 *
 *  1. An explicit `opts.transport` UID WINS (the unambiguous escape hatch).
 *  2. Else derive from the URI's scheme via the deployment's `transports` map
 *     (`web3`/`ipfs`/`arweave`/`https`/`data`/`magnet` when the deploy seeded them) —
 *     `ar://` is normalized to the `arweave` key.
 *  3. Else fall back to resolving the `/transports/<scheme>` anchor path on-chain via
 *     the indexer (so a deployment that wired the anchor but didn't record the map
 *     still works).
 *
 * Throws a typed {@link EfsError} (`MissingTransport`) when none of these yields a
 * transport anchor — so the SDK fails with a clear, actionable error instead of
 * letting MirrorResolver revert with `InvalidTransport`.
 *
 * @throws {EfsError} `MissingTransport` when the `/transports/<segment>` anchor is absent.
 * @throws {EfsError} `RpcError`, `WrongChain`, … when the anchor lookup's reads fail (not
 *   evidence the transport is missing, so never reported as `MissingTransport`).
 */
export async function resolveMirrorTransport(
  publicClient: ResolvePublicClient,
  deployment: EfsDeployment,
  uri: string,
  transport: Hex | undefined,
): Promise<Hex> {
  // 0. Validate the URI up front — BEFORE the explicit-transport early return, so an
  // explicit `transport` can't smuggle an empty OR oversized URI into the MIRROR plan.
  // MirrorResolver rejects both, so the caller would otherwise sign a tx that can only
  // revert; fail closed with the same preflight `InvalidArgument` `fs.write` gives.
  validateMirrorUri(uri, 'efs.mirrors.add')

  // 1. Explicit UID — unambiguous; never consult the scheme.
  if (transport !== undefined) return transport

  // The reader's own parser (mirror/transport.ts): write and read agree on the scheme.
  const scheme = uriScheme(uri)
  if (scheme === undefined) {
    throw new EfsError(
      `efs.mirrors.add: the URI '${summarizeUri(uri)}' has no 'scheme:' prefix, so the transport cannot be derived. Pass an explicit \`transport\` (the /transports/<scheme> anchor UID).`,
      { code: 'MissingTransport' },
    )
  }

  // 2. Derive from the deployment's transports map (the seeded common case).
  const key = transportKeyForScheme(scheme)
  const mapped = deployment.transports?.[key]
  if (mapped !== undefined) return mapped

  // 3. Fall back to resolving the /transports/<segment> anchor on-chain. The path SEGMENT
  // is not always the map key: web3:// bytes live under the anchor named `onchain` (key
  // `web3`). A missing anchor throws `ParentNotFoundError` from the path walk — re-thrown
  // as the typed MissingTransport so the caller gets one stable code.
  const segment = transportAnchorSegment(key)
  try {
    return await resolvePathToAnchor(
      publicClient,
      deployment.contracts.indexer,
      `/transports/${segment}`,
    )
  } catch (cause) {
    // Only an ABSENT anchor means "no transport". A node failure, a wrong chain or
    // any other read error is not evidence the transport is missing — rethrow it
    // typed (the path walk classifies through `read()`), so the caller sees the
    // real cause instead of a misleading MissingTransport.
    if (!isMissingTransportAnchor(cause)) throw cause
    throw new EfsError(
      `efs.mirrors.add: no transport definition for scheme '${scheme}'. Pass an explicit \`transport\` (the on-chain /transports/${segment} anchor UID), or use a deployment whose \`transports\` map records it (the deploy seeds these).`,
      { code: 'MissingTransport', cause },
    )
  }
}

/** The `efs.mirrors.*` write+read surface (present only on a write-capable client). */
export interface MirrorsNs {
  /** Publish one MIRROR (retrieval method) on an existing `dataUID`. ONE signature.
   * Resolves the transport anchor from `opts.transport` (explicit) or the URI scheme;
   * throws `MissingTransport` if neither resolves. Does NOT supersede prior mirrors.
   * A mirror the SDK's reads will not follow (`mirrorNotFollowedReason`: a `web3://`
   * path, query or other chain, `magnet:`, a custom scheme) is still published, and the
   * receipt names it in `unfollowedMirrors` with the reader's reason. `add` does not
   * check the file's other mirrors (ADR-0025 §6). */
  add(dataUID: Hex, opts: MirrorAddOptions): Promise<WriteReceipt>
  /** Revoke a MIRROR by its attestation UID (via `efs.eas.revoke`, MIRROR schema).
   * Refuses (`MirrorsNotFollowed`, before anything is sent) when the mirror is one the
   * SDK's reads follow and its attester would have no other such mirror on the DATA:
   * the file would stop reading back through the SDK (ADR-0026). Removing a mirror the
   * SDK never follows is always allowed. `opts.allowUnfollowedMirrors` revokes anyway.
   * Revokes this client has already sent (with or without the option, or with an
   * unknown outcome) count as done, so removing a DATA's mirrors
   * one after another, or all at once, refuses the last followed one. Revokes sent by
   * another client or session are seen only once mined. */
  remove(mirrorUID: Hex, opts?: MirrorRemoveOptions): Promise<Hex>
  /** The active mirrors on `dataUID`, one per row the lens attester(s) authored
   * (lens-scoped on-chain via `getDataMirrors`; revoked excluded). `lens` defaults to
   * the connected attester. */
  list(dataUID: Hex, opts?: MirrorListOptions): Promise<MirrorRecord[]>
}

/** Dependencies the `mirrors` namespace binds to (built once by the client). */
export interface MirrorsNsDeps {
  readonly getDeployment: () => EfsDeployment
  /** Resolve the deployment from the LIVE provider chain for the `list` READ (a mutable
   * provider can switch chains after construction). Falls back to {@link MirrorsNsDeps.getDeployment}
   * when omitted (unit tests). Write methods keep `getDeployment`. */
  readonly liveDeployment?: () => EfsDeployment | Promise<EfsDeployment>
  readonly publicClient: ReadPublicClient
  /** Wrap {@link MirrorsNsDeps.publicClient} with a guard pinned to the LIVE-resolved
   * deployment chain, so `list` fails closed (`WrongChain`) if the provider drifts between
   * `liveDeployment()` and the read (TOCTOU). Falls back to the unguarded client when omitted. */
  readonly guardReadClient?: (chainId: number) => ReadPublicClient
  /** Build the submit context (wallet/public clients + EAS addr + attester). */
  readonly submitContext: () => EdgeSubmitContext
  /** The connected attester (default lens for reads). */
  readonly attester: () => Address | undefined
  /** Revoke a UID under a schema (wired to `efs.eas.revoke`). */
  readonly revoke: (schema: Hex, uid: Hex) => Promise<Hex>
}

/**
 * ADR-0025 for `mirrors.remove`: refuse to revoke the LAST mirror its attester holds on
 * the DATA that the SDK's reads follow. Reads the mirror (EAS), then that attester's
 * active mirrors on the DATA (the reader's own scan), and asks the reader's per-mirror
 * decision. Anything it cannot place (not a MIRROR, already revoked, outside the
 * reader's window) is left to the revoke itself: the gate only refuses on evidence.
 *
 * @throws {MirrorsNotFollowed} when the revoke would leave no followed mirror.
 */
async function assertRemoveKeepsReadable(
  pc: ReadPublicClient,
  dep: EfsDeployment,
  mirrorUID: Hex,
  remover: Address | undefined,
  pending: Pick<ReadonlySet<string>, 'has'>,
): Promise<void> {
  const att = await read<
    { schema?: Hex; refUID?: Hex; attester?: Address; revocationTime?: bigint } | undefined
  >(pc, {
    address: dep.contracts.eas,
    abi: easAbi,
    functionName: 'getAttestation',
    args: [mirrorUID],
  })
  if (
    att?.schema === undefined ||
    att.schema.toLowerCase() !== dep.schemas.mirror.toLowerCase() ||
    att.refUID === undefined ||
    att.attester === undefined ||
    (att.revocationTime ?? 0n) !== 0n
  ) {
    return
  }
  // Only the attester can revoke; anyone else's revoke reverts in EAS, so a refusal
  // here would only point them at an option that cannot help.
  if (remover === undefined || remover.toLowerCase() !== att.attester.toLowerCase()) return
  const rows = await scanActiveMirrors(pc, dep, att.refUID, att.attester)
  const removed = rows.find((r) => r.uid.toLowerCase() === mirrorUID.toLowerCase())
  if (removed === undefined) return
  if (mirrorNotFollowedReason(removed.uri, dep.chainId) !== undefined) return // never followed
  // Mirrors with a revoke already sent from this client count as gone.
  const others = rows.filter(
    (r) => r.uid.toLowerCase() !== mirrorUID.toLowerCase() && !pending.has(r.uid.toLowerCase()),
  )
  if (others.some((r) => mirrorNotFollowedReason(r.uri, dep.chainId) === undefined)) return
  const left = others.map((r) => ({
    uri: summarizeUri(r.uri),
    reason: mirrorNotFollowedReason(r.uri, dep.chainId) ?? '',
  }))
  throw new MirrorsNotFollowed(
    'efs.mirrors.remove',
    left,
    `efs.mirrors.remove: refused before sending anything. Revoking ${mirrorUID} would leave ${att.attester} no mirror on DATA ${att.refUID} that the SDK's reads follow (${others.length === 0 ? 'it is the only active mirror' : `the ${others.length} left are not followed`}${rows.length - 1 > others.length ? `, not counting ${rows.length - 1 - others.length} with a revoke already sent` : ''}), so the file would stop reading back through the SDK. The router or another reader may still serve it. Add a mirror the SDK reads first, or pass \`allowUnfollowedMirrors: true\` to revoke anyway.`,
  )
}

/** Construct the `efs.mirrors.*` namespace bound to a client's deps. */
export function makeMirrorsNs(deps: MirrorsNsDeps): MirrorsNs {
  /** Claims on mirror UIDs this client has sent (or is about to send) revokes for:
   * one per remove attempt, so a refused attempt drops only its own claim, never one
   * an overlapping remove of the same UID still holds. A UID with any claim counts as
   * gone: a revoke is returned when sent, not when mined (ADR-0026). */
  const claims = new Map<string, number>()
  const pendingRemoves = { has: (key: string) => (claims.get(key) ?? 0) > 0 }
  return {
    add: async (dataUID, opts) => {
      const ctx = deps.submitContext()
      // Fail closed BEFORE the transport-resolution read — when the deployment map lacks the
      // URI's scheme, `resolveMirrorTransport` falls back to an on-chain `/transports/<scheme>`
      // lookup whose result FEEDS the plan. A drifted public client could resolve it on the
      // wrong chain, building a MIRROR plan with a wrong-chain transport UID. Same guard the
      // submit runs per layer, run before the read.
      await ctx.assertChain?.()
      const dep = deps.getDeployment()
      // The transport lookup FEEDS the plan — run it through the chain-guarded
      // client pinned to the deployment (pre+post-checked), not the raw one:
      // the one-time preflight above cannot cover a provider that drifts for
      // this read and back before submit's own per-layer guard.
      const transportDefinition = await resolveMirrorTransport(
        (deps.guardReadClient?.(dep.chainId) ??
          deps.publicClient) as unknown as ResolvePublicClient,
        dep,
        opts.uri,
        opts.transport,
      )
      // Not refused (ADR-0025 §6: `add` does not read the file's other mirrors), but
      // never silent: the receipt names a mirror the SDK's reads will not follow, with the
      // reader's own reason (the same rule, `mirrorNotFollowedReason`).
      const unfollowed = checkMirrorsFollowed([opts.uri], dep.chainId, true, 'efs.mirrors.add')
      const plan = buildMirrorPlan(dep.schemas, dataUID, transportDefinition, opts.uri)
      const receipt = await submitEdgePlan(plan, ctx)
      return unfollowed.length > 0 ? { ...receipt, unfollowedMirrors: unfollowed } : receipt
    },

    remove: async (mirrorUID, opts) => {
      const dep = deps.getDeployment()
      // Reserve BEFORE the first await, so a concurrent remove on this client already
      // sees this one as gone (Promise.all over a DATA's mirrors cannot strand it).
      // An override revoke is reserved too: a later checked remove must count it.
      const key = mirrorUID.toLowerCase()
      claims.set(key, (claims.get(key) ?? 0) + 1)
      const release = () => {
        const left = (claims.get(key) ?? 1) - 1
        if (left > 0) claims.set(key, left)
        else claims.delete(key)
      }
      if (opts?.allowUnfollowedMirrors !== true) {
        try {
          // Wallet and chain first, as add does: a read-only client gets
          // WalletRequired, not a gate read error.
          const ctx = deps.submitContext()
          await ctx.assertChain?.()
          await assertRemoveKeepsReadable(
            deps.guardReadClient?.(dep.chainId) ?? deps.publicClient,
            dep,
            mirrorUID,
            ctx.attester,
            pendingRemoves,
          )
        } catch (err) {
          release() // refused before any send: not pending
          throw err
        }
      }
      try {
        // The revoke returns once SENT, before it mines, so the UID stays reserved
        // for this client's lifetime: a later gate must not count a revoke still in
        // flight (sequential removes). A revoke that later fails on chain only makes
        // a later gate stricter.
        return await deps.revoke(dep.schemas.mirror, mirrorUID)
      } catch (err) {
        // Release only when the send was provably never broadcast. An unknown
        // outcome (EasSendUnknown) may still mine, so it stays reserved.
        if (isDefiniteSendRefusal(err)) release()
        throw err
      }
    },

    list: async (dataUID, opts) => {
      const dep = await (deps.liveDeployment ?? deps.getDeployment)()
      // Guard against a chain switch between resolving `dep` and the reads below (TOCTOU).
      const pc = deps.guardReadClient?.(dep.chainId) ?? deps.publicClient
      const attesters = await graphLensAttesters('efs.mirrors.list', opts?.lens, deps.attester, {
        publicClient: pc as never,
      })
      // One lens-scoped scan per attester (independent → multicall coalescing). Each
      // scan pages through `getDataMirrors` until a short window (end of list) or the
      // 500-row cap. The on-chain read is already revoked-excluded + attester-scoped.
      const perAttester = await Promise.all(
        attesters.map(async (attester) => {
          // Paged over the RAW referencing count (reads/mirror-scan.ts):
          // the view filters revoked entries WITHIN each physical window, so
          // a short window is NOT exhaustion — a revoked slot must never hide
          // the active mirrors behind it (r3740924418).
          const rows = await scanActiveMirrors(pc, dep, dataUID, attester)
          return rows.map((m) => ({
            uid: m.uid,
            transportDefinition: m.transportDefinition,
            uri: m.uri,
            attester: m.attester,
          }))
        }),
      )
      return perAttester.flat()
    },
  }
}
