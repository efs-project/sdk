---
"@efs/sdk": minor
---

`web3://` reads follow the router's rule for which mirrors it reads on its own chain (contracts#74, ADR-0023).

A mirror naming a path or query (`web3://<site>/logo.png`), or another chain (`web3://<addr>:1`), is no longer read as an on-chain store. Reading the address's code returned the target's bytecode or the wrong chain's contract, and then a false content-hash mismatch.

- `readWeb3Bytes` throws the new `Web3MirrorSkippedError` before any RPC. It takes an optional `chainId`; without one, any chain suffix is skipped.
- `fetchVerified` logs the skip as an attempt with `skipped: true` and its reason, and moves on to the next mirror.
- New exports: `classifyWeb3Uri`, `Web3MirrorSkippedError`, and the types `Web3UriTarget` and `Web3NotLocal`.
