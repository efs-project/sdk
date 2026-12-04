---
"@efs/sdk": minor
---

`efs.fs.info` and `efs.fs.exists` now see folders. Before, a folder path answered `exists: false`, so `info('/whitepapers')` reported a folder of 40 files as absent, and `exists` did the same.

- **`info` on a folder** returns `exists: true, kind: 'dir'`. There is no `ref`, no properties and no placement provenance, because a folder has no DATA; `resolvedBy` is the zero address. A placed file now carries `kind: 'file'`. `FileInfo.kind` is new, and it is present whenever `exists` is true.
- **`exists`** is true for a folder, and always gives the same answer as `info(path).exists`.
- **What counts as a folder.** It is the walk `fs.list(path)` resolves a directory with: the generic anchor at every segment, with `/` as the root. A path `fs.list` can list is a folder here.
- **What `kind: 'dir'` does not tell you.** As in `fs.list(path)`, the folder check does not follow symlinks and is **not lens-scoped**. It means "a folder anchor is at this path", and anyone can create one. It does not mean the folder is visible under your lens. The parent's listing shows a child folder only where a lens attester contributed under it, and drops one a lens has whited out (ADR-0055); `info`/`exists` reflect neither.
- **Legacy file anchors.** A generic anchor at the leaf counts as a folder even if it has the name of a file that is not placed under the lens. That matches how `fs.list` labels it (the on-chain view's `isFolder`).
- **Broken links.** Under `followRedirects`, a link that ends Dangling, CycleStopped or DepthExceeded is still `exists: false`. Its literal anchor is the link, not a folder.
- **Cost.** The folder walk runs only when no file is placed under the lens, so reading a placed file costs nothing extra. An absent path costs one more root read plus one read per path segment. An RPC failure in that walk propagates; it never becomes `exists: false`.

**Upgrading:** code that used `info(p).exists` or `exists(p)` to mean "there is a file here to read" should now also check `kind === 'file'` (or use `locate`, which is unchanged and still returns `null` for a folder).
