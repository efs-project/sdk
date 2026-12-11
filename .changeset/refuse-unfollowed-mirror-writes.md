---
"@efs/sdk": minor
---

`fs.write` (and `buildFileWriteGraph`) now refuse, before anything is sent, a write whose mirrors the SDK's own reads would follow none of. That means only `web3://` mirrors naming a path, a query or another chain (ADR-0023). The new error `MirrorsNotFollowed` names each mirror and why it is not followed. Pass `allowUnfollowedMirrors: true` to publish for the router or other clients only; the receipt then says `sdkCannotReadBack: true`. Any write that publishes such a mirror lists it in `receipt.unfollowedMirrors`, `efs.mirrors.add` included (it is not refused, since the file keeps its other mirrors). The reader and the writer share one rule, exported as `web3MirrorSkip`. ADR-0025.
