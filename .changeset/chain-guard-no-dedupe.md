---
"@efs/sdk": patch
---

Fix a fail-open in the chain guard. A live-chain check never joins an `eth_chainId` request that is already in flight.

viem's `getChainId()` merges identical requests that are in flight at the same time. A read's post-check could therefore join an `eth_chainId` request sent before a network switch, whether by another read, the per-op deployment lookup or a write probe. It would get the old chain back and accept a result read on the new chain as deployment-chain data. A write's pre-check could do the same and let a write go out on the new chain.

The guard now asks the transport directly with `client.request({ method: 'eth_chainId' })`, which viem never merges. It gathers only the checks asked for in the same tick into one request, sent after all of them. Every check's answer therefore comes from a request sent after it asked, and a post-check is always answered after the read it guards has resolved. This covers reads, writes and raw contract calls over `custom`, `http` and `fallback` transports.

Load stays about the same: reads that resolve together share one post-check. For example, 16 reads in one multicall send 2 `eth_chainId` requests, as viem's merging gave before. Reads that resolve at different times each send their own. A malformed `eth_chainId` answer now throws `RpcError` instead of being read as a chain id.
