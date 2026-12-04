---
"@efs/sdk": minor
---

Fixed-fee chains (ADR-0023). On Humanode (5234, Testnet 5 14853), every SDK send now pays exactly the latest block's base fee with no tip (`maxFeePerGas = baseFeePerGas`, `maxPriorityFeePerGas = 0`), instead of viem's or the wallet's market multiplier. A caller's `type: 'legacy'` or `'eip2930'` send gets `gasPrice = baseFeePerGas` instead of the EIP-1559 pair. Other chains are unchanged and make no extra read.

If the base-fee read fails (a transport error, a rate limit), nothing is sent and the SDK throws the new `FeeQuoteFailed` error (code `'FeeQuoteFailed'`, the read's error as `cause`). It counts as a definite send refusal, so `fs.write` reports `WriteNotSentError` and `efs.eas.*` and the on-chain byte store report "not sent", never an unknown send.

New: `EfsDeployment.fees` (`'market' | 'fixed'`; set `fixed` only where the base fee never moves), `feeModelOf`, `fixedFeeFields`, `FeeBlockReader`, `FIXED_FEE_CHAIN_IDS` (a frozen list), `isFixedFeeChain`, `HUMANODE_CHAIN_ID`, `HUMANODE_TESTNET5_CHAIN_ID` and `FeeQuoteFailed`. Humanode has no built-in deployment yet; `resolveDeployment` says so and points to the `deployments` override.
