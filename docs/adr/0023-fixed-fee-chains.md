# ADR-0023: Pay exactly the base fee on fixed-fee chains

**Status:** Accepted
**Date:** 2026-12-04
**Related:** ADR-0005 (deployments registry), ADR-0018 (record precedence)

## Context

EFS v1 may run on Humanode (mainnet 5234, Testnet 5 14853), a Substrate Frontier chain on the Shanghai EVM. Its base fee is fixed at 715,000 gwei per gas in every block, and its nodes suggest a priority fee of 0. Both were read live on 2026-12-04: `baseFeePerGas` and `eth_gasPrice` are 0x28a49e903b000, `eth_maxPriorityFeePerGas` is 0, and the block gas limit is 60M.

The SDK set no fees of its own. viem prices a local account at 1.2 × base fee plus the node's tip. It leaves a JSON-RPC (injected) account's fees to the wallet, which commonly asks for 2×. Both are harmless on a fee market. On a fixed-fee chain they buy nothing, and the balance check runs against `maxFeePerGas × gas`: at 715,000 gwei, a 20M-gas batch needs 14,300 HMND to pay, and up to twice that to be sent at all.

There is one worse trap. Frontier's `eth_feeHistory` predicts the next base fee with the EIP-1559 formula: 625,000 gwei (0.875 ×) after an empty block. A client that prices from that prediction offers too little, and its transaction never mines.

## Decision

- A deployment record may carry `fees: 'market' | 'fixed'`. When it is omitted, the policy is `fixed` for the known fixed-fee chains (`FIXED_FEE_CHAIN_IDS`, a frozen list: 5234 and 14853; `isFixedFeeChain`) and `market` everywhere else (`feeModelOf`).
- `fixed` is only correct where the base fee does not move block to block. On a fee-market chain such as Sepolia, a transaction priced at exactly the base fee with no tip is stranded in the pool by the next base-fee rise. Never set `fees: 'fixed'` on such a chain.
- Under `fixed`, every SDK send pays exactly the latest block's `baseFeePerGas`, read per send and never from `eth_feeHistory`, with `maxPriorityFeePerGas = 0`. A caller's `type: 'legacy'` or `'eip2930'` send gets `gasPrice = baseFeePerGas` instead. Sends are `writeContract`, `sendTransaction` and `deployContract`: attest batches, on-chain byte stores, the raw EAS verbs and `efs.raw` writes.
- It is applied once, by wrapping the client's wallet at construction (`withFeePolicy`).
- A send the caller already priced (`gasPrice`, `maxFeePerGas` or `maxPriorityFeePerGas`) is left alone. So is a chain that reports no base fee: the SDK does not guess.
- If the base-fee read fails, the send is not attempted. The SDK throws `FeeQuoteFailed`, with the read's error as its `cause`.
- Under `market`, the wrapper passes every call through untouched. Behaviour on Sepolia and every other chain is unchanged.
- Humanode has no built-in registry entry yet: EFS is not deployed there. `resolveDeployment` says so and points to the `deployments` override. The entries are added once a real deployment record exists.

## Consequences

- Additive public API, a minor bump: `EfsDeployment.fees`, `EfsFeeModel`, `feeModelOf`, `fixedFeeFields`, `FeeBlockReader`, `FIXED_FEE_CHAIN_IDS`, `isFixedFeeChain`, `HUMANODE_CHAIN_ID`, `HUMANODE_TESTNET5_CHAIN_ID`, and the error code `FeeQuoteFailed` (class `FeeQuoteFailed`).
- An injected wallet receives the fee pair as the dapp's suggestion. A wallet may still override it; the SDK cannot force a wallet's hand.
- One extra `eth_getBlockByNumber` per send on fixed-fee chains only. Market chains make no extra read.
- **A failed fee read is a definite refusal.** The read runs inside the wrapped send but before the wallet is called, so when it fails (a transport error, a `-32005` rate limit) no transaction exists. `FeeQuoteFailed` is in the SDK's definite-refusal set, so every send site reports "not sent": `efs.eas.*` rethrows it, `fs.write` reports `WriteNotSentError` for an EAS layer, and the on-chain byte store throws it before the chunk deploy. None of them reports an unknown send ("may still mine"). A retry is safe.
- **A fee-raising runtime upgrade can drop a transaction.** Humanode's base fee is fixed per runtime, not forever: it has moved 10,000 → 4,300,000 → 715,000 gwei. A transaction priced just before an upgrade that raises the fee fails Frontier's pool check and is dropped or never included. The receipt wait then times out, and the SDK reports `WriteRevertedError` with `mined: false` (an EAS layer) or `OnchainDeployUnconfirmed` with the hash (a byte-store deploy; for the manager deploy it is the cause of `OnchainStoreIncomplete`). Once the caller has checked that the hash never mined, a retry re-reads the base fee and pays the new one.
- **No headroom, on purpose.** The price actually paid is `min(maxFeePerGas, baseFee + tip)`, which is the base fee when the tip is 0. Headroom above the base fee would buy nothing per transaction; it would only raise the `maxFeePerGas × gas` balance an account needs to send at all. And it could not cover the case it is meant for: the upgrades above moved the fee by about 430× and 0.17×, far beyond any sane margin.
- **Replacing a stuck transaction needs a tip.** A node accepts a same-nonce replacement only at a higher price, and the SDK's own sends always pay tip 0. Only the caller-priced `efs.raw` path can set fee fields (`maxFeePerGas`, `maxPriorityFeePerGas` or `gasPrice`), and the policy leaves such a send alone. `fs.write` and `efs.eas.*` take no fee options; their override is a deployment record with `fees: 'market'`, which hands pricing back to viem or the wallet.
- A priority fee of 0 matches every mined Humanode block seen so far. Nobody has sent an EFS transaction there yet, so the first live send is the proof.

## Alternatives considered

- **A viem `chain.fees` config** (`baseFeeMultiplier: 1`, tip 0). It only works when the app passes that exact chain object, and viem skips it for JSON-RPC accounts. It lost.
- **Pricing from `eth_gasPrice`** as a legacy transaction. This also works on Humanode, but it drops EIP-1559 typing that the chain supports, and wallets display legacy transactions differently. It lost.
