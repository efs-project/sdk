# ADR-0025: Refuse writes whose mirrors the SDK's reads would follow none of

**Status:** Accepted
**Date:** 2026-12-10
**Related:** ADR-0023 (which mirrors the SDK skips), PR #31

## Context

ADR-0023 makes reads skip a `web3://` mirror that names a path, a query or another chain. The write preflight only checked that the address parses. So `fs.write` with only such mirrors confirmed on chain, and every `fs.read` then failed `AllMirrorsFailed`. That is a write which confirms and never reads back, the bug shape this project keeps paying for. The router still serves such a file, as a redirect, and so may clients on other chains.

## Decision

1. One rule for both sides. `web3MirrorSkip(uri, chainId)` (mirror/web3.ts) returns the skip error `readWeb3Bytes` throws, or `undefined`. The reader calls it, and so does the write check `checkMirrorsFollowed` (writes/edge.ts). Only a `web3://` mirror can be "not followed"; any other mirror counts as followed, because whether a gateway answers is a read-time matter.
2. `fs.write` with caller mirrors, and the exported `buildFileWriteGraph`, refuse with `MirrorsNotFollowed` (code `MirrorsNotFollowed`) when the SDK follows none of the mirrors. The refusal comes before anything is sent: in `fs.write`, before the transport lookups. `error.mirrors` names each mirror with the same reason a read reports in `EfsFile.skippedMirrors`. The code is a definite send refusal.
3. One explicit escape: `allowUnfollowedMirrors: true` (on `WriteOptions` and the builder input), for publishing for the router or other clients only. The receipt then carries `sdkCannotReadBack: true`.
4. Whenever a write publishes any mirror the SDK will not follow, the receipt lists it in `unfollowedMirrors`, with its reason, even when another mirror keeps the file readable.
5. The builder takes the deployment's `chainId` (`fs.write` passes it). Without it, a `:<digits>` suffix counts as another chain, as in the reader.
6. `efs.mirrors.add` is not refused. It adds one mirror to a file that already has its own, so one unfollowed mirror does not make the file unreadable. Checking would cost a read of the existing mirrors for a case that cannot strand the file. It is not silent either: its receipt names such a mirror in `unfollowedMirrors`, with the reader's reason, from the same check.

## Consequences

- Minor, additive public surface: `MirrorsNotFollowed`, `web3MirrorSkip`, `WriteOptions.allowUnfollowedMirrors`, `WriteReceipt.unfollowedMirrors` and `sdkCannotReadBack`, and builder fields `chainId` and `allowUnfollowedMirrors`.
- Behaviour change: a write whose only mirrors are path, query or other-chain `web3://` URIs, which used to confirm, now throws unless the caller opts in.
- A direct `buildFileWriteGraph` caller with a same-chain `web3://<addr>:<chainId>` mirror must now pass `chainId`, or the plan is refused.

## Alternatives considered

- **Always refuse, with no escape.** Lost: these URIs are valid for the router and other clients, and ADR-0056 deliberately keeps mirrors open.
- **Only report it in the receipt, never refuse.** Lost: a caller who doesn't read the receipt gets the confirms-but-unreadable write by default.
- **A separate check in the writer.** Lost: two copies of the rule drift. The reader's own function is the only safe source.
