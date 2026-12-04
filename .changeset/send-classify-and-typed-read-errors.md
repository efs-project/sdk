---
"@efs/sdk": patch
---

A wallet `-32603 Internal JSON-RPC error` with no revert data no longer classifies as `ContractReverted`. viem turns any `-32603` into a "revert", and MetaMask wraps node mempool errors (`already known`, `nonce too low`, `replacement transaction underpriced`) that way, so the transaction may already be broadcast. Such an error is now an `RpcError`, not a definite send refusal: the layered submitter reports `WriteSendUnknownError` (never `WriteNotSentError`, and never resends the layer), and `efs.eas.*` throws `EasSendUnknown`. A revert with real evidence (revert data, code `3`, or `execution reverted`) is still `ContractReverted`.

Path resolution now runs its contract reads through the shared `classifyError` funnel (ADR-0007): a node failure during `fs.locate`, `fs.exists`, `fs.info`, `fs.read`, `fs.readText` or `fs.list` throws a typed `EfsError` (e.g. `RpcError`) instead of a raw viem `ContractFunctionExecutionError`. `ParentNotFoundError` and the other typed results are unchanged.

A read that hits a missing folder (`fs.list`, `fs.locate`, ...) now throws `ParentNotFoundError` with a read-appropriate message; only a write that passed `createParents: false` still gets the "omit it to create the missing folders" advice. `ParentNotFoundError` takes an optional fourth `{ createParentsOptOut }` argument for that.

`efs.eas.attest` / `multiAttest` / `revoke` build and ABI-encode the call before sending. A request that fails there (a viem `AbiEncoding*` error, a `TypeError` in the builder) provably sent nothing, so it now throws an `InvalidArgument` `EfsError` (a definite refusal) instead of `EasSendUnknown` ("may still mine").

On the send paths (layered submitter, `efs.eas.*`, on-chain storage deploys, `efs.index`), EIP-1193 `4200` (unsupported method), `4100` (unauthorized) and `4900`/`4901` (disconnected) are no longer treated as "nothing was sent". viem retries a failed `eth_sendTransaction` (e.g. `-32000 already known`) as `wallet_sendTransaction` and throws the retry's error, so any of these can hide a transaction already in the mempool; a disconnect is ambiguous on its own too, since the request may have reached the node. They now surface as the unknown-send state (`WriteSendUnknownError`, `EasSendUnknown`, `OnchainSendUnknown`, `IndexSendUnknown`). The cost: a wallet that truly lacks the method, or is truly disconnected, reports "may have been sent". `4001` (user rejected) is still a definite refusal. The errors still classify as `UnsupportedMethod` / `Unauthorized` / `Disconnected`.
