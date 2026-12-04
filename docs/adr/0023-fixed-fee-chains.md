# ADR-0023: Pay exactly the base fee on fixed-fee chains

**Status:** Accepted
**Date:** 2026-12-04
**Related:** ADR-0005 (deployments registry), ADR-0018 (record precedence)

## Context

EFS v1 may run on Humanode (mainnet 5234, Testnet 5 14853), a Substrate Frontier chain on the Shanghai EVM. Its base fee is fixed at 715,000 gwei per gas in every block, and its nodes suggest a priority fee of 0. Both were read live on 2026-12-04: `baseFeePerGas` and `eth_gasPrice` are 0x28a49e903b000, `eth_maxPriorityFeePerGas` is 0, and the block gas limit is 60M.

The SDK set no fees of its own. viem prices a local account at 1.2 × base fee plus the node's tip. It leaves a JSON-RPC (injected) account's fees to the wallet, which commonly asks for 2×. Both are harmless on a fee market. On a fixed-fee chain they buy nothing, and the balance check runs against `maxFeePerGas × gas`: at 715,000 gwei, a 20M-gas batch needs 14,300 HMND to pay, and up to twice that to be sent at all.

There is one worse trap. Frontier's `eth_feeHistory` predicts the next base fee with the EIP-1559 formula: 625,000 gwei (0.875 ×) after an empty block. A client that prices from that prediction offers too little, and its transaction never mines.

## Decision

- A deployment record may carry `fees: 'market' | 'fixed'`. When it is omitted, the policy is `fixed` for the known fixed-fee chains (`FIXED_FEE_CHAIN_IDS`: 5234 and 14853) and `market` everywhere else (`feeModelOf`).
- Under `fixed`, every SDK send pays exactly the latest block's `baseFeePerGas`, read per send and never from `eth_feeHistory`, with `maxPriorityFeePerGas = 0`. Sends are `writeContract`, `sendTransaction` and `deployContract`: attest batches, on-chain byte stores, the raw EAS verbs and `efs.raw` writes.
- It is applied once, by wrapping the client's wallet at construction (`withFeePolicy`).
- A send the caller already priced (`gasPrice`, `maxFeePerGas` or `maxPriorityFeePerGas`) is left alone. So is a chain that reports no base fee: the SDK does not guess.
- Under `market`, the wrapper passes every call through untouched. Behaviour on Sepolia and every other chain is unchanged.
- Humanode has no built-in registry entry yet: EFS is not deployed there. `resolveDeployment` says so and points to the `deployments` override. The entries are added once a real deployment record exists.

## Consequences

- Additive public API, a minor bump: `EfsDeployment.fees`, `EfsFeeModel`, `feeModelOf`, `fixedFeeFields`, `FIXED_FEE_CHAIN_IDS`, `HUMANODE_CHAIN_ID` and `HUMANODE_TESTNET5_CHAIN_ID`.
- An injected wallet receives the fee pair as the dapp's suggestion. A wallet may still override it; the SDK cannot force a wallet's hand.
- One extra `eth_getBlockByNumber` per send on fixed-fee chains only.
- A priority fee of 0 matches every mined Humanode block seen so far. Nobody has sent an EFS transaction there yet, so the first live send is the proof.

## Alternatives considered

- **A viem `chain.fees` config** (`baseFeeMultiplier: 1`, tip 0). It only works when the app passes that exact chain object, and viem skips it for JSON-RPC accounts. It lost.
- **Pricing from `eth_gasPrice`** as a legacy transaction. This also works on Humanode, but it drops EIP-1559 typing that the chain supports, and wallets display legacy transactions differently. It lost.
