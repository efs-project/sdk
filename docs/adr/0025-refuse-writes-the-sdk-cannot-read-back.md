# ADR-0025: Refuse writes whose mirrors the SDK's reads would follow none of

**Status:** Accepted (decision 6 superseded in part by ADR-0026)
**Date:** 2026-12-10
**Related:** ADR-0023 (which mirrors the SDK skips), PR #31

## Context

ADR-0023 makes reads skip a `web3://` mirror that names a path, a query or another chain. The write preflight only checked that the address parses. So `fs.write` with only such mirrors confirmed on chain, and every `fs.read` then failed `AllMirrorsFailed`. The same was already true of a `magnet:` mirror (the SDK has no BitTorrent read path) and of any custom scheme (the reader has no plug-in transport). That is a write which confirms and never reads back, the bug shape this project keeps paying for. The router still serves such a file, as a redirect, and so may clients on other chains.

## Decision

1. One rule for both sides. `mirrorNotFollowedReason(uri, chainId)` (mirror/fetch.ts) is the reader's per-mirror decision, built from the same steps `fetchVerified` takes:
   - `web3://`: `web3MirrorSkip`, the function `readWeb3Bytes` calls (ADR-0023).
   - `resolveTransport`: an unknown scheme or a malformed locator fails there on every read.
   - `transportCandidates` with default gateways: none (today `magnet:`) means no read can fetch it.
   - Read options are taken at their most permissive, since they are not known at write time. `bzz://` (needs a Swarm gateway) and `http://` (needs `allowInsecureHttp`) count as followed.

   The write check `checkMirrorsFollowed` (writes/edge.ts) calls it.

   A scheme a caller can make readable through a configured way to fetch it counts as followed. Today the hooks are the read options `ipfsGateways`, `arweaveGateways`, `swarmGateways` and `allowInsecureHttp`, so `ipfs://`, `ar://`, `bzz://` and `http://` are followed. There is no hook for `magnet:` or for a custom scheme: `fs.read` takes no caller transport, and `fetchVerified` resolves only the built-in schemes. Its `web3Reader` option lets a direct caller replace the `web3://` reader, but `fs.read` always uses the built-in one. If a transport hook is added, the schemes it covers must count as followed here. A test runs a pinned table of vectors through the decision, the builder and a real `fetchVerified` read, and requires that a refused mirror makes no network or chain call at read time and that a followed one reaches its transport.
2. `fs.write` with caller mirrors, and the exported `buildFileWriteGraph`, refuse with `MirrorsNotFollowed` (code `MirrorsNotFollowed`) when the SDK follows none of the mirrors. The refusal comes before anything is sent: in `fs.write` and `setOverview`, before any RPC (the chain check, the planning reads and the transport lookups), so no read failure can mask it. `error.mirrors` names each mirror with its reason: for `web3://`, the one a read reports in `EfsFile.skippedMirrors`; for other schemes, the failure every read records in its attempt log. The code is a definite send refusal.
3. One explicit escape: `allowUnfollowedMirrors: true` (on `WriteOptions` and the builder input), for publishing for the router or other clients only. The receipt then carries `sdkCannotReadBack: true`. This is not a scheme denylist: no scheme is rejected; the SDK only declines, by default, to publish what it cannot read back. The refusal's message names the option and says the router or another reader may still serve the file.
4. Whenever a write publishes any mirror the SDK will not follow, the receipt lists it in `unfollowedMirrors`, with its reason, even when another mirror keeps the file readable.
5. The builder takes the deployment's `chainId` (`fs.write` passes it). Without it, a `:<digits>` suffix counts as another chain, as in the reader.
6. `efs.mirrors.add` is not refused. It is meant for adding to a file that already has mirrors, and checking whether any of those are followed would cost a read of the existing mirrors; that is not done. So `add` of an unfollowed mirror followed by `mirrors.remove` of the last followed one can still strand a file (logged in `docs/plans/follow-ups.md`). It is not silent: its receipt names such a mirror in `unfollowedMirrors`, with the reader's reason, from the same check.

7. The Solidity SDK (`EFSWriter`) has no such check, and will not get one. A v1 contract cannot know what an off-chain SDK follows; its callers are told in this ADR.

## Consequences

- Minor, additive public surface: `MirrorsNotFollowed`, `mirrorNotFollowedReason`, `web3MirrorSkip`, `WriteOptions.allowUnfollowedMirrors`, `WriteReceipt.unfollowedMirrors` and `sdkCannotReadBack`, and builder fields `chainId` and `allowUnfollowedMirrors`.
- Behaviour change: a write whose only mirrors no SDK read can fetch (path, query or other-chain `web3://`, `magnet:`, or a custom scheme) used to confirm, and now throws unless the caller opts in. The ADR-0056 custom-scheme escape hatch stays open: the preflight never rejects a scheme, and a custom mirror beside one the SDK follows is published as before. Alone it needs `allowUnfollowedMirrors`.
- The receipt and error list mirrors as `summarizeUri(uri)`, as the read's attempt log does.
- A direct `buildFileWriteGraph` caller with a same-chain `web3://<addr>:<chainId>` mirror must now pass `chainId`, or the plan is refused.

## Alternatives considered

- **Always refuse, with no escape.** Lost: these URIs are valid for the router and other clients, and ADR-0056 deliberately keeps mirrors open.
- **Only report it in the receipt, never refuse.** Lost: a caller who doesn't read the receipt gets the confirms-but-unreadable write by default.
- **A separate check in the writer.** Lost: two copies of the rule drift. The reader's own function is the only safe source.
