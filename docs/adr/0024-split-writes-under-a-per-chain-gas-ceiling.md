# ADR-0024: Split writes under a per-chain gas ceiling

**Status:** Proposed — held until the MetaMask 2^24 check
**Date:** 2026-12-04
**Related:** contracts draft PR #72 (the v1 Explorer's same fallback, `packages/nextjs/lib/efs/gasPolicy.ts` + `submitLayered.ts`), the gas survey on live Sepolia (`scripts/gas-survey/RESULTS.md` on the gas-survey branch), ADR-0013 (single-chunk on-chain store), ADR-0007 (error model)

## Context

Sepolia runs Amsterdam ("Glamsterdam") with EIP-8037/8038 state pricing: a fresh storage slot costs 110,020 gas instead of 22,100 and code costs ~1,546 gas per byte instead of 200. EIP-7825 caps a transaction's **execution** gas at 2^24 (16,777,216), but a gas limit above 2^24 is valid on Amsterdam (the excess pays for state) and Sepolia mines such transactions. What is not known is whether MetaMask will put more than 2^24 in a gas limit. If it clamps, some SDK writes cannot be sent from it on Sepolia.

Measured on live Sepolia (read-only `eth_simulateV1`, nothing sent; every fork `gasUsed` matched live exactly), only `fs.write` — and `fs.setOverview`, which runs it — goes over 2^24, in four cases:

1. **An on-chain chunk over ~10.7 KB.** A chunk deploy is ~1,546–1,559 gas per byte + 0.21M: 16 KiB = 25.5M, 24,575 B = 38.2M. The default 16 KiB auto-store cap allows chunks that do not fit.
2. **An account's first write.** The 7-record content layer (MIRROR + 3 key ANCHORs + 3 PROPERTYs) is 16.97M for a fresh attester (16.58M otherwise, 199k under the cap).
3. **Long mirror URIs.** Each 32 B of attestation data adds ~111.5k, so a URI over ~64–96 B pushes the same layer over (a Swarm gateway URL, a long https URL).
4. **Five or more visibility TAGs in one layer** (`createParents` with ≥ 5 new folders): 5 TAGs = 19.37M, ~3.86M each.

The 4-PIN layer is 15.57M (fits). No standalone verb comes close (the largest is 4.37M).

The v1 Explorer has the same problem and a held fix (contracts PR #72). The SDK must fall back the same way, so both clients make the same transactions.

## Decision

Held on branch `feat/sepolia-gas-split`, merged only if the MetaMask check shows a 2^24 clamp:

1. **A per-chain gas policy** (`chain/gas-policy.ts`): `EfsGasPolicy = { maxBatchGas: bigint; maxChunkBytes: number }`, a built-in table with one entry — Sepolia `{ 15_000_000n, 9_400 }`, #72's numbers — and `resolveGasPolicy(chainId, override)`. Client config `write.gasPolicy`: omitted = the table, `false` = off, an object = replaces the entry. **A chain without an entry behaves exactly as before**: no estimate calls, no new limits.
2. **Split a layer's `multiAttest` under `maxBatchGas`** (`submitLayeredTier1`). The layer's records are put in EAS emission order (the schema grouping `buildLayerRequests` uses) with the file's placement PIN forced last. The submitter estimates the remainder's `multiAttest` (`estimateContractGas`, as the signing account) and, while it is over, keeps its first half (`ceil(n/2)`) down to one record; it sends that part through the unchanged send/receipt/failure path (modes a, a′, b, c, d; abort and chain guards right before each send; slot-race retry), records its UIDs, and repeats on what is left. Each part yields its own `LayerResult` and `onLayer` call with the same `layer` number. The estimate is never passed as a `gas` field.
3. **Fail closed before sending.** A missing `estimateContractGas`, an unresolvable signing account, a failed estimate, or one record over the ceiling throws `WriteNotSentError` (with the landed map) before anything more in that layer is sent, with a typed cause: `GasEstimateFailed` or `GasCeilingExceeded` (`ref`, `estimate`, `ceiling`). An estimate that reverts because a planned anchor slot was just claimed takes the existing slot-race path (rebind, retry).
4. **Cap the on-chain chunk.** With a policy the auto-store limit is `min(write.onchainAutoLimit ?? 16 KiB, maxChunkBytes)`, and an explicit `{ storage: 'onchain' }` over `maxChunkBytes` throws `MultiChunkUnsupported` (`limitSource: 'gas-policy'`) before any deploy. The SDK still writes one chunk.
5. **No inline `data:` cap.** #72 also caps inline `data:` uploads at 1,024 B. The SDK never writes a `data:` mirror itself (the only `data:` handling in `src/` is the reader, the URI validator and redaction), so the cap has nothing to apply to. A caller who passes a long `data:` URI in `mirrors` gets `GasCeilingExceeded` at its MIRROR layer.

## Consequences

- On Sepolia an upload takes **+2 wallet prompts**: the content layer goes as MIRROR + 3 key ANCHORs, then 3 PROPERTYs, and the PIN layer as 2 + 2 (a 4 KiB on-chain write into one new folder: 9 transactions instead of 7). `receipt.signatureCount` counts every part; `onProgress` repeats a layer's `step` once per part.
- Checked with real `fs.write` calls from fresh accounts on an anvil fork of Sepolia (`--hardfork amsterdam`, block 12,268,320), the policy on: 4 KiB on-chain into one new folder = 9 transactions, 58.07M gas, largest 12.80M (MIRROR + 3 key ANCHORs); 4 KiB into 5 new nested folders = 14 transactions (11 before: the 5 TAGs go as 3 + 2), largest 12.80M; a 9,400-byte chunk = 14.75M, the largest transaction seen (87.9% of 2^24). A forced 9,401-byte on-chain write was refused with nothing mined.
- **Sepolia's on-chain limit drops to 9,400 B** (from 16 KiB automatic / ~24 KB forced). The Explorer allows 125 × 9,400 B ≈ 1.17 MB through a multi-chunk manager; the SDK does not write multi-chunk stores, so it stops at one chunk. That is a deliberate divergence until multi-chunk writes land.
- A layer sent in parts is no longer atomic. The placement PIN is in the last part, so a failure mid-layer never leaves a reachable file without its contentType/contentHash/size bindings; the `landed` map of the error carries the earlier parts.
- Under a policy every batch costs one or more extra `eth_estimateGas` round trips, including single-record standalone verbs.
- The numbers are fixed in the table, not measured at write time. If Sepolia's prices change, or the devnet moves to them, the entry needs re-measuring (or the devnet an entry).
- Not covered: a single MIRROR whose URI is several KB is over the ceiling and cannot be split. In `fs.write` it is refused only at the MIRROR layer, after the DATA layer has mined (a partial write with the landed map); `mirrors.add` refuses it before sending.
- Public API: additive (new types, errors, error codes, config key, optional context fields) — a minor changeset.

## Alternatives considered

- **No split; rely on the wallet sending > 2^24.** Simplest and cheapest if MetaMask allows it — which is why this ADR is held. If MetaMask clamps, Sepolia uploads cannot be sent at all.
- **Set a gas limit ourselves** (pass the estimate, or a raised limit, as `gas`). Does not help a wallet that clamps the limit, and overrides the wallet's own estimation everywhere else.
- **Move the 3 PROPERTYs into the DATA layer.** They have `refUID = 0` and no dependencies, so L1 = DATA + file ANCHOR + 3 PROPERTYs (~9M) and L2 = MIRROR + 3 key ANCHORs (~12.6M) would fit with no extra transaction. Rejected for now so the SDK makes the same transactions as the Explorer; it changes the plan on every chain and does not cover long URIs or 5+ TAGs.
- **Multi-chunk on-chain writes** (several chunks under one manager). Would keep large on-chain files on Sepolia; the reader already handles `chunkCount`/`chunkAddress`. A follow-up slice, not part of this fallback.
- **Split #72's way exactly** (a queue of halves: after `[2]` of `[8]`, send the sibling `[2]`, then `[4]`). The SDK re-estimates the whole remainder after each part instead, which gives the same part sizes for every measured case (7 → 4 + 3, 4 PINs → 2 + 2, 5 TAGs → 3 + 2) and can need fewer transactions elsewhere, because later parts are sized against fresh state. The parts' contents differ from the Explorer's: its content layer is in key-interleaved plan order (MIRROR, 2 key ANCHORs, 1 PROPERTY | 1 key ANCHOR, 2 PROPERTYs), the SDK's in emission order (MIRROR, 3 key ANCHORs | 3 PROPERTYs). Every record is the same, so the end state on chain is the same.
