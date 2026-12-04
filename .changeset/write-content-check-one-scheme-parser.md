---
"@efs/sdk": patch
---

`fs.write` with content that is not a `Uint8Array` now throws a typed `InvalidArgument` before any wallet or chain check. A plain-JS caller passing a string got a raw `TypeError` ("Cannot convert undefined to a BigInt") from deep in hashing. The message names what arrived (`string`, `ArrayBuffer`, `Array`…) and the fix: `new TextEncoder().encode(text)` for text, `new Uint8Array(buffer)` for an `ArrayBuffer`. A `Buffer`, or a `Uint8Array` from another realm (an iframe, a worker, jsdom), is accepted. The transport lookups in `fs.write` and `efs.mirrors.add` now parse a mirror URI's scheme with the reader's own `uriScheme`, instead of two private copies of the same pattern, so write and read cannot drift apart.
