---
"@efs/sdk": minor
---

Fixed-fee chains (ADR-0023). On Humanode (5234, Testnet 5 14853), every SDK send now pays exactly the latest block's base fee with no tip (`maxFeePerGas = baseFeePerGas`, `maxPriorityFeePerGas = 0`), instead of viem's or the wallet's market multiplier. Other chains are unchanged. New: `EfsDeployment.fees` (`'market' | 'fixed'`), `feeModelOf`, `fixedFeeFields`, `FIXED_FEE_CHAIN_IDS`, `HUMANODE_CHAIN_ID` and `HUMANODE_TESTNET5_CHAIN_ID`. Humanode has no built-in deployment yet; `resolveDeployment` says so and points to the `deployments` override.
