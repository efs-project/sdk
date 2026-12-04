---
"@efs/sdk": patch
---

`efs.graph.pins.place`: the refusal for an anchor outside the DATA file bucket now says what actually happens. A generic (folder) anchor is found as a file by path reads only while no file anchor of that name exists (the resolver's fallback for legacy file anchors), so the placement would disappear once anyone creates one, and `fs.list` shows that anchor as a folder throughout; an anchor in another typed bucket is never read by file resolution. The refusal itself is unchanged.
