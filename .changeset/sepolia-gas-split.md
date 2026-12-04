---
"@efs/sdk": minor
---

Per-chain write gas policy (ADR-0024, held until the MetaMask 2^24 gas-limit check). New `EfsGasPolicy`, `GAS_POLICIES` and `resolveGasPolicy` (package index and `@efs/sdk/chain`), and a `write.gasPolicy` client option (`false` turns the built-in entry off; an object replaces it). Sepolia's built-in entry is `{ maxBatchGas: 15_000_000n, maxChunkBytes: 9_400 }`, the v1 Explorer's numbers; no other chain has one, so writes there are unchanged.

Under a policy, `submitLayeredTier1` (and so `fs.write`, `fs.setOverview` and the standalone edge verbs) estimates each `multiAttest` as the signing account and sends a layer over the ceiling in parts (EAS emission order, halved down to single records, the placement PIN always in the last part). Each part gets its own `LayerResult`/`onLayer` call with the same layer number and counts in `signatureCount`; a failure in a later part carries the earlier parts in `landed`. A missing `estimateContractGas`, a failed estimate or one record over the ceiling throws `WriteNotSentError` before anything more in the layer is sent, with a new `GasEstimateFailed` or `GasCeilingExceeded` cause (new error codes of the same names). `SubmitContext` gains `maxBatchGas`, `SubmitPublicClient` an optional `estimateContractGas`, `FileWriteContext` `gasPolicy`, and `OnchainStoreContext` `maxChunkBytes`.

The on-chain store takes at most `maxChunkBytes` under a policy: the auto-store cap is `min(onchainAutoLimit, maxChunkBytes)` (`PayloadTooLarge` gains `chainChunkLimit`) and an explicit `{ storage: 'onchain' }` over it throws `MultiChunkUnsupported` (new `limitSource: 'gas-policy'`) before any deploy.
