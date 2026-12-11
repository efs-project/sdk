# ADR-0026: `mirrors.remove` and the readability gates use the same follow rule

**Status:** Accepted
**Date:** 2026-12-10
**Related:** ADR-0025 (refuse writes the SDK cannot read back), ADR-0023, PR #32

## Context

ADR-0025 made `fs.write` refuse a write whose mirrors the SDK's reads would follow none of. Two other paths could still leave a file the SDK never reads back:

- **`mirrors.remove`** revoked with no check. Revoking an author's last followed mirror on a DATA leaves the file readable only by the router or other clients. This is the same bug seen from the other side.
- **The readability gates** behind hardlinks, symlink-to-DATA (`redirects.set` and the layered submit boundary) and `pins.place` counted any active MIRROR row (`hasActiveMirror`). A DATA whose author's only mirrors are ones the SDK skips passed every gate, then read `AllMirrorsFailed`.

## Decision

1. **The gates ask the reader's question.** `hasFollowedMirror` replaces `hasActiveMirror`. It reads the decoded rows the reader reads (`scanActiveMirrors`, FileView `getDataMirrors`, the same newest window) and requires one that `mirrorNotFollowedReason` accepts. `ReadabilityAddresses` gains `fileView` and `chainId`. `SubmitContext` gains `fileViewAddress` and `chainId`; without them, hardlink and symlink-to-DATA plans fail closed.
2. **`mirrors.remove` gets the same check and the same option.**
   - It reads the MIRROR (EAS `getAttestation`) and that attester's active mirrors on the DATA.
   - It refuses with `MirrorsNotFollowed` when the mirror being removed is followed and no other followed mirror would remain. The refusal comes before anything is sent.
   - Removing a mirror the SDK never follows is always allowed: it changes nothing a read can do.
   - `remove(uid, { allowUnfollowedMirrors: true })` revokes anyway, with no gate reads.
3. **The gate refuses only on evidence.** A UID that isn't an active MIRROR, or sits outside the reader's window, is left to the revoke, as before.

## Consequences

- Minor public surface: `MirrorRemoveOptions` and the `mirrors.remove` options argument; `ReadabilityAddresses.fileView` and `chainId`; `SubmitContext.fileViewAddress` and `chainId`.
- A hand-built `SubmitContext` for hardlink or symlink-to-DATA plans must now pass `fileViewAddress` and `chainId`. The SDK's own contexts do.
- The gates now read decoded rows instead of UIDs. That costs the same count read plus one window, with larger rows.
- `mirrors.remove` costs two extra reads (the attestation and one mirror window) unless `allowUnfollowedMirrors` is set.

## Alternatives considered

- **Decode each mirror UID through EAS instead of FileView.** Lost: it costs a read per mirror, and differs from how the reader reads them.
- **Refuse a remove of any mirror when the file has no followed mirror.** Lost: removing an unfollowed mirror cannot make reading worse.
