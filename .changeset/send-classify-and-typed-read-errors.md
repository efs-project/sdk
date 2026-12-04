---
"@efs/sdk": patch
---

A wallet `-32603 Internal JSON-RPC error` with no revert data no longer classifies as `ContractReverted`. viem turns any `-32603` into a "revert", and MetaMask wraps node mempool errors (`already known`, `nonce too low`, `replacement transaction underpriced`) that way, so the transaction may already be broadcast. Such an error is now an `RpcError`, not a definite send refusal: the layered submitter reports `WriteSendUnknownError` (never `WriteNotSentError`, and never resends the layer), and `efs.eas.*` throws `EasSendUnknown`. A revert with real evidence (revert data, code `3`, or `execution reverted`) is still `ContractReverted`.
