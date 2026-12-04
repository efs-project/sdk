---
"@efs/sdk": patch
---

README: explain that every read re-checks the live chain id, and a network switch during a read fails closed (`WrongChain`). With your own viem client, `http(url, { batch: true })` lets those checks share HTTP requests with other concurrent calls: fewer round trips, not fewer RPC calls.
