---
"@efs/sdk": patch
---

README: explain that every read checks the live chain id before and after its call, so a wallet that switches networks fails closed (`WrongChain`). With your own viem client, `http(url, { batch: true })` sends those checks in the same HTTP requests as the reads.
