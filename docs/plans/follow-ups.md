# Follow-ups

Known issues and deferred work, found while doing other work. Each item says where it came from and roughly what the fix is. Order of work follows the SDK priority: correct first, then easy to use, then fast. When an item is fixed, delete it here and point to the PR in the changeset or ADR.

## Correctness

- **A long mirror URI under the Sepolia gas policy is found too late.** Under the held gas-split fallback (branch `feat/sepolia-gas-split`, ADR-0024 on that branch; a draft PR marked HOLD), a MIRROR whose URI makes it cost more than the 15M ceiling on its own (a URI of several KB) is only refused at the MIRROR layer, after the DATA layer has mined. The result is a partial write. Fix: check the URI length up front when a policy is set, as the Explorer's paste-a-link flow does (contracts PR #72 adds `MIRROR_MAX_URI_BYTES`).
- **`fs.list` ignores `followRedirects`, and paging can repeat entries under concurrent writes.** `ListOptions` accepts `followRedirects`, but `reads/list.ts` never reads it, and its header says symlinks are deliberately not followed. Pages index from the newest end (`reverseOrder`), so a child added between pages shifts the window. Fix: either drop `followRedirects` from `ListOptions` or follow it, and anchor the cursor to a total snapshot or a child UID rather than an offset. Found by the 2026-12-04 bug hunt.
- **A `SchemaMismatch` classified from `InvalidSchema` is not counted as a definite send refusal** (`DEFINITE_SEND_REFUSALS` in `errors.ts` lists `ContractReverted` only). This errs toward "may have been sent". Separately, revert reason text is dropped from some classified errors: the `SchemaMismatch` message is fixed text, and a named custom error's headline drops its arguments (the original stays as `cause`).
- **Geth `-32000 "execution reverted"` with revert data classifies as `RpcError`.** viem builds an `ExecutionRevertedError`, never a `ContractFunctionRevertedError`, for it, so some reverts sent straight to Geth read as "may have been sent". This is safe, but noisy.

## Easy to use

- **`fs.write` with a string instead of a `Uint8Array` throws a raw `TypeError`** ("Cannot convert undefined to a BigInt") from `writes/file.ts`, not a typed `InvalidArgument`. Seen from a plain-JS caller during the Humanode-local run. Fix: check `content instanceof Uint8Array` at the entry point and name the fix (`new TextEncoder().encode(text)`).
- **Two more copies of the scheme parser.** The URI preflight (`writes/edge.ts`) shares `uriScheme`, as `.changeset/require-valid-scheme-and-redact-uri-errors.md` says, but the transport-anchor lookups in `writes/file.ts` and `writes/mirrors.ts` keep their own `schemeOf`. They use the same pattern today; fold them into `uriScheme` so they cannot drift.

## Fast

- **About 18 `eth_chainId` calls per transaction.** Two full end-to-end runs on the Humanode-like local chain (51 transactions) made 898 `eth_chainId` calls out of about 1,900 RPC calls in total, all from the per-call chain guard in `index.ts`. `chainGuardedPublicClient` checks before and after every `readContract`, `getCode` and `getEnsAddress`, `assertWriteChain` probes the wallet and the public client, and `liveDeployment` adds one per read. Fix: cache the chain id per client and invalidate it on the provider's `chainChanged`, so reads, including planning reads, stay guarded with far fewer calls. Keep the drift guarantees that ADR-0014 and the `index.ts` comments describe.
- **The 8 KiB multicall batch has not been measured on a live node.** The SDK-built client batches reads with an 8,192-byte multicall budget (PR #16). The worst listing aggregate (9 calls, 20 lenses) is estimated at about 14M gas, under Geth's default 50M `eth_call` cap. Measure it on live Sepolia, read-only.

## Repo and CI

- **The Release workflow fails on every push to main.** The repo setting "Allow GitHub Actions to create and approve pull requests" is off, so changesets cannot open its version PR. Nothing is published either way. This is James's call. The PM has recommended keeping the setting off and running Release manually until v1 SDK releases are wanted. `release.yml` triggers only on `push` to main today, so that first needs a `workflow_dispatch` trigger.
