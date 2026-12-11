# ADR-0023: Skip `web3://` mirrors that name a path, a query or another chain

**Status:** Accepted
**Date:** 2026-12-10
**Related:** contracts#74 (merged at contracts main 2dcf2ee: `EFSRouter._web3UriServesLocally` and its tests), ADR-0013 (the direct chunk reader), ADR-0020 (fail over past a content-hash mismatch)

## Context

`parseWeb3Uri` reads the 40 hex digits after `web3://` and ignores whatever follows, so the reader treated every `web3://` mirror as an on-chain store on the read's own chain:

- `web3://<site>/logo.png` names a resource the target serves through its own ERC-5219 `request()`. Reading the address's code returned the target's **bytecode**.
- `web3://<addr>:<chainId>` with another chain's id was read on this chain, where the same address is a different contract or none.

The content-hash check (ADR-0020) turned both into a failed attempt, so wrong bytes were never shown. But each cost a wasted read and logged a misleading "content-hash mismatch".

contracts#74 changed `EFSRouter` to stop reading such mirrors. Its rule (`_web3UriServesLocally`, on the URI's bytes):

- An optional `:chainId` follows the address. Its digits stop at the first non-digit; `:` with no digit is malformed and local; above uint64 is another chain; this chain's id is the same as none.
- Then `/` or `?` followed by at least one more byte is a path or query. A lone trailing `/` or `?`, or any other trailing bytes, stays local.
- A local live store is served. Another chain, or a path on a live same-chain target, becomes a fallback: the newest such one is kept, an older live local store still wins, and the fallback outranks `ar`/`ipfs`/`https` as a `message/external-body` redirect.

## Decision

1. `classifyWeb3Uri(uri, chainId)` implements the router's rule for what follows the address, on UTF-8 bytes. Its tests copy the router's cases and name the `EFSRouter.test.ts` case each mirrors. The cases for `:` with no digits come from the router's code comment; the router test only has `:abc`.
2. `readWeb3Bytes` never reads the address's code for a path, a query or another chain. It throws `Web3MirrorSkippedError` (a `Web3ReadError`) before any RPC. The fetch path passes the deployment's chain. A direct caller who passes no `chainId` gets any `:<digits>` suffix skipped, since nothing says it is this chain.
3. The fetch engine records the skip as an attempt with `skipped: true` and the reason. It is never dropped silently and never counted as a content-hash mismatch. The read moves on to the next mirror.
4. `fs.read` lists each such mirror on its result, as `EfsFile.skippedMirrors` (`{ uri, reason }`), so a caller can see a mirror was not followed even when the read succeeds. On a failed read, the attempt log carries the same entries (`AllMirrorsFailedError.attempts`, the `cause` of the error `fs.read` throws).
5. **An SDK limit, not router behaviour:** the SDK cannot follow such a mirror. The router redirects to one when nothing else is left, ranked above `ar`/`ipfs`/`https`; the SDK moves on to the next mirror instead, and fails with the skips logged when none is left.
   - The content-hash check still gates whatever is served, so only where the bytes came from can differ, never what they are.
   - Mirrors reach the engine oldest-first, reordered only by a caller's `transports` option. Since a skipped mirror can never win, any live same-chain store or other transport is tried whatever the order. That gives the router's "an older live local store wins" with no ordering logic. The router's "newest of two redirects is the fallback" has no SDK counterpart: the SDK follows no redirect.
   - A dead same-chain store (no code) is tried and logged as a failure, as before, and the read fails over. The router skips it without a read; the outcome is the same.
6. Two deliberate differences, where the SDK reads a store the router never reads from code. `parseWeb3Uri` has always read both, and the content-hash check gates the bytes:
   - A URI under 49 bytes: the bare address without `0x`, alone or with one trailing byte (`/`, `?`, `:` or any other). The router treats it as malformed.
   - An uppercase or mixed-case scheme (`WEB3://…`). The router matches `web3://` exactly, so there such a mirror is only ever a redirect fallback. URI schemes are case-insensitive (RFC 3986).

## Consequences

- No wasted chain reads and no false "mismatch" for these mirrors; callers can tell a skip from a failure (`AttemptError.skipped`).
- Public API, additive:
  - `classifyWeb3Uri`, `Web3MirrorSkippedError`, `Web3UriTarget`, `Web3NotLocal`, `SkippedMirror`;
  - an optional `chainId` on `readWeb3Bytes`;
  - an optional `skipped` on `AttemptError`;
  - an optional `skippedMirrors` on `EfsFile`.
- Behaviour change for a direct `readWeb3Bytes` caller: a path/query URI, or any chain suffix without a matching `chainId`, now throws instead of reading the address.
- A file whose only mirrors are path, query or cross-chain `web3://` URIs does not read through the SDK. The router redirects such a file instead, so the two still differ there.
- Writes are unchanged: `MirrorResolver` accepts these URIs, the router redirects them, and the write preflight still parses only the address. So a write whose only mirrors are ones the SDK skips confirms and then never reads back through the SDK (the router still serves it). This is logged in `docs/plans/follow-ups.md` with fix options.
- `Web3ReadError.name` is now typed `string`, not the literal `'Web3ReadError'`, so the subclass can name itself. Code that tells errors apart by `name` sees `Web3MirrorSkippedError` for a skip; `instanceof Web3ReadError` still matches both.

## Alternatives considered

- **Follow them.** For a path or query, call the target's ERC-5219 `request()`; for another chain, read with a client on that chain. This is the router's redirect taken to its end, but it needs a resolve-mode probe and response decoding (ERC-6944), plus a client per chain. Deferred until a real file needs it.
- **Rank them as the router does** (newest redirect as fallback above other transports). There is nothing to rank toward without following them, so it collapses into "skip".
- **Leave the reader as it was.** It was safe because of the hash check, but it read bytecode and logged false mismatches.
