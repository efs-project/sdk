---
"@efs/sdk": patch
---

Fix a fail-open in the chain guard. Every live-chain check now sends its own `eth_chainId` and never joins one already in flight.

viem's `getChainId()` merges identical requests that are in flight at once. A read's post-check could therefore join an `eth_chainId` that another read, the per-op deployment lookup or a write probe sent before a network switch. It would get the old chain and accept a result read on the new chain as deployment-chain data. A write's pre-check could do the same and let a write go out on the new chain.

The guard now calls `client.request({ method: 'eth_chainId' })` directly, which viem never merges. Each check is one request at the moment of the check, so a post-check is always sent after the read it guards has resolved. This applies to reads, writes and raw contract calls, over `custom`, `http` and `fallback` transports.

A malformed `eth_chainId` answer now throws instead of being read as a chain. The call count is the same as the guard always intended; requests that were silently merged are now sent.
