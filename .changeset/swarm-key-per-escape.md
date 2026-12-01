---
"@efs/sdk": patch
---

Harden the Swarm decryption-key check. Tab, LF and CR are deleted before scanning (URL parsers drop them, so `…/bzz/<64 hex>\n<64 hex>/` is fetched as a 128-hex key), the parsed URL is scanned too, and each run of `%XX` escapes is decoded as UTF-8 (text counts as decodeURIComponent would; bytes that aren't text count as two hex digits each). A mirror URI with an embedded tab or line break is now refused on write. A URI with one malformed escape no longer falls back to raw text, which refused an escaped non-ASCII filename as a "key".
