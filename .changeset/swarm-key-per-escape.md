---
"@efs/sdk": patch
---

The Swarm decryption-key check decodes each `%XX` escape on its own (the v2 SDK and contracts `locators.json` rule). A URI with one malformed escape no longer falls back to scanning raw text, which refused an escaped non-ASCII filename as a "key". Every well-formed URI is judged exactly as before.
