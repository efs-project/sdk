---
"@efs/sdk": patch
---

README: explain that every read verifies the live chain id, so a wallet that switches networks is caught (`WrongChain`). With your own viem client, `http(url, { batch: true })` lets those checks share HTTP requests with other concurrent calls: fewer round trips, not fewer RPC calls.
