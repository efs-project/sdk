---
"@efs/sdk": minor
---

`efs.mirrors.remove` now refuses, before anything is sent, to revoke the last mirror its attester holds on a DATA that the SDK's reads follow. Pass `{ allowUnfollowedMirrors: true }` to revoke anyway. Removing a mirror the SDK never follows is always allowed. The readability gates behind hardlinks, symlink-to-DATA and `pins.place` now require an active mirror the SDK follows, not just any active mirror. A hand-built `SubmitContext` for those plans must now pass `fileViewAddress` and `chainId`. ADR-0026.
