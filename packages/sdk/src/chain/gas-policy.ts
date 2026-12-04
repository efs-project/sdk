/**
 * Per-chain write gas policy (ADR-0024, Proposed — held until the MetaMask 2^24
 * check).
 *
 * Most chains need none: a write sends one EAS `multiAttest` per dependency layer
 * and stores on-chain bytes in one SSTORE2 chunk of up to ~24 KB. A chain gets an
 * entry here when its gas schedule makes those transactions too big for a wallet
 * that caps a transaction's gas LIMIT at 2^24 (16,777,216).
 *
 * Sepolia has one. Since its Amsterdam ("Glamsterdam") fork (EIP-8037/8038) new
 * storage and new code cost about 5–7x what they did. EIP-7825 caps only the
 * EXECUTION share of a transaction at 2^24, so the network mines larger gas
 * limits, but a wallet that clamps the whole limit cannot send them. Measured on
 * live Sepolia (read-only `eth_simulateV1`, 2026-12-04):
 *   - an account's first `fs.write` content layer (MIRROR + 3 key ANCHORs + 3
 *     PROPERTYs) is 16.97M; every extra 32 B of attestation data adds ~111.5k;
 *   - 5 visibility TAGs in one layer are 19.37M (~3.86M each);
 *   - an SSTORE2 chunk deploy is ~1,546–1,559 gas per byte + 0.21M (16 KiB =
 *     25.5M, 24,575 B = 38.2M; about 10,710 B is the most that fits 2^24).
 * With the entry, every layer is estimated and split under `maxBatchGas`, and the
 * on-chain store takes at most `maxChunkBytes` (a 9,400-byte chunk is ~14.75M).
 * The numbers are the v1 Explorer's (contracts PR #72), so both clients behave
 * the same way. They are fixed, not re-measured at write time: if a chain's prices
 * change, its entry needs measuring again.
 *
 * A chain WITHOUT an entry behaves exactly as before: no estimate calls, no split,
 * the 16 KiB auto-store default and the ~24 KB single-chunk ceiling.
 */

import { EfsError } from '../errors.js'

/** The write limits one chain needs. */
export type EfsGasPolicy = {
  /**
   * Highest gas ESTIMATE one `multiAttest` may have. A layer whose estimate is
   * over it is sent in parts (halved until each part fits, down to single
   * attestations); a single attestation over it fails closed before anything in
   * its layer is sent (`GasCeilingExceeded`). Each part, and each on-chain store
   * deploy, is sent with an explicit gas limit: its estimate + 20%, at most 2^24
   * ({@link policyGasLimit}), so the wallet does not pad it on its own terms.
   */
  maxBatchGas: bigint
  /**
   * Most content bytes one SSTORE2 chunk may hold on this chain. The no-mirrors
   * auto-store cap becomes `min(write.onchainAutoLimit ?? 16 KiB, maxChunkBytes)`,
   * and an explicit `{ storage: 'onchain' }` over it throws `MultiChunkUnsupported`
   * (the SDK writes ONE chunk; multi-chunk writes are not implemented).
   */
  maxChunkBytes: number
  /**
   * Longest MIRROR URI, in UTF-8 bytes, a write may attest on this chain. Each 32 B
   * of URI is a new storage slot, and one attestation cannot be split, so a long URI
   * (typically a `data:` URI) makes one MIRROR too big for `maxBatchGas` on its own.
   * Checked before the write's first transaction, so the refusal never leaves a
   * DATA without its MIRROR. Omitted ⇒ only MirrorResolver's 8,192-byte cap.
   */
  maxMirrorUriBytes?: number
}

/** EIP-7825's per-transaction gas cap, 2^24. Under a gas policy no SDK transaction asks
 * for a gas LIMIT above it. */
export const MAX_POLICY_GAS_LIMIT = 16_777_216n

/**
 * The explicit gas limit a write sends on a chain with a gas policy: the estimate plus
 * 20% for drift between estimate and inclusion, never above 2^24. The SDK supplies it
 * itself because a wallet left to estimate pads on its own terms (MetaMask: about
 * 1.5x), which can turn a 15M batch into a ~22.5M limit the wallet may then refuse.
 * With a site-supplied limit the wallet sends it as given. Every batch under a policy
 * is estimated at most `maxBatchGas` (15M on Sepolia), so the limit is at most 2^24.
 */
export function policyGasLimit(estimate: bigint): bigint {
  const padded = (estimate * 6n) / 5n
  return padded < MAX_POLICY_GAS_LIMIT ? padded : MAX_POLICY_GAS_LIMIT
}

/** The shortest `maxMirrorUriBytes` a policy may set: the SDK's own on-chain store
 * mirrors as a ~60-byte `web3://` URI, which must always pass. */
const MIN_MIRROR_URI_BYTES = 256

/** Sepolia's EIP-155 chain id. */
const SEPOLIA_CHAIN_ID = 11155111

/**
 * The built-in per-chain table. Only chains whose gas schedule needs it have an
 * entry; any other chain id resolves to `undefined` (no policy). Same numbers as
 * the v1 Explorer (contracts PR #72): 15,000,000 leaves ~1.78M of headroom under
 * 2^24 for estimate drift, and a 9,400-byte chunk deploy is ~14.75M.
 */
export const GAS_POLICIES: Readonly<Record<number, EfsGasPolicy>> = Object.freeze({
  [SEPOLIA_CHAIN_ID]: Object.freeze({
    maxBatchGas: 15_000_000n,
    maxChunkBytes: 9_400,
    // From #72's live MIRROR measurements: a `data:` MIRROR is ~8.1M at a ~1,368-byte
    // URI and ~13.0M at ~2,732 bytes, so ~3,600 gas per URI byte and 15M at ~3,290 B.
    // 3,000 leaves ~1M for an attester's first-write storage and estimate drift.
    maxMirrorUriBytes: 3_000,
  }),
})

/**
 * The gas policy a write on `chainId` runs under.
 *
 * @param chainId  The deployment's chain id.
 * @param override The client's `write.gasPolicy`: `undefined` ⇒ the built-in
 *   table; `false` ⇒ no policy even on a chain with a built-in entry; an object ⇒
 *   that policy, replacing the built-in entry (or applying one on a chain that has
 *   none — e.g. a fork that prices like Sepolia under another chain id).
 * @returns The policy, or `undefined` for none (behaviour exactly as without
 *   this module).
 * @throws {EfsError} `InvalidArgument` when an override object is malformed — a
 *   non-positive ceiling or chunk size would silently disable the limit it names.
 */
export function resolveGasPolicy(
  chainId: number,
  override?: EfsGasPolicy | false,
): EfsGasPolicy | undefined {
  if (override === false) return undefined
  if (override === undefined) return GAS_POLICIES[chainId]
  if (typeof override !== 'object' || override === null) {
    throw new EfsError(
      `EFS write: \`write.gasPolicy\` is ${String(override)} — pass a policy object, \`false\` to turn the policy off, or omit it for the built-in table.`,
      { code: 'InvalidArgument' },
    )
  }
  const { maxBatchGas, maxChunkBytes, maxMirrorUriBytes } = override as Partial<EfsGasPolicy>
  if (typeof maxBatchGas !== 'bigint' || maxBatchGas <= 0n) {
    throw new EfsError(
      `EFS write: \`write.gasPolicy.maxBatchGas\` is ${String(maxBatchGas)} — it must be a positive bigint (gas units, e.g. 15_000_000n). Pass \`write.gasPolicy: false\` to turn the policy off.`,
      { code: 'InvalidArgument' },
    )
  }
  if (typeof maxChunkBytes !== 'number' || !Number.isInteger(maxChunkBytes) || maxChunkBytes <= 0) {
    throw new EfsError(
      `EFS write: \`write.gasPolicy.maxChunkBytes\` is ${String(maxChunkBytes)} — it must be a positive integer byte count.`,
      { code: 'InvalidArgument' },
    )
  }
  if (
    maxMirrorUriBytes !== undefined &&
    (typeof maxMirrorUriBytes !== 'number' ||
      !Number.isInteger(maxMirrorUriBytes) ||
      maxMirrorUriBytes < MIN_MIRROR_URI_BYTES)
  ) {
    throw new EfsError(
      `EFS write: \`write.gasPolicy.maxMirrorUriBytes\` is ${String(maxMirrorUriBytes)} — it must be an integer byte count of at least ${MIN_MIRROR_URI_BYTES}, so the SDK's own \`web3://\` on-chain mirror always fits (omit it for no limit beyond MirrorResolver's).`,
      { code: 'InvalidArgument' },
    )
  }
  return {
    maxBatchGas,
    maxChunkBytes,
    ...(maxMirrorUriBytes !== undefined ? { maxMirrorUriBytes } : {}),
  }
}
