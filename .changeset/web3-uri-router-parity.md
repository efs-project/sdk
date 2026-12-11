---
"@efs/sdk": minor
---

`web3://` reads follow the router's rule for which mirrors it reads on its own chain (contracts#74, ADR-0023).

A mirror naming a path or query (`web3://<site>/logo.png`), or another chain (`web3://<addr>:1`), is no longer read as an on-chain store. Reading the address's code returned the target's bytecode or the wrong chain's contract, and then a false content-hash mismatch.

- `readWeb3Bytes` throws the new `Web3MirrorSkippedError` before any RPC. It takes an optional `chainId`; without one, any chain suffix is skipped.
- `fetchVerified` logs the skip as an attempt with `skipped: true` and its reason, and moves on to the next mirror.
- `fs.read` lists such mirrors on the result: `EfsFile.skippedMirrors`, each with its reason.
- New exports: `classifyWeb3Uri`, `Web3MirrorSkippedError`, and the types `Web3UriTarget`, `Web3NotLocal` and `SkippedMirror`.

SDK limit: the router redirects to such a mirror when nothing else is left. The SDK cannot follow one, so it moves on to the next mirror. The content-hash check still gates the bytes.

Type change: `Web3ReadError.name` is now `string`, not the literal `'Web3ReadError'`, so the new subclass can name itself. `instanceof Web3ReadError` still matches both.
