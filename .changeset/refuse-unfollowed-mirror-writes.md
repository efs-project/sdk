---
"@efs/sdk": minor
---

`fs.write` (and `buildFileWriteGraph`) now refuse, before anything is sent, a write whose mirrors the SDK's own reads would follow none of. That means `web3://` mirrors naming a path, a query or another chain (ADR-0023), `magnet:` mirrors, and custom schemes, none of which this SDK can fetch. A custom-scheme mirror beside one the SDK follows is published as before. The new error `MirrorsNotFollowed` names each mirror and why it is not followed. Pass `allowUnfollowedMirrors: true` to publish for the router or other clients only; the receipt then says `sdkCannotReadBack: true`. Any write that publishes such a mirror lists it in `receipt.unfollowedMirrors`, `efs.mirrors.add` included (it is not refused; it does not read the file's other mirrors). The reader and the writer share one decision, exported as `mirrorNotFollowedReason` (and `web3MirrorSkip` for the web3 part). ADR-0025.
