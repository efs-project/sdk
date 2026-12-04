# Follow-ups

Known issues and deferred work, found while doing other work. Each item says where it came from and roughly what the fix is. Order of work follows the SDK priority: correct first, then easy to use, then fast. When an item is fixed, delete it here and point to the PR in the changeset or ADR.

## Correctness

- **The Solidity placement helpers check only the mirror, not the contentHash.** `@efs/solidity` `EFSLib.place` / `placeExisting` (`_requireActiveMirror`) prove an active mirror but not a well-formed `contentHash` from the same attester. The TypeScript gates ask both questions (`reads/readability.ts`, PR #16). A contract that places through the helpers can therefore confirm a file whose strict reads throw `MissingContentHash`. Fix: port `readabilityGap`'s presence and well-formedness check (the reserved-value validator already exists for `writeFile`). Found by the 2026-12-04 bug hunt.
- **A long mirror URI under the Sepolia gas policy is found too late.** Under the held gas-split fallback (`feat/sepolia-gas-split`, ADR-0024), a MIRROR whose URI makes it cost more than the 15M ceiling on its own (a URI of several KB) is only refused at the MIRROR layer, after the DATA layer has mined. The result is a partial write. Fix: check the URI length up front when a policy is set, as the Explorer's paste-a-link flow does (contracts PR #72).
- **`fs.list` ignores `followRedirects`, and paging can repeat entries under concurrent writes.** Found by the 2026-12-04 bug hunt (`reads/list.ts`).
- **A `SchemaMismatch` classified from `InvalidSchema` is not counted as a definite send refusal.** Revert reason text is also dropped from some classified errors (`errors.ts`). Low risk: both err toward "may have been sent".
- **Geth `-32000 "execution reverted"` with revert data classifies as `RpcError`.** viem never builds a revert error for it, so some reverts sent straight to Geth read as "may have been sent". This is safe, but noisy.

## Easy to use

- **`fs.write` with a string instead of a `Uint8Array` throws a raw `TypeError`** ("Cannot convert undefined to a BigInt") from `writes/file.ts`, not a typed `InvalidArgument`. Seen from a plain-JS caller during the Humanode-local run. Fix: check `content instanceof Uint8Array` at the entry point and name the fix (`new TextEncoder().encode(text)`).
- **Two copies of the scheme parser.** `writes/file.ts` and `writes/mirrors.ts` keep their own `schemeOf`, although `.changeset/require-valid-scheme-and-redact-uri-errors.md` says the preflight shares `uriScheme`. They behave the same today; fold them into one.

## Fast

- **About 18 `eth_chainId` calls per transaction.** Two full end-to-end runs on the Humanode-like local chain (51 transactions) made 898 `eth_chainId` calls out of about 1,900 RPC calls in total, all from the per-call chain guard. Fix: cache the chain id per client and re-check it only at send boundaries, keeping the wrong-chain guarantees from ADR-0018.
- **The 8 KiB multicall batch has not been measured on a live node.** The SDK-built client batches reads with an 8,192-byte multicall budget (PR #16). The worst listing aggregate (9 calls, 20 lenses) is estimated at about 14M gas, under Geth's default 50M `eth_call` cap. Measure it on live Sepolia, read-only.

## Repo and CI

- **The Release workflow fails on every push to main.** The repo setting "Allow GitHub Actions to create and approve pull requests" is off, so changesets cannot open its version PR. Nothing is published either way. This is James's call. The PM has recommended keeping the setting off and running Release manually (`workflow_dispatch`) until v1 SDK releases are wanted.
