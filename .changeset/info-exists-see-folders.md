---
"@efs/sdk": minor
---

`efs.fs.info` and `efs.fs.exists` now see folders. Before, a folder path answered `exists: false`, so `info('/whitepapers')` reported a folder of 40 files as absent, and `exists` did the same.

- **`info` on a folder** returns `exists: true, kind: 'dir'`. There is no `ref`, no properties and no placement provenance, because a folder has no DATA; `resolvedBy` is the zero address. A placed file now carries `kind: 'file'`. `FileInfo.kind` is new, and it is present whenever `exists` is true.
- **`exists`** is true for a folder, and always gives the same answer as `info(path).exists`.
- **What counts as a folder.** It is the walk `fs.list(path)` resolves a directory with: the generic anchor at every segment, with `/` as the root. A path `fs.list` can list is a folder here.
- **What `kind: 'dir'` does not tell you.** As in `fs.list(path)`, the folder check does not follow symlinks and is **not lens-scoped**. It means "a folder anchor is at this path", and anyone can create one. It does not mean the folder is visible under your lens. The parent's listing shows a child folder only where a lens attester contributed under it, and drops one a lens has whited out (ADR-0055); `info`/`exists` reflect neither.
- **Legacy file anchors.** A generic anchor at the leaf counts as a folder even if it has the name of a file that is not placed under the lens. That matches how `fs.list` labels it (the on-chain view's `isFolder`).
- **Links.** Under `followRedirects`, a path whose walk met a link (followed it, or found it broken) and found no placed file is `exists: false`, even where the literal path is a folder. That covers a broken link (Dangling, CycleStopped, DepthExceeded), a link to an anchor where nothing is placed under the lens, and a link to a DATA partway along the path. A link to a folder is also `exists: false`, because `fs.list` does not follow links either.
- **Cost.** The folder walk runs only when no file is placed under the lens, so reading a placed file costs nothing extra. An absent path costs one more root read plus up to one read per path segment (the walk stops at the first missing one). A path that followed a link costs nothing extra. An RPC failure in that walk propagates; it never becomes `exists: false`.

**Upgrading:** because a folder is not lens-scoped, anyone can make `exists(p)` true by creating a folder anchor at `p`. Code that used `info(p).exists` or `exists(p)` to mean "there is a file here to read" should now also check `kind === 'file'` (or use `locate`, which is unchanged and still returns `null` for a folder).
