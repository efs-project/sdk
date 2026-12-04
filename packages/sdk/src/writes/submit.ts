/**
 * **Tier-1 (multi-signature, any-wallet) write submitter.**
 *
 * Takes a {@link FileWriteGraph} write plan (from `buildFileWriteGraph`) and
 * executes it as **one EAS `multiAttest` per dependency layer**, threading the
 * real mined UIDs from each layer into the symbolic references of the next. This
 * is the universal fallback path: it needs nothing from the wallet beyond plain
 * `attest`/`multiAttest` transactions, so it works on every wallet (no EIP-7702
 * batched-auth or EIP-5792 `wallet_sendCalls` required — those power the
 * one-signature Tier-2/Tier-0 paths).
 *
 * ## Why layer-by-layer (the UID-threading problem)
 *
 * A fresh attestation's EAS UID embeds `block.timestamp` (+ a collision bump), so
 * it is unknowable until mined (`EAS.sol` `_getUID`). When attestation B must
 * carry attestation A's UID (B's `refUID`, or a PIN's in-`data` `definition`), B
 * cannot be sent in the same tx as A using A's *real* UID. The graph models this
 * with {@link SymbolicRef}s; the submitter resolves them tier-by-tier:
 *
 *   1. Group the plan by layer (1 → 2 → 3).
 *   2. For each layer, in order: resolve every symbolic `refUID` / in-data
 *      `definition` against the {@link RefMap} of UIDs minted in *prior* layers,
 *      re-encoding any PIN `data` whose `definition` was symbolic; send one
 *      `multiAttest` for the whole layer.
 *   3. After the layer's tx mines, parse the EAS `Attested` events out of the
 *      receipt (one per attestation, **in submission order**) and record each
 *      layer attestation's `ref → real UID` into the map.
 *
 * Layer N+1's symbols are guaranteed (by the graph's construction) to reference
 * only layers ≤ N, so the map is always fully populated when a symbol is resolved.
 *
 * ## Extracting UIDs from the receipt — submission-order zip
 *
 * EAS's `multiAttest` emits exactly one `Attested(recipient, attester, uid,
 * schemaUID)` per created attestation, in the flattened order it iterated the
 * request: `requests[0].data[0..]`, then `requests[1].data[0..]`, etc. viem's
 * `parseEventLogs` returns the decoded logs in block/receipt order, which is that
 * same emission order. So the submitter keeps a **parallel flat array of refs**
 * in the identical flattened order it built the `multiAttest` requests, then zips
 * it against the parsed `Attested` UIDs. (It does NOT zip against the original
 * `PlannedAttestation` order — grouping-by-schema can reorder entries, so the
 * flat ref array is captured at request-build time, not assumed.)
 *
 * Robustness: the EAS contract is the only emitter of its `Attested` event, but a
 * resolver or a co-batched contract is not in play here (one `multiAttest` to the
 * EAS address), so every `Attested` in the receipt belongs to this call. The
 * submitter still filters by the EAS address and asserts the count matches the
 * layer size — a mismatch is a hard error (the receipt is not what we sent).
 *
 * ## Partial-write boundary
 *
 * Each layer is its own transaction and its own atomic unit (a resolver revert
 * reverts the *whole* layer tx — EFS resolvers `revert`/`return false`). If layer
 * K reverts, layers < K already mined: the file is **half-written** (e.g. DATA +
 * anchors exist but the placement PIN never landed, so the file is not yet
 * visible). The submitter surfaces this as a typed {@link WriteRevertedError}
 * carrying the failed layer, the refs in that layer, and the UIDs that *did* land
 * in earlier layers — the caller's recovery/resume signal.
 *
 * ## Hardlink plans — one signature
 *
 * A hardlink plan (`buildFileWriteGraph` with `content.kind === 'hardlink'`) has a
 * pre-existing concrete DATA UID and no cross-layer symbolic `refUID` — only the
 * placement PIN's `definition` references the fresh file-ANCHOR. The submitter
 * still must thread that one symbol, so it runs the same layered loop; the file-
 * ANCHOR (L2) and placement PIN (L3) are different layers, so it is two txs in the
 * fully general case. The truly single-tx case is any plan whose attestations all
 * live in one layer with no symbols — the loop naturally collapses to one tx then.
 *
 * ## Layers too big for one transaction (`maxBatchGas`, ADR-0024)
 *
 * On a chain with a gas policy (`chain/gas-policy.ts`; Sepolia since its Amsterdam
 * fork) a layer can need more gas than a wallet that caps the gas limit at 2^24 will
 * send. With `ctx.maxBatchGas` set, the submitter estimates each batch before it is
 * sent and, when the estimate is over, sends the layer in contiguous parts of its
 * EAS emission order (halving, down to single attestations), with the placement PIN
 * forced into the last part. Parts of a layer never reference each other (symbols
 * only reach STRICTLY earlier layers), so splitting changes no UID threading; it
 * does add a partial-write boundary inside the layer — the `landed` map of any later
 * failure carries the earlier parts. A single attestation is never split: it is sent
 * when its estimate leaves 5% headroom under 2^24 (`MAX_POLICY_ESTIMATE`, 15,978,300),
 * and refused with nothing more sent otherwise. Without `maxBatchGas` nothing here
 * changes: one `multiAttest` per layer and no estimate call.
 */

import type { Address, Hex, Log, TransactionReceipt } from 'viem'
import {
  BaseError,
  ContractFunctionRevertedError,
  HttpRequestError,
  InsufficientFundsError,
  TimeoutError,
  decodeAbiParameters,
  parseEventLogs,
} from 'viem'
import { resolveAnchorAbi } from '../chain/abi/indexer.js'
import {
  HEADROOM_REFUSAL,
  MAX_POLICY_ESTIMATE,
  fitsPolicyHeadroom,
  policyGasLimit,
} from '../chain/gas-policy.js'
import { easAbi, getAttestationAbi } from '../eas/abi.js'
import { buildMultiAttest } from '../eas/attest.js'
import { SchemaEncoder } from '../eas/schema-encoder.js'
import { EFS_SCHEMA_FIELDS } from '../eas/schemas.js'
import { EfsError, classifyError, isDefiniteSendRefusal } from '../errors.js'
import type { MirrorScanClient } from '../reads/mirror-scan.js'
import {
  type ReadabilityAddresses,
  readabilityGap,
  readabilityGapHelp,
} from '../reads/readability.js'
import { type ResolvePublicClient, resolvePathToAnchor } from '../reads/resolve.js'
import { isAbiRevertData } from '../revert-data.js'
import { SYSTEM_TAG_PATH } from '../types.js'
import {
  type FileWriteGraph,
  type PlannedAttestation,
  REF,
  type RefOrUID,
  type WriteLayer,
  ZERO_ADDRESS,
  ZERO_UID,
  isSymbolicRef,
} from './graph.js'
import type { CompletedOnchainStorage } from './onchain.js'
import { type TransportGateClient, assertTransportAnchors } from './transport-gate.js'

/** A resolved `ref → mined UID` table, accumulated layer by layer. */
export type RefMap = ReadonlyMap<string, Hex>

/**
 * The minimal viem wallet surface the submitter needs: send a contract write and
 * get back a tx hash. Structurally satisfied by a viem `WalletClient` (its
 * `writeContract`); kept narrow so the submitter is trivially mockable and does
 * not couple to the full client type.
 */
export interface SubmitWalletClient {
  writeContract(args: {
    address: Address
    abi: typeof easAbi
    functionName: 'multiAttest'
    args: readonly [
      readonly {
        schema: Hex
        data: readonly {
          recipient: Address
          expirationTime: bigint
          revocable: boolean
          refUID: Hex
          data: Hex
          value: bigint
        }[]
      }[],
    ]
    value: bigint
    /** Sent only under a gas policy (ADR-0024): the part's estimate + 20%, at most 2^24. */
    gas?: bigint
    account?: unknown
    chain?: unknown
  }): Promise<Hex>
}

/**
 * The minimal viem public surface the submitter needs: wait for a receipt. The
 * receipt's `logs` carry the `Attested` events the submitter parses.
 */
export interface SubmitPublicClient {
  waitForTransactionReceipt(args: { hash: Hex }): Promise<TransactionReceipt>
  /** EAS read used by the HARDLINK self-authorship gate (a viem `PublicClient`
   * satisfies this). Optional so minimal byte-write contexts keep working —
   * but a HARDLINK plan submitted without it FAILS CLOSED (the gate cannot be
   * skipped; see {@link submitWriteTier1}). */
  readContract?(args: {
    address: Address
    abi: unknown
    functionName: string
    args: readonly unknown[]
  }): Promise<unknown>
  /** Gas estimate for a layer part's `multiAttest`, used ONLY when
   * {@link SubmitContext.maxBatchGas} is set (a viem `PublicClient` satisfies
   * this). Absent under a gas policy ⇒ the write fails CLOSED before the first
   * send (`GasEstimateFailed`): without a size the batch could be one the wallet
   * cannot send. */
  estimateContractGas?(args: {
    address: Address
    abi: typeof easAbi
    functionName: 'multiAttest'
    args: MultiAttestCallArgs
    value: bigint
    account: Address
  }): Promise<bigint>
}

/** The `multiAttest` argument tuple the submitter sends (and estimates). */
type MultiAttestCallArgs = Parameters<SubmitWalletClient['writeContract']>[0]['args']

/** Execution context for {@link submitWriteTier1}. */
export interface SubmitContext {
  /** Sends each layer's `multiAttest` (a viem `WalletClient` satisfies this). */
  readonly walletClient: SubmitWalletClient
  /** Waits for each layer's receipt (a viem `PublicClient` satisfies this). */
  readonly publicClient: SubmitPublicClient
  /** The EAS contract address to attest against. */
  readonly easAddress: Address
  /** The EFSIndexer address — REQUIRED to submit HARDLINK plans (the gate's
   * readability proof scans the submitter's active mirrors on the target DATA
   * through it; a hardlink submission without it fails CLOSED). Byte-write
   * plans never touch it. */
  readonly indexerAddress?: Address
  /** The EdgeResolver address — REQUIRED alongside {@link indexerAddress} to submit
   * HARDLINK and SYMLINK→DATA plans: the readability proof reads the submitter's
   * active `contentHash` binding on the target through it (the default strict
   * reads throw `MissingContentHash` without one). Absent ⇒ those plans fail
   * CLOSED. Byte-write plans never touch it. */
  readonly edgeResolverAddress?: Address
  /**
   * The signing account. viem's `writeContract` requires an `account` unless the
   * wallet client was created with one bound; forwarded verbatim when set.
   */
  readonly account?: unknown
  /**
   * The chain to assert against. viem's `writeContract` requires a `chain`
   * unless bound on the client; forwarded verbatim when set.
   */
  readonly chain?: unknown
  /** Optional progress hook, fired once per mined `multiAttest` — once per layer,
   * or once per part of a layer sent in parts under {@link maxBatchGas}. */
  readonly onLayer?: (event: LayerResult) => void
  /**
   * Optional cancellation signal. Checked before each layer's irreversible
   * `multiAttest` — never mid-flight, since a tx already sent cannot be unsent.
   * Aborting between layers leaves a partial write (same boundary as a revert).
   */
  readonly signal?: AbortSignal
  /**
   * Optional live-chain assertion, re-run BEFORE each layer's `multiAttest` (not just
   * once at preflight). A multi-layer write fires one wallet confirmation per layer, so
   * an injected wallet can switch networks AFTER an earlier layer mined; without a
   * per-layer recheck the dependent layer would broadcast to the new chain while receipts
   * are still awaited on the deployment chain, leaving a partial write. The client wires
   * this to the wallet-vs-deployment chain guard (fails closed with `WrongChain`). Omitted
   * ⇒ no check (unit tests with a pre-validated mock).
   */
  readonly assertChain?: () => Promise<void>
  /**
   * Split target for ONE `multiAttest` of several attestations (ADR-0024; from the
   * chain's gas policy, `chain/gas-policy.ts`). When set, every batch is estimated
   * (`publicClient.estimateContractGas`, as the signing account) before it is
   * sent, and a layer whose estimate is over the ceiling goes out in contiguous
   * parts — halved until each fits, down to single attestations, re-estimated
   * against fresh state after each part lands. The file's placement PIN is always
   * in the LAST part of its layer, so a split layer never makes a file reachable
   * before its binding PINs land. A layer sent in parts is no longer atomic: a
   * failure in a later part carries the earlier parts in `landed`. A single
   * attestation is sent when its estimate is at most `MAX_POLICY_ESTIMATE`
   * (15,978,300: 5% headroom under 2^24), whatever this value. A missing estimate
   * method, a failed estimate, or one attestation over `MAX_POLICY_ESTIMATE` stops
   * the write before anything more in that layer is sent ({@link WriteNotSentError}
   * with a `GasEstimateFailed` / {@link GasCeilingExceeded} cause).
   *
   * Omitted ⇒ one `multiAttest` per layer and no estimate call (unchanged).
   */
  readonly maxBatchGas?: bigint
  /**
   * The chain gas policy's longest MIRROR URI in UTF-8 bytes (ADR-0024). Every
   * MIRROR in the plan is checked against it before the FIRST layer is sent: a
   * MIRROR over it could fail as {@link GasCeilingExceeded} at its own layer,
   * after the DATA it describes had landed. Omitted ⇒ no check.
   */
  readonly maxMirrorUriBytes?: number
}

/** What one layer's `multiAttest` produced. */
export interface LayerResult {
  /** The DAG layer (1 | 2 | 3). Under a gas ceiling ({@link SubmitContext.maxBatchGas})
   * a layer may be sent in several parts — each yields its own `LayerResult` (and
   * `onLayer` call) with the SAME `layer` number. */
  readonly layer: number
  /** The layer's (or layer part's) `multiAttest` tx hash. */
  readonly txHash: Hex
  /** The refs minted in this layer, in submission (event) order, with their UIDs. */
  readonly minted: readonly { readonly ref: string; readonly uid: Hex }[]
}

/** The structured result of a successful Tier-1 write. */
export interface Tier1WriteResult {
  /** Every created `ref → real UID`, across all layers. */
  readonly uids: RefMap
  /** Each layer's tx hash, in execution order (1 → 2 → 3). */
  readonly layerTxHashes: readonly Hex[]
  /** See {@link LayeredWriteResult.reused}. */
  readonly reused: RefMap
  /** See {@link LayeredWriteResult.revertedAttemptTxHashes}. */
  readonly revertedAttemptTxHashes: readonly Hex[]
  /** Per-layer breakdown (hash + minted refs), in execution order. */
  readonly layers: readonly LayerResult[]
  /** The file's content-identity DATA UID — the hardlink target for re-placement.
   * `undefined` for a hardlink plan (the DATA pre-existed; it is not re-minted). */
  readonly dataUID: Hex | undefined
  /** The placement-PIN UID — the attestation that makes the file visible at its path. */
  readonly placementPinUID: Hex
}

/** The message tail naming the rest of a layer that went in parts and was not sent. */
function notSentClause(notSentRefs: readonly string[]): string {
  return notSentRefs.length === 0
    ? ''
    : ` The rest of this layer was NOT sent (${notSentRefs.length} attestation(s): ${notSentRefs.join(', ')}) — a recovery must send these too.`
}

/**
 * Raised when a layer's `multiAttest` was SENT (a `txHash` exists) but did not
 * land cleanly — either the receipt wait failed ({@link WriteRevertedError.mined}
 * `=== false`: the tx may still mine later, a duplicate risk) or the receipt came
 * back `status: 'reverted'` ({@link WriteRevertedError.mined} `=== true`: it mined
 * and reverted). EITHER WAY a `txHash` is in flight, so the caller must NOT blindly
 * retry the whole write (it could double-submit the in-flight layer); the
 * {@link WriteRevertedError.txHash} is the handle to reconcile against the chain.
 *
 * The partial-write boundary still holds: layers before {@link WriteRevertedError.layer}
 * already mined (their UIDs are in {@link WriteRevertedError.landed}); this layer and
 * all later ones did not (cleanly). The file is half-written. Under a gas policy
 * (ADR-0024) a layer can go in parts: then earlier parts of THIS layer are in
 * `landed` too, `failedRefs` is the failed part, and the rest of the layer, never
 * sent, is {@link WriteRevertedError.notSentRefs}.
 *
 * For a failure where NO tx was ever sent (the `writeContract` call itself threw —
 * user rejection, wallet RPC error, preflight), see {@link WriteNotSentError}:
 * there is no `txHash` and nothing landed in this layer. For a receipt that
 * mined SUCCESSFULLY but whose `Attested` logs could not be decoded, see
 * {@link WriteUidsUnknownError}: those attestations DID mint — the opposite of
 * this class's contract.
 */
export class WriteRevertedError extends EfsError {
  /** The COMPLETED (irreversible) on-chain storage the write performed before
   * its EAS layers, when the auto-store path ran — attached by the fs.write
   * orchestrator so recovery reuses it (`storage.web3Uri` as an explicit
   * mirror) instead of paying for duplicate deploys. */
  storage?: CompletedOnchainStorage
  override name = 'WriteRevertedError'
  /** The DAG layer whose `multiAttest` was sent but did not land cleanly. */
  readonly layer: number
  /** The refs in the transaction that failed (none of which is known to have minted):
   * the whole layer, or, when the layer went in parts, the failed part only — see
   * {@link WriteRevertedError.notSentRefs} for the rest of the layer. */
  readonly failedRefs: readonly string[]
  /** Under a gas policy (ADR-0024) a layer can go in PARTS: the refs of THIS layer
   * after the part that failed, which were NOT sent (they never minted). Empty when
   * the layer went whole. Every LATER layer was not sent either. A recovery that
   * resends only the failed part would leave these out (e.g. the placement PIN). */
  readonly notSentRefs: readonly string[]
  /** The `ref → UID` table from layers (and earlier parts of this layer) that *did*
   * land before the failure. */
  readonly landed: RefMap
  /** The in-flight tx hash for the failed layer. Always present (a tx WAS sent) —
   * the reconciliation handle. (`WriteNotSentError` is the no-tx counterpart.) */
  readonly txHash: Hex
  /**
   * `true`  — the tx MINED and reverted (`receipt.status === 'reverted'`): a
   *           deterministic on-chain failure, the layer definitively did not apply.
   * `false` — the tx was sent but the receipt WAIT failed (timeout/RPC): the tx may
   *           still mine later, so the layer's outcome is UNKNOWN (duplicate risk on
   *           a naive retry). Reconcile via {@link WriteRevertedError.txHash}. */
  readonly mined: boolean
  constructor(
    layer: number,
    failedRefs: readonly string[],
    landed: RefMap,
    txHash: Hex,
    mined: boolean,
    cause: unknown,
    notSentRefs: readonly string[] = [],
  ) {
    const classified = classifyError(cause)
    const phase = mined
      ? `mined and reverted (tx ${txHash})`
      : `sent but its receipt could not be confirmed (tx ${txHash} may still mine)`
    super(
      `EFS write failed at layer ${layer} — ${phase} (${failedRefs.length} attestation(s): ${failedRefs.join(', ')}). ` +
        `${landed.size} attestation(s) from earlier layers (or earlier parts of this layer) already landed — the file is partially written.${notSentClause(notSentRefs)}`,
      { code: 'PartialBatchFailure', cause, details: classified.shortMessage },
    )
    this.layer = layer
    this.failedRefs = failedRefs
    this.notSentRefs = notSentRefs
    this.landed = landed
    this.txHash = txHash
    this.mined = mined
  }
}

/**
 * Raised when a layer's `multiAttest` MINED SUCCESSFULLY (`status: 'success'`)
 * but its `Attested` logs could not be extracted (an RPC returning incomplete
 * logs, or event drift) — every attestation in this layer therefore EXISTS
 * on-chain, with UNKNOWN UIDs. This is NOT a revert ({@link WriteRevertedError}:
 * `failedRefs` did not mint) and NOT an unsent layer ({@link WriteNotSentError}):
 * resending this layer — or retrying the whole write — would DUPLICATE every
 * attestation in it. Recovery re-reads the transaction's receipt logs (another
 * RPC works) to recover the UIDs. Later layers were NOT sent (their symbolic
 * refs needed these UIDs).
 */
export class WriteUidsUnknownError extends EfsError {
  /** See {@link WriteRevertedError.storage} — same attachment, same recovery. */
  storage?: CompletedOnchainStorage
  override name = 'WriteUidsUnknownError'
  /** The DAG layer that mined with unextractable logs. */
  readonly layer: number
  /** The refs in the mined transaction — every one EXISTS on-chain (UID unknown):
   * the whole layer, or the mined part when the layer went in parts. */
  readonly mintedRefs: readonly string[]
  /** Under a gas policy (ADR-0024) a layer can go in PARTS: the refs of THIS layer
   * after the part that failed, which were NOT sent (they never minted). Empty when
   * the layer went whole. Every LATER layer was not sent either. A recovery that
   * resends only the failed part would leave these out (e.g. the placement PIN). */
  readonly notSentRefs: readonly string[]
  /** The `ref → UID` table from layers (and earlier parts of this layer) that landed
   * BEFORE this transaction. */
  readonly landed: RefMap
  /** The MINED tx — the recovery handle (re-read its `Attested` logs). */
  readonly txHash: Hex
  constructor(
    layer: number,
    mintedRefs: readonly string[],
    landed: RefMap,
    txHash: Hex,
    cause: unknown,
    notSentRefs: readonly string[] = [],
  ) {
    const classified = classifyError(cause)
    super(
      `EFS write layer ${layer} MINED successfully (tx ${txHash}) but its Attested logs could not be extracted — all ${mintedRefs.length} attestation(s) in this transaction (${mintedRefs.join(', ')}) EXIST on-chain with unknown UIDs. Do NOT resend them or retry the write (either would duplicate them); recover the UIDs from the tx's receipt logs. ${landed.size} attestation(s) from earlier layers (or earlier parts of this layer) already landed; later layers were not sent.${notSentClause(notSentRefs)}`,
      { code: 'PartialBatchFailure', cause, details: classified.shortMessage },
    )
    this.layer = layer
    this.mintedRefs = mintedRefs
    this.notSentRefs = notSentRefs
    this.landed = landed
    this.txHash = txHash
  }
}

/**
 * Raised when a layer's `multiAttest` was NEVER SENT — the `writeContract` call
 * itself threw (user rejection, wallet/RPC error, or a client-side preflight/
 * simulation failure) before any transaction was broadcast. So NO tx hash exists
 * and THIS layer has no in-flight tx to duplicate — but that alone does NOT make
 * a whole-write retry safe: `fs.write` does not resume, so when earlier layers
 * ({@link WriteNotSentError.landed}) or completed storage (`storage`) exist, a
 * retry rebuilds the write from scratch — re-minting the landed attestations,
 * re-paying storage deploys, and possibly reverting on permanent duplicate
 * anchors. Only with an empty `landed` AND no `storage` is a plain retry safe.
 *
 * The partial-write boundary from PRIOR layers is preserved: layers before
 * {@link WriteNotSentError.layer} already mined (their UIDs are in
 * {@link WriteNotSentError.landed}). The no-txHash counterpart of
 * {@link WriteRevertedError} (which carries an in-flight `txHash`).
 */
export class WriteNotSentError extends EfsError {
  /** See {@link WriteRevertedError.storage} — same attachment, same recovery. */
  storage?: CompletedOnchainStorage
  override name = 'WriteNotSentError'
  /** The DAG layer whose `multiAttest` was never sent. */
  readonly layer: number
  /** The refs in the transaction that was never sent (none of which minted): the
   * whole layer's remainder, or the part that failed when the layer went in parts. */
  readonly failedRefs: readonly string[]
  /** Under a gas policy (ADR-0024) a layer can go in PARTS: the refs of THIS layer
   * after the part that failed, which were NOT sent (they never minted). Empty when
   * the layer went whole. Every LATER layer was not sent either. A recovery that
   * resends only the failed part would leave these out (e.g. the placement PIN). */
  readonly notSentRefs: readonly string[]
  /** The `ref → UID` table from layers (and earlier parts of this layer) that *did*
   * land before this attempt. */
  readonly landed: RefMap
  constructor(
    layer: number,
    failedRefs: readonly string[],
    landed: RefMap,
    cause: unknown,
    notSentRefs: readonly string[] = [],
  ) {
    const classified = classifyError(cause)
    const guidance =
      landed.size === 0
        ? `No earlier EAS layer landed. If no completed storage is attached ('storage'), nothing from this attempt is on-chain and a retry is safe; with 'storage' attached, pass storage.web3Uri as an explicit mirror on the retry instead of re-paying the deploy.`
        : `${landed.size} attestation(s) from earlier layers (or earlier parts of this layer) ALREADY LANDED and fs.write does not resume — a whole-write retry would re-mint them (and can revert on permanent duplicate anchors). Recover from 'landed' (and 'storage', when attached) instead of retrying.`
    super(
      `EFS write could not be sent at layer ${layer} — the transaction was never broadcast (${failedRefs.length} attestation(s): ${failedRefs.join(', ')}). No tx is in flight for this layer. ${guidance}${notSentClause(notSentRefs)}`,
      { code: 'PartialBatchFailure', cause, details: classified.shortMessage },
    )
    this.layer = layer
    this.failedRefs = failedRefs
    this.notSentRefs = notSentRefs
    this.landed = landed
  }
}

/**
 * Raised when a layer's `eth_sendTransaction` failed WITHOUT a response — the
 * transport dropped (connection loss / timeout) after the request may already
 * have reached the node — or with a response that cannot prove nothing was sent
 * (a node-signed send answered `-32000 "execution reverted"`, which viem may have
 * retried as `wallet_sendTransaction`; see `classifyError`). Such a revert also
 * skips the slot-race retry. Either way, whether the tx was broadcast is UNKNOWN: it may
 * still mine, and there is NO hash to reconcile by. Distinct from
 * {@link WriteNotSentError} (a refusal RESPONSE proves nothing was broadcast)
 * and {@link WriteRevertedError} (a hash exists). A blind retry can duplicate
 * the layer's attestations or revert on permanent duplicate anchors — check
 * the signing account's pending txs/nonce (or the layer's `Attested` events)
 * before retrying.
 */
export class WriteSendUnknownError extends EfsError {
  /** See {@link WriteRevertedError.storage} — same attachment, same recovery. */
  storage?: CompletedOnchainStorage
  override name = 'WriteSendUnknownError'
  /** The DAG layer whose send outcome is unknown. */
  readonly layer: number
  /** The refs in the transaction whose send is unknown — possibly minted, possibly
   * not: the whole layer, or the part when the layer went in parts. */
  readonly refs: readonly string[]
  /** Under a gas policy (ADR-0024) a layer can go in PARTS: the refs of THIS layer
   * after the part that failed, which were NOT sent (they never minted). Empty when
   * the layer went whole. Every LATER layer was not sent either. A recovery that
   * resends only the failed part would leave these out (e.g. the placement PIN). */
  readonly notSentRefs: readonly string[]
  /** The `ref → UID` table from layers (and earlier parts of this layer) that landed
   * BEFORE this transaction. */
  readonly landed: RefMap
  constructor(
    layer: number,
    refs: readonly string[],
    landed: RefMap,
    cause: unknown,
    notSentRefs: readonly string[] = [],
  ) {
    const classified = classifyError(cause)
    super(
      `EFS write layer ${layer}: the send failed WITHOUT a response — the transport dropped, so whether the transaction was broadcast is UNKNOWN and it MAY still mine (${refs.length} attestation(s): ${refs.join(', ')}; no tx hash is available). Do NOT blindly retry — a broadcast layer would be duplicated (or revert on permanent duplicate anchors); check the signing account's pending transactions/nonce or the layer's Attested events first. ${landed.size} attestation(s) from earlier layers (or earlier parts of this layer) already landed; later layers were not sent.${notSentClause(notSentRefs)}`,
      { code: 'PartialBatchFailure', cause, details: classified.shortMessage },
    )
    this.layer = layer
    this.refs = refs
    this.notSentRefs = notSentRefs
    this.landed = landed
  }
}

/**
 * One attestation's `multiAttest` gas estimate is above `MAX_POLICY_ESTIMATE`
 * (15,978,300, ADR-0024): halving cannot make it smaller, and its 2^24 gas limit
 * would leave under 5% for drift between estimate and inclusion — an out-of-gas
 * revert is mined and paid for. Thrown as the `cause` of a {@link WriteNotSentError}
 * BEFORE anything more in that layer is sent. Typical trigger: a MIRROR whose URI
 * is several KB long (each 32 B of attestation data costs ~111.5k on Sepolia).
 */
export class GasCeilingExceeded extends EfsError {
  override name = 'GasCeilingExceeded'
  /** The plan ref of the attestation that does not fit. */
  readonly ref: string
  /** Its `multiAttest` gas estimate, alone. */
  readonly estimate: bigint
  /** The most one transaction is sent with: `MAX_POLICY_ESTIMATE` (15,978,300). */
  readonly ceiling: bigint
  constructor(ref: string, estimate: bigint, ceiling: bigint) {
    super(
      `EFS write: attestation '${ref}' alone needs about ${estimate} gas — ${HEADROOM_REFUSAL}. One attestation cannot be split, so it was not sent. Shorten its data (e.g. a shorter mirror URI) or write it on a chain without a gas policy.`,
      { code: 'GasCeilingExceeded' },
    )
    this.ref = ref
    this.estimate = estimate
    this.ceiling = ceiling
  }
}

/**
 * Under a gas policy ({@link SubmitContext.maxBatchGas}, ADR-0024) a batch's gas
 * could not be estimated — the public client has no `estimateContractGas`, no
 * signing account is resolvable, or the estimate failed for a SINGLE attestation
 * (a batch of several whose estimate fails without revert evidence is halved
 * first, since some nodes refuse to estimate a batch over their own gas cap). A
 * revert with evidence is not this error: it is reported as the revert itself.
 * Without a size the batch could be one the wallet cannot send, so the write stops
 * closed. Thrown as the `cause` of a {@link WriteNotSentError}; the estimate
 * failure (if any) is its own `cause`.
 */
export class GasEstimateFailed extends EfsError {
  override name = 'GasEstimateFailed'
  /** The refs whose batch could not be estimated. */
  readonly refs: readonly string[]
  constructor(refs: readonly string[], reason: string, cause?: unknown) {
    super(
      `EFS write: could not estimate the gas of a batch of ${refs.length} attestation(s) (${refs.join(', ')}) under this chain's per-transaction gas limit — ${reason}. Nothing in this batch was sent.`,
      {
        code: 'GasEstimateFailed',
        ...(cause !== undefined ? { cause, details: classifyError(cause).shortMessage } : {}),
      },
    )
    this.refs = refs
  }
}

/** The r3741157003 gate: verify a hardlink plan's DATA is authored by the
 * submitting account BEFORE any layer broadcasts. Fails CLOSED when the
 * context cannot resolve a signing account or lacks `readContract` — a
 * foreign hardlink yields a visible-but-unreadable file (lens-scoped reads key
 * mirrors/properties on the placement attester), so the check is mandatory. */
async function assertHardlinkSelfAuthored(plan: FileWriteGraph, ctx: SubmitContext): Promise<void> {
  if (!plan.hardlink) return
  // The target rides on the plan stamp (covers stamped edge plans, whose PIN
  // ref differs); the placement-PIN lookup is the legacy fallback.
  const pin = plan.attestations.find((a) => a.ref === REF.PLACEMENT_PIN)
  const dataUID =
    plan.hardlinkDataUID ??
    (pin !== undefined && typeof pin.refUID === 'string' ? pin.refUID : undefined)
  if (dataUID === undefined) {
    // FAIL CLOSED (r3741235140): a builder-made hardlink plan always carries a
    // concrete PIN refUID — a symbolic/missing target means a hand-built plan
    // that could mint a non-DATA in an earlier layer and place it into the
    // wrong schema slot with every check skipped.
    throw new EfsError(
      'EFS write: a HARDLINK plan must carry a CONCRETE placement-PIN refUID (the pre-existing DATA UID). A symbolic or missing target cannot be verified — rebuild the plan with buildFileWriteGraph.',
      { code: 'InvalidArgument' },
    )
  }
  const submitter = submitterAddressOf(ctx)
  if (submitter === undefined) {
    throw new EfsError(
      'EFS write: a HARDLINK plan requires a resolvable signing account (ctx.account, or a wallet client with a bound account) — the self-authorship gate must verify the DATA author before placement.',
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.publicClient.readContract === undefined) {
    throw new EfsError(
      'EFS write: a HARDLINK plan requires a publicClient with readContract — the self-authorship gate reads the DATA attestation before placement.',
      { code: 'InvalidArgument' },
    )
  }
  const att = (await ctx.publicClient.readContract({
    address: ctx.easAddress,
    abi: getAttestationAbi,
    functionName: 'getAttestation',
    args: [dataUID],
  })) as { attester?: Address; schema?: Hex } | undefined
  const author = att?.attester
  if (author === undefined || author.toLowerCase() !== submitter.toLowerCase()) {
    throw new EfsError(
      `EFS write: the hardlink DATA ${dataUID} is authored by ${author ?? '0x0 (unknown UID)'}, not the submitting account ${submitter}. A foreign hardlink resolves to a file whose mirrors/properties are INVISIBLE under your lens (unreadable, unverifiable). Re-publish the bytes as your own write instead. (Solidity parity: EFSLib.ForeignDataUID.)`,
      { code: 'InvalidArgument' },
    )
  }
  // The target must BE a DATA (r3741189815): EdgeResolver indexes the PIN under
  // the TARGET's actual schema while file resolution reads the DATA slot, so a
  // self-authored ANCHOR/PROPERTY target would yield a confirmed receipt for a
  // file no SDK reader can find. The expected UID rides ON THE PLAN (the
  // builder stamps `dataSchemaUID` from its schema set) — a plan without the
  // stamp fails CLOSED. (Solidity parity: EFSLib.NotDataUID.)
  const expected = plan.dataSchemaUID
  if (expected === undefined) {
    throw new EfsError(
      'EFS write: this HARDLINK plan carries no dataSchemaUID stamp — rebuild it with buildFileWriteGraph (the gate must verify the target is a DATA attestation before placement).',
      { code: 'InvalidArgument' },
    )
  }
  const schema = att?.schema
  if (schema === undefined || schema.toLowerCase() !== expected.toLowerCase()) {
    throw new EfsError(
      `EFS write: the hardlink target ${dataUID} is not a DATA attestation (schema ${schema ?? 'unknown'}, expected ${expected}). The placement PIN would index under the target's actual schema while file resolution reads the DATA slot — a confirmed receipt for a file no reader can find. (Solidity parity: EFSLib.NotDataUID.)`,
      { code: 'InvalidArgument' },
    )
  }
  // READABILITY proof (r3741235144): authorship + schema are not enough — a
  // self-authored bare DATA (e.g. minted via the raw EAS verbs) hardlinks
  // "successfully" and then EVERY read fails, because the hardlink builder
  // deliberately emits no retrieval metadata (the self-dedup contract presumes
  // it exists). Require an ACTIVE mirror AND a well-formed contentHash, both
  // authored by the submitter, before broadcasting — reads scope both to the
  // placement attester, and the default strict reads need the hash too.
  const where = readabilityWhere(plan, ctx, 'HARDLINK')
  // The SHARED readability predicate (reads/readability.ts) — a gate must ask
  // exactly what the reader asks, over exactly the window the reader (and the
  // router) can see (r3742238093).
  const gap = await readabilityGap(ctx.publicClient as MirrorScanClient, where, dataUID, submitter)
  if (gap !== undefined) {
    throw new EfsError(
      `EFS write: the hardlink placement would confirm but never be readable by default — ${readabilityGapHelp(gap, dataUID, submitter)}. (The hardlink builder emits no retrieval metadata; publish the bytes with fs.write first, which attests both.)`,
      { code: 'InvalidArgument' },
    )
  }
}

/** The readability predicate's addresses for a stamped HARDLINK / SYMLINK plan.
 * Fails CLOSED when a stamp or a context address is missing — the gate must be
 * able to ask the reader's questions before anything broadcasts. */
function readabilityWhere(
  plan: FileWriteGraph,
  ctx: SubmitContext,
  kind: 'HARDLINK' | 'SYMLINK',
): ReadabilityAddresses {
  const mirrorSchema = plan.mirrorSchemaUID
  const propertySchema = plan.propertySchemaUID
  if (mirrorSchema === undefined || propertySchema === undefined) {
    throw new EfsError(
      `EFS write: this ${kind} plan carries no mirrorSchemaUID/propertySchemaUID stamp — rebuild it with the SDK builder (the gate must verify the target has an active mirror AND a contentHash).`,
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.indexerAddress === undefined || ctx.edgeResolverAddress === undefined) {
    throw new EfsError(
      `EFS write: a ${kind} plan requires ctx.indexerAddress (the EFSIndexer) and ctx.edgeResolverAddress (the EdgeResolver) — the gate must verify the target has an active mirror AND a contentHash before placement.`,
      { code: 'InvalidArgument' },
    )
  }
  return {
    indexer: ctx.indexerAddress,
    edgeResolver: ctx.edgeResolverAddress,
    eas: ctx.easAddress,
    propertySchema,
    mirrorSchema,
  }
}

/** r3741288472: a plan that REUSES a concrete existing file-ANCHOR
 * (overwrite/relink) must prove the reused definition IS an ANCHOR before
 * broadcasting — path resolution only reaches ANCHOR definitions, so a
 * PROPERTY/DATA/nonexistent UID skips the anchor mint and confirms a placement
 * `fs.*` can never discover. Runs at the layered boundary like the hardlink
 * gates; a no-op for plans that mint a fresh anchor. Fails CLOSED when the
 * context lacks `readContract` or the plan lacks the `anchorSchemaUID` stamp.
 * (fs.write resolves the UID via `resolveAnchor` — an ANCHOR by construction —
 * so for it this is one extra defense-in-depth read per overwrite.) */
async function assertConcreteAnchorIsAnchor(
  plan: FileWriteGraph,
  ctx: SubmitContext,
): Promise<void> {
  const target = plan.existingAnchorUID
  if (target === undefined) return
  const expected = plan.anchorSchemaUID
  if (expected === undefined) {
    throw new EfsError(
      'EFS write: this plan reuses a concrete file-ANCHOR but carries no anchorSchemaUID stamp — rebuild it with buildFileWriteGraph (the gate must verify the reused definition is an ANCHOR).',
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.publicClient.readContract === undefined) {
    throw new EfsError(
      'EFS write: a plan reusing a concrete file-ANCHOR requires a publicClient with readContract — the gate must verify the reused definition is an ANCHOR before placement.',
      { code: 'InvalidArgument' },
    )
  }
  const att = (await ctx.publicClient.readContract({
    address: ctx.easAddress,
    abi: getAttestationAbi,
    functionName: 'getAttestation',
    args: [target],
  })) as { schema?: Hex; refUID?: Hex; data?: Hex } | undefined
  const schema = att?.schema
  if (schema === undefined || schema.toLowerCase() !== expected.toLowerCase()) {
    throw new EfsError(
      `EFS write: the reused file-ANCHOR ${target} is not an ANCHOR attestation (schema ${schema ?? 'unknown'}, expected ${expected}) — path resolution discovers placements through ANCHOR nodes only, so this placement would confirm but never be found.`,
      { code: 'InvalidArgument' },
    )
  }
  // BUCKET check — UNCONDITIONAL (r3741378774): decode every reused/definition
  // anchor's (name, forSchema) payload and require the plan's expected bucket
  // (files: DATA; property bindings: PROPERTY) even when no parent/name slot
  // was stamped — reads only discover anchors in the right bucket, so a
  // generic-folder or wrong-bucket ANCHOR yields a confirmed-but-invisible
  // write. (The first attempt at this hoist never landed — a script fault this
  // review caught; the pins.place inline gate had masked it in tests.)
  let name: string | undefined
  let forSchema: Hex | undefined
  try {
    const [n, f] = decodeAbiParameters(
      [{ type: 'string' }, { type: 'bytes32' }],
      att?.data as Hex,
    ) as [string, Hex]
    name = n
    forSchema = f
  } catch {
    throw new EfsError(
      `EFS write: the reused/definition ANCHOR ${target}'s payload does not decode as (name, forSchema) — it does not name a slot.`,
      { code: 'InvalidArgument' },
    )
  }
  const expectedBucket = plan.existingAnchorForSchema ?? plan.dataSchemaUID
  if (expectedBucket !== undefined && forSchema.toLowerCase() !== expectedBucket.toLowerCase()) {
    throw new EfsError(
      `EFS write: the reused/definition ANCHOR ${target} lives in bucket ${forSchema}, not the expected bucket ${expectedBucket} — reads resolve anchors per-bucket, so this write would confirm but never be discovered.`,
      { code: 'InvalidArgument' },
    )
  }
  // SLOT BINDING (r3741335345/r3741378777): when the builder stamped the
  // REQUESTED slot, verify the anchor's refUID (parent) and decoded name match
  // it — a valid ANCHOR from a DIFFERENT slot would silently write another
  // path/key. Caller-chosen-anchor plans carry no slot stamps and skip only
  // THIS part.
  const expectedParent = plan.existingAnchorParentUID
  const expectedName = plan.existingAnchorName
  if (expectedParent !== undefined) {
    const refUID = att?.refUID
    if (refUID === undefined || refUID.toLowerCase() !== expectedParent.toLowerCase()) {
      throw new EfsError(
        `EFS write: the reused ANCHOR ${target} hangs under parent ${refUID ?? 'unknown'}, not the requested parent ${expectedParent} — this write would land at a DIFFERENT slot while the requested one stays unchanged.`,
        { code: 'InvalidArgument' },
      )
    }
  }
  if (expectedName !== undefined && name !== expectedName) {
    throw new EfsError(
      `EFS write: the reused ANCHOR ${target} is named '${name}', not the requested '${expectedName}' — this write would land at a DIFFERENT slot.`,
      { code: 'InvalidArgument' },
    )
  }
}

/** r3741562776: a SYMLINK plan pointing DIRECTLY at a DATA must prove the
 * submitting author holds an active mirror AND a well-formed contentHash on it — path resolution reports the
 * symlink author as `resolvedBy` and reads scope retrieval metadata to that
 * address, so a foreign-metadata (or bare) DATA target yields a discoverable
 * path whose every read fails. Keyed on the builder's `symlinkTargetUID` stamp;
 * ANCHOR targets no-op (the walk continues into their own placements). Fails
 * CLOSED on a context that cannot run the reads. The namespace verb runs the
 * same proof inline (guarded reads, tailored errors); this boundary is the
 * backstop for the exported builder + executor pair. */
async function assertSymlinkTargetReadable(
  plan: FileWriteGraph,
  ctx: SubmitContext,
): Promise<void> {
  const target = plan.symlinkTargetUID
  if (target === undefined) return
  const submitter = submitterAddressOf(ctx)
  if (submitter === undefined) {
    throw new EfsError(
      'EFS write: a SYMLINK plan requires a resolvable signing account — the readability gate must verify the author mirrors a DATA target.',
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.publicClient.readContract === undefined) {
    throw new EfsError(
      'EFS write: a SYMLINK plan requires a publicClient with readContract — the readability gate must inspect the target before broadcasting.',
      { code: 'InvalidArgument' },
    )
  }
  const att = (await ctx.publicClient.readContract({
    address: ctx.easAddress,
    abi: getAttestationAbi,
    functionName: 'getAttestation',
    args: [target],
  })) as { schema?: Hex } | undefined
  const expected = plan.dataSchemaUID
  if (expected === undefined || att?.schema?.toLowerCase() !== expected.toLowerCase()) {
    return // not a DATA target — the walk carries the placement winner's metadata
  }
  const where = readabilityWhere(plan, ctx, 'SYMLINK')
  const gap = await readabilityGap(ctx.publicClient as MirrorScanClient, where, target, submitter)
  if (gap !== undefined) {
    throw new EfsError(
      `EFS write: the symlink target ${target} is a DATA the author cannot vouch for — the link would resolve but never be readable by default (resolvedBy is the symlink author): ${readabilityGapHelp(gap, target, submitter)}. Or symlink to the file's ANCHOR instead.`,
      { code: 'InvalidArgument' },
    )
  }
}

/** MirrorResolver's transport predicate, run BEFORE layer 1 (r3741671356) —
 * the backstop for the exported builder + executor pair (the orchestrated
 * fs.write path runs the SAME shared check before its paid storage deploys,
 * r3741715493). Skipped for mirror-less plans; fails CLOSED when the context
 * cannot read. */
async function assertMirrorTransportsValid(
  plan: FileWriteGraph,
  ctx: SubmitContext,
): Promise<void> {
  const defs = plan.mirrorTransportUIDs
  if (defs === undefined || defs.length === 0) return
  const expectedAnchorSchema = plan.anchorSchemaUID
  if (expectedAnchorSchema === undefined) {
    throw new EfsError(
      'EFS write: this plan carries mirrors but no anchorSchemaUID stamp — rebuild it with buildFileWriteGraph (the gate must verify each transport anchor).',
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.publicClient.readContract === undefined || ctx.indexerAddress === undefined) {
    throw new EfsError(
      'EFS write: verifying mirror transports needs a publicClient with readContract and ctx.indexerAddress — MirrorResolver rejects a bad transport only AFTER the DATA layer mines.',
      { code: 'InvalidArgument' },
    )
  }
  await assertTransportAnchors(
    ctx.publicClient as TransportGateClient,
    { eas: ctx.easAddress, indexer: ctx.indexerAddress },
    expectedAnchorSchema,
    defs,
  )
}

/** The address that will actually SIGN this submission: `ctx.account` when set
 * (viem accepts an address or an `Account`), else the wallet client's bound
 * account. `undefined` when neither is resolvable (viem then requires the
 * wallet to carry one, and the send fails on its own terms). */
export function submitterAddressOf(ctx: SubmitContext): Address | undefined {
  const ctxAccount =
    typeof ctx.account === 'string'
      ? (ctx.account as Address)
      : (ctx.account as { address?: Address } | undefined)?.address
  return ctxAccount ?? (ctx.walletClient as { account?: { address?: Address } }).account?.address
}

/** Reject a declared `attester` that is not the account actually signing
 * (r3741867406). Lenses key on the attester, and it is stamped into the
 * receipt's {@link WriteRoles} and (on the submitter seam) `DataRef.resolvedBy`
 * — a mismatch produces a CONFIRMED receipt attributing on-chain attestations
 * to an address that did not author them, and refs that read under the wrong
 * lens. Rejected rather than silently corrected: a divergent attester means the
 * caller's model of who is writing is wrong. (Role DIVERGENCE for
 * relayer/paymaster mechanisms is expressed through `roles`, not by lying about
 * the author — the Tier-1 author is always the signer.) */
export function assertAttesterIsSigner(ctx: SubmitContext, attester: Address): void {
  const signer = submitterAddressOf(ctx)
  if (signer === undefined) return // nothing to compare against; viem enforces its own requirement
  if (signer.toLowerCase() !== attester.toLowerCase()) {
    throw new EfsError(
      `EFS write: the declared attester ${attester} is not the signing account ${signer} — the receipt (and any DataRef derived from it) would attribute these attestations to an address that did not author them, and reads through that ref would use the wrong lens.`,
      { code: 'InvalidArgument' },
    )
  }
}

/** The visibility TAGs for PRE-EXISTING ancestor folders target concrete UIDs
 * supplied by the caller, and they sit in the LAST layer — so a UID that is not
 * an ANCHOR reverts only after the DATA, file anchor, metadata and placement
 * have mined: a paid, half-applied write (r3742072004). Verify each is an
 * ANCHOR attestation before layer 1. Folder anchors live in the GENERIC bucket,
 * so only the schema is checked (no `forSchema` constraint). Fails CLOSED when
 * the context cannot read. */
async function assertAncestorTagTargets(plan: FileWriteGraph, ctx: SubmitContext): Promise<void> {
  const targets = plan.ancestorTagUIDs
  if (targets === undefined || targets.length === 0) return
  const expected = plan.anchorSchemaUID
  if (expected === undefined) {
    throw new EfsError(
      'EFS write: this plan tags pre-existing ancestors but carries no anchorSchemaUID stamp — rebuild it with buildFileWriteGraph.',
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.publicClient.readContract === undefined) {
    throw new EfsError(
      'EFS write: verifying ancestor tag targets needs a publicClient with readContract — a non-ANCHOR target reverts only AFTER the rest of the write has mined.',
      { code: 'InvalidArgument' },
    )
  }
  for (const target of new Set(targets)) {
    const att = (await ctx.publicClient.readContract({
      address: ctx.easAddress,
      abi: getAttestationAbi,
      functionName: 'getAttestation',
      args: [target],
    })) as { schema?: Hex } | undefined
    if (att?.schema === undefined || att.schema.toLowerCase() !== expected.toLowerCase()) {
      throw new EfsError(
        `EFS write: the ancestor tag target ${target} is not an ANCHOR attestation (schema ${att?.schema ?? 'unknown'}) — its visibility TAG would revert in the LAST layer, after the file had already been written.`,
        { code: 'InvalidArgument' },
      )
    }
  }
}

/** The Overview visibility TAG's `definition` is the concrete `/tags/system`
 * anchor. It sits at `m + 3` — after the DATA, file anchor, mirrors and metadata
 * — so a well-shaped but nonexistent definition is rejected by the resolver only
 * once those have mined: the same paid, half-applied write as a bad ancestor tag
 * target (r3742750213). `writes/overview.ts` resolves this from the path and
 * refuses ZERO, but `buildFileWriteGraph` is exported, so a direct caller can
 * supply anything. Verified against the ANCHOR schema before layer 1; fails
 * CLOSED when the context cannot read. */
async function assertOverviewTagDefinition(
  plan: FileWriteGraph,
  ctx: SubmitContext,
): Promise<void> {
  const def = plan.overviewSystemTagDefUID
  if (def === undefined) return
  const expected = plan.anchorSchemaUID
  if (expected === undefined) {
    throw new EfsError(
      'EFS write: this plan carries an Overview system TAG but no anchorSchemaUID stamp — rebuild it with buildFileWriteGraph.',
      { code: 'InvalidArgument' },
    )
  }
  if (def === ZERO_UID) {
    throw new EfsError(
      'EFS write: the Overview system TAG definition is the ZERO UID — resolve /tags/system before building the plan (efs.fs.overview does this), or omit the Overview TAG.',
      { code: 'InvalidArgument' },
    )
  }
  if (ctx.publicClient.readContract === undefined) {
    throw new EfsError(
      'EFS write: verifying the Overview system TAG definition needs a publicClient with readContract — a bad definition reverts only AFTER the DATA, anchor, mirrors and metadata have mined.',
      { code: 'InvalidArgument' },
    )
  }
  const att = (await ctx.publicClient.readContract({
    address: ctx.easAddress,
    abi: getAttestationAbi,
    functionName: 'getAttestation',
    args: [def],
  })) as { schema?: Hex } | undefined
  if (att?.schema === undefined || att.schema.toLowerCase() !== expected.toLowerCase()) {
    throw new EfsError(
      `EFS write: the Overview system TAG definition ${def} is not an ANCHOR attestation (schema ${att?.schema ?? 'unknown'}) — the TAG would revert after the file had already been written.`,
      { code: 'InvalidArgument' },
    )
  }
  // "Some ANCHOR" is NOT enough (r3742782644). Directory reads resolve the
  // `system` exclusion to the CANONICAL /tags/system anchor, so a TAG minted
  // under any other tag definition — /tags/nsfw, say — confirms happily and
  // still leaves the README visible in safety-filtered listings: the Overview
  // contract silently unfulfilled rather than loudly broken. Pin it to the
  // anchor the reader will actually look for.
  if (ctx.indexerAddress === undefined) {
    throw new EfsError(
      `EFS write: verifying the Overview system TAG definition needs \`indexerAddress\` to resolve ${SYSTEM_TAG_PATH} — without it a definition that is merely SOME anchor would mint a TAG the directory filter ignores.`,
      { code: 'InvalidArgument' },
    )
  }
  const canonical = await resolvePathToAnchor(
    ctx.publicClient as unknown as ResolvePublicClient,
    ctx.indexerAddress,
    SYSTEM_TAG_PATH,
  )
  if (def.toLowerCase() !== canonical.toLowerCase()) {
    throw new EfsError(
      `EFS write: the Overview system TAG definition ${def} is not this deployment's ${SYSTEM_TAG_PATH} anchor (${canonical}). The TAG would mine under the wrong definition, and the directory filter — which resolves ${SYSTEM_TAG_PATH} itself — would keep listing the README as a visible sibling.`,
      { code: 'InvalidArgument' },
    )
  }
}

/** PURE structural preflight of a plan's symbolic wiring (r3742105026): every
 * symbolic reference must name a ref minted in a STRICTLY EARLIER layer, and
 * ref ids must be unique. `buildLayerRequests` enforces this per layer while
 * submitting, which is far too late — a plan whose LATER layer is malformed
 * broadcast (and paid for) its earlier layers first, and the resulting generic
 * error carried none of the structured partial-write recovery state. Run over
 * the whole plan before layer 1 so a malformed plan costs nothing. */
function assertPlanRefsResolvable(plan: FileWriteGraph): void {
  const layerOf = new Map<string, number>()
  for (const att of plan.attestations) {
    if (layerOf.has(att.ref)) {
      throw new EfsError(
        `EFS write: the plan defines ref '${att.ref}' more than once — ref ids must be unique (the submitter resolves symbols by name).`,
        { code: 'InvalidArgument' },
      )
    }
    layerOf.set(att.ref, att.layer)
  }
  const check = (r: unknown, att: PlannedAttestation, what: string): void => {
    if (!isSymbolicRef(r as RefOrUID)) return
    const name = (r as { ref: string }).ref
    const at = layerOf.get(name)
    if (at === undefined) {
      throw new EfsError(
        `EFS write: '${att.ref}' references '${name}' as its ${what}, but no attestation in the plan mints it — the plan is malformed.`,
        { code: 'InvalidArgument' },
      )
    }
    if (at >= att.layer) {
      throw new EfsError(
        `EFS write: '${att.ref}' (layer ${att.layer}) references '${name}' as its ${what}, which mints in layer ${at} — a symbolic reference must resolve in a STRICTLY earlier layer (this is a ${at === att.layer ? 'intra-layer' : 'forward'} reference).`,
        { code: 'InvalidArgument' },
      )
    }
  }
  for (const att of plan.attestations) {
    check(att.refUID, att, 'refUID')
    for (const d of att.dataRefs ?? []) check(d.ref, att, 'data reference')
  }
}

// One PIN encoder, reused to re-encode `definition` once it's resolved. The PIN
// schema is `bytes32 definition` (EFS_SCHEMA_FIELDS.pin).
const pinEncoder = new SchemaEncoder(EFS_SCHEMA_FIELDS.pin)

/** Distinct DAG layers present in the plan, ascending (the submit order). */
function layersOf(plan: FileWriteGraph): number[] {
  const set = new Set<number>()
  for (const a of plan.attestations) set.add(a.layer)
  return [...set].sort((x, y) => x - y)
}

/**
 * Resolve a {@link RefOrUID} (a concrete pre-existing UID or a {@link SymbolicRef})
 * to a concrete `Hex`, looking symbols up in the accumulated map.
 *
 * @throws EfsError if a symbol is unresolved — a programming/graph error (a
 *   forward/intra-layer reference the layer ordering should have prevented).
 */
function resolveRef(ref: RefOrUID, resolved: RefMap, context: string): Hex {
  if (!isSymbolicRef(ref)) return ref
  const uid = resolved.get(ref.ref)
  if (uid === undefined) {
    throw new EfsError(
      `Tier-1 submit: unresolved symbolic reference '${ref.ref}' while building ${context}. Its target was not minted in a prior layer — the write plan is malformed (a forward or intra-layer reference).`,
      { code: 'EfsError' },
    )
  }
  return uid
}

/**
 * Produce the concrete `(refUID, data)` for one planned attestation, substituting
 * any symbolic `refUID` and re-encoding the PIN `data` if its `definition` was a
 * symbol. Pure — does not touch the chain.
 */
function materialize(att: PlannedAttestation, resolved: RefMap): { refUID: Hex; data: Hex } {
  const refUID = resolveRef(att.refUID, resolved, `${att.kind} '${att.ref}' refUID`)

  // No in-data symbols → the encoded data is already final.
  if (att.dataRefs.length === 0) return { refUID, data: att.data }

  // The only in-data symbol the graph emits is a PIN's `definition` (bytes32). Re-
  // encode it with the resolved UID. We assert that here rather than generically
  // re-encoding every field, because the PIN schema is the only one with a fresh-
  // sibling in-data reference (graph.ts: PinDataRef.field is always 'definition').
  const definitionEntry = att.dataRefs.find((d) => d.field === 'definition')
  if (att.dataRefs.length !== 1 || definitionEntry === undefined) {
    throw new EfsError(
      `Tier-1 submit: ${att.kind} '${att.ref}' has unexpected in-data refs ${JSON.stringify(
        att.dataRefs.map((d) => d.field),
      )}; only a PIN 'definition' is supported.`,
      { code: 'EfsError' },
    )
  }
  const definition = resolveRef(
    definitionEntry.ref,
    resolved,
    `${att.kind} '${att.ref}' data.definition`,
  )
  return { refUID, data: pinEncoder.encodeData([definition]) }
}

/**
 * Group a layer's materialized attestations into `MultiAttestationRequest[]`
 * (one request per distinct schema, EAS's batching unit), while capturing the
 * **flat ref order** the requests will iterate in — this is the order EAS emits
 * `Attested` events, which the receipt parser zips against.
 *
 * Entries under one schema keep their relative input order; schemas appear in
 * first-seen order. Both are stable, so the flat ref array is the exact emission
 * order.
 */
function buildLayerRequests(
  atts: readonly PlannedAttestation[],
  resolved: RefMap,
): {
  requests: {
    schema: Hex
    data: {
      recipient: Address
      expirationTime: bigint
      revocable: boolean
      refUID: Hex
      data: Hex
      value: bigint
    }[]
  }[]
  flatRefs: string[]
} {
  // Preserve first-seen schema order for determinism.
  const order: Hex[] = []
  const bySchema = new Map<Hex, { refs: string[]; data: ReturnType<typeof materializedEntry>[] }>()

  for (const att of atts) {
    const { refUID, data } = materialize(att, resolved)
    let bucket = bySchema.get(att.schema)
    if (bucket === undefined) {
      bucket = { refs: [], data: [] }
      bySchema.set(att.schema, bucket)
      order.push(att.schema)
    }
    bucket.refs.push(att.ref)
    bucket.data.push(
      materializedEntry({
        revocable: att.revocable,
        refUID,
        data,
        ...(att.recipient !== undefined ? { recipient: att.recipient } : {}),
      }),
    )
  }

  const requests = order.map((schema) => {
    const bucket = bySchema.get(schema)
    if (bucket === undefined) {
      // Unreachable — `order` is populated from the same map. Guard for the type.
      throw new EfsError('Tier-1 submit: internal schema bucket missing.', { code: 'EfsError' })
    }
    return { schema, data: bucket.data }
  })
  // Flat refs follow the same schema order, then within-schema input order — the
  // EAS emission order.
  const flatRefs = order.flatMap((schema) => bySchema.get(schema)?.refs ?? [])
  return { requests, flatRefs }
}

/** Build one normalized `AttestationRequestData` entry (value/expiry fixed per the
 * EFS write invariants — `0n`/`0n`). `recipient` is `0x0` for every EFS write EXCEPT
 * an ADDR-mode LIST_ENTRY (whose member address rides in `recipient`); the plan
 * carries it explicitly there, and it defaults to {@link ZERO_ADDRESS} otherwise. */
function materializedEntry(input: {
  revocable: boolean
  refUID: Hex
  data: Hex
  recipient?: Address
}) {
  return {
    recipient: input.recipient ?? (ZERO_ADDRESS as Address),
    expirationTime: 0n,
    revocable: input.revocable,
    refUID: input.refUID,
    data: input.data,
    value: 0n,
  }
}

/**
 * Parse the EAS `Attested` events out of a mined receipt and return the minted
 * UIDs **in emission (log) order**, filtered to the EAS contract.
 *
 * @throws EfsError if the parsed UID count does not match `expected` — the receipt
 *   is not the `multiAttest` we sent (a wrong tx, a reorg, or a co-emitting
 *   contract); refusing to guess is the safe failure.
 */
function extractMintedUIDs(
  receipt: TransactionReceipt,
  easAddress: Address,
  expected: number,
): Hex[] {
  const easLower = easAddress.toLowerCase()
  const logs = parseEventLogs({
    abi: easAbi,
    eventName: 'Attested',
    // Cast: viem types the receipt's logs as its own `Log[]`; that is exactly
    // what `parseEventLogs` consumes. The explicit type keeps the mock honest.
    logs: receipt.logs as Log[],
  })
  const uids = logs
    .filter((l) => l.address.toLowerCase() === easLower)
    .map((l) => l.args.uid as Hex)

  if (uids.length !== expected) {
    throw new EfsError(
      `Tier-1 submit: expected ${expected} 'Attested' event(s) from the EAS contract in tx ${receipt.transactionHash}, ` +
        `found ${uids.length}. The receipt does not match the submitted multiAttest.`,
      { code: 'EfsError' },
    )
  }
  return uids
}

/**
 * The mechanism-neutral result of running a layered `multiAttest` plan: every
 * created `ref → real UID`, the per-layer tx hashes, and the per-layer breakdown.
 * {@link submitWriteTier1} adds the file-write-specific `dataUID`/`placementPinUID`
 * projection on top; the edge/value writes ({@link submitLayeredTier1}) consume this
 * directly (they have no placement PIN).
 */
export interface LayeredWriteResult {
  /** Every created `ref → real UID`, across all layers. */
  readonly uids: RefMap
  /** ANCHOR refs this write did NOT mint because the slot already existed — bound
   * to the existing canonical anchor instead (get-or-create, r3743049284). Kept
   * apart from {@link uids} so a receipt never claims a slot someone else minted. */
  readonly reused: RefMap
  /** Each layer's tx hash, in execution order. */
  readonly layerTxHashes: readonly Hex[]
  /** Txs that MINED and REVERTED because a planned anchor slot was claimed while
   * they were in flight, each followed by a successful retry of the same layer.
   * Each cost the signer a confirmation, so receipts count them. */
  readonly revertedAttemptTxHashes: readonly Hex[]
  /** Per-layer breakdown (hash + minted refs), in execution order. */
  readonly layers: readonly LayerResult[]
}

/** The ANCHOR schema's field layout (`string name, bytes32 forSchema`). */
const ANCHOR_FIELDS = [{ type: 'string' }, { type: 'bytes32' }] as const
/** MIRROR attestation data: (transportDefinition, uri) — graph.ts `mirrorEncoder`. */
const MIRROR_FIELDS = [{ type: 'bytes32' }, { type: 'string' }] as const

/**
 * GET-OR-CREATE for a layer's planned ANCHORs (r3743049284): any whose slot
 * already exists is moved into `reused`, so the layer binds to the existing
 * canonical anchor instead of minting a duplicate. Returns how many NEW slots it
 * found taken.
 *
 * Why this is needed: an anchor slot is `(parent, name, forSchema)` with NO
 * attester, and the EFSIndexer can only accept or reject a mint — it cannot
 * "skip" one, because EAS has already created the attestation by the time the
 * resolver runs — so minting an existing slot reverts (`DuplicateFileName`).
 * The file write mints its DATA in one layer and the DATA's key-ANCHORs in the
 * NEXT; between them the DATA UID is public, so anyone can claim
 * `(DATA, "contentType", PROPERTY)` first and the key layer reverts after the
 * caller paid for storage. A retry mints a fresh DATA and re-opens the window,
 * so the write could be blocked indefinitely.
 *
 * Binding to the claimed slot is safe, not merely tolerable: a slot holds only a
 * name, never a value. Values are PROPERTY + binding-PIN, keyed to the signing
 * attester, and readers resolve `resolveAnchor(DATA, key, PROPERTY)` without
 * regard to who minted it — this is exactly how `efs.props.set` updates an
 * existing key. The same holds for folder and file anchors, which is why every
 * ANCHOR is checked, not only the reserved keys.
 *
 * Skipped (returns 0) without an indexer address: the fallback is the old
 * behaviour, a clean revert, never a wrong binding. Every SDK write path
 * supplies one.
 *
 * The CALLER must assert the live chain immediately before this runs: an anchor
 * UID served from another chain would be bound as if canonical, and every value
 * under it would confirm and never be readable.
 */
async function claimTakenAnchorSlots(
  layer: WriteLayer,
  planned: readonly PlannedAttestation[],
  failedRefs: readonly string[],
  resolved: RefMap,
  reused: Map<string, Hex>,
  ctx: SubmitContext,
): Promise<number> {
  const anchors = planned.filter((a) => a.kind === 'ANCHOR' && !reused.has(a.ref))
  const indexer = ctx.indexerAddress
  if (
    anchors.length === 0 ||
    indexer === undefined ||
    ctx.publicClient.readContract === undefined
  ) {
    return 0
  }
  let found = 0
  try {
    for (const a of anchors) {
      const parent = isSymbolicRef(a.refUID)
        ? (resolved.get(a.refUID.ref) ?? reused.get(a.refUID.ref))
        : a.refUID
      if (parent === undefined || parent === ZERO_UID) continue
      const [name, forSchema] = decodeAbiParameters(ANCHOR_FIELDS, a.data)
      const existing = (await ctx.publicClient.readContract({
        address: indexer,
        abi: resolveAnchorAbi,
        functionName: 'resolveAnchor',
        args: [parent, name, forSchema],
      })) as Hex
      if (existing !== ZERO_UID) {
        reused.set(a.ref, existing)
        found += 1
      }
    }
  } catch (cause) {
    // Nothing of THIS layer was sent — the same no-tx boundary as the pre-send
    // chain guard below.
    if (resolved.size === 0) throw cause
    throw new WriteNotSentError(layer, failedRefs, new Map(resolved), cause)
  }
  return found
}

/**
 * A layer's attestations in EAS EMISSION order — the schema grouping
 * {@link buildLayerRequests} uses (schemas first-seen, input order within one) —
 * with the file's placement PIN ({@link REF.PLACEMENT_PIN}) moved to the very end.
 * Contiguous slices of this order are the parts a layer is split into under a gas
 * ceiling, so the placement PIN always rides in the LAST part: a layer sent in
 * parts never makes the file reachable at its path before its binding PINs
 * (contentType / contentHash / size) have landed. (The graph builder already emits
 * the placement PIN last in its layer, so for SDK-built plans the move is a no-op;
 * it guards hand-built and edge plans.)
 */
function orderLayerForSplit(atts: readonly PlannedAttestation[]): readonly PlannedAttestation[] {
  const order: Hex[] = []
  const bySchema = new Map<Hex, PlannedAttestation[]>()
  for (const att of atts) {
    let bucket = bySchema.get(att.schema)
    if (bucket === undefined) {
      bucket = []
      bySchema.set(att.schema, bucket)
      order.push(att.schema)
    }
    bucket.push(att)
  }
  const flat = order.flatMap((schema) => bySchema.get(schema) ?? [])
  const pin = flat.findIndex((a) => a.ref === REF.PLACEMENT_PIN)
  if (pin >= 0 && pin !== flat.length - 1) flat.push(...flat.splice(pin, 1))
  return flat
}

/**
 * The LEADING part of a layer's remainder whose `multiAttest` estimate fits
 * `ceiling` (ADR-0024): estimate the whole remainder (already in
 * {@link orderLayerForSplit} order — the caller fixes it once per layer); while it
 * is over, keep its first half (`ceil(n / 2)`), down to one attestation. A part is
 * never returned with an estimate over {@link MAX_POLICY_ESTIMATE}; a single
 * attestation is returned up to it even when `ceiling` is lower (it cannot be split,
 * and the v1 Explorer sends it too). The same halving the v1 Explorer uses (contracts PR #72);
 * {@link partitionLayer} calls it again on what is left until the whole layer is
 * sized, and the submitter estimates each later part again right before it is sent.
 *
 * Each candidate's requests are rebuilt by {@link buildLayerRequests}, so the
 * returned `flatRefs` are exactly the part's EAS emission order.
 *
 * @throws {GasEstimateFailed} no `estimateContractGas` on the public client, no
 *   resolvable signing account, or an estimate call failed (its error is `cause`).
 * @throws {GasCeilingExceeded} a single attestation is over `MAX_POLICY_ESTIMATE`.
 */
async function leadingPartUnderCeiling(
  remainder: readonly PlannedAttestation[],
  lookup: RefMap,
  ceiling: bigint,
  ctx: SubmitContext,
): Promise<{
  requests: ReturnType<typeof buildLayerRequests>['requests']
  flatRefs: string[]
  /** The part's own estimate — the basis of the explicit gas limit it is sent with. */
  gas: bigint
}> {
  let part = remainder
  const refsOf = (atts: readonly PlannedAttestation[]) => atts.map((a) => a.ref)
  if (ctx.publicClient.estimateContractGas === undefined) {
    throw new GasEstimateFailed(
      refsOf(part),
      'the public client has no estimateContractGas, so the batch size cannot be checked',
    )
  }
  // Estimate as the account that will SIGN: an attester's first-ever write costs
  // more (fresh per-attester storage), and resolver checks key on msg.sender.
  const account = submitterAddressOf(ctx)
  if (account === undefined) {
    throw new GasEstimateFailed(
      refsOf(part),
      'no signing account is resolvable (ctx.account, or a wallet client with a bound account)',
    )
  }
  for (;;) {
    const built = buildLayerRequests(part, lookup)
    const call = buildMultiAttest(ctx.easAddress, built.requests)
    const [only] = part
    let gas: bigint
    try {
      gas = await ctx.publicClient.estimateContractGas({
        address: call.address,
        abi: call.abi,
        functionName: call.functionName,
        args: call.args,
        value: call.value,
        account,
      })
    } catch (cause) {
      const reverted = classifyError(cause).code === 'ContractReverted'
      // A revert that NAMES a reason (a custom error, a reason string, ABI revert data)
      // is the batch's own outcome: halving cannot fix it, and the caller reports it as
      // the revert (or rebinds a raced slot). That includes a revert the classifier
      // maps to a specific code (EAS's InvalidSchema is SchemaMismatch, not
      // ContractReverted): judge it by the decoded revert in the error tree.
      if ((reverted && revertNamesAReason(cause)) || decodedRevertIn(cause)) {
        throw new GasEstimateReverted(cause)
      }
      // No node answered (an HTTP status such as 429, a timeout, a dropped connection),
      // or the account cannot pay for the gas: a smaller batch fixes neither, and
      // halving would only send more requests to a rate-limited endpoint. Stop here:
      // nothing of this layer's remainder is sent (earlier parts may have landed; the
      // caller's error carries them).
      if (!reverted && estimateUnanswered(cause)) {
        throw new GasEstimateFailed(
          built.flatRefs,
          'no RPC endpoint answered the estimate (a rate limit, a timeout or a network failure); try again',
          cause,
        )
      }
      if (cause instanceof BaseError && cause.walk((e) => e instanceof InsufficientFundsError)) {
        throw new GasEstimateFailed(
          built.flatRefs,
          'the signing account cannot pay for this gas at the current fee; fund it and try again',
          cause,
        )
      }
      // Anything else may be the node refusing to estimate a batch this big: geth's RPC
      // gas cap, a node capping estimates at 2^24 — or such a cap hit inside a resolver
      // call, which reverts the EAS call with EMPTY data. Halve and try again. Only a
      // single attestation that cannot be estimated stops the write: a bare revert is
      // then reported as the revert, anything else as GasEstimateFailed.
      if (part.length === 1 && only !== undefined) {
        if (reverted) throw new GasEstimateReverted(cause)
        throw new GasEstimateFailed(built.flatRefs, 'the estimate call failed', cause)
      }
      part = part.slice(0, Math.ceil(part.length / 2))
      continue
    }
    const single = part.length === 1 && only !== undefined
    if ((gas <= ceiling || single) && fitsPolicyHeadroom(gas)) return { ...built, gas }
    if (single) throw new GasCeilingExceeded(only.ref, gas, MAX_POLICY_ESTIMATE)
    part = part.slice(0, Math.ceil(part.length / 2))
  }
}

/** A plan's MIRROR URIs against the gas policy's URI cap — before any layer, so a
 * refusal never strands a landed DATA. Pure (decodes the planned attestation data). */
function assertMirrorUrisUnderPolicy(plan: FileWriteGraph, maxBytes: number | undefined): void {
  if (maxBytes === undefined) return
  for (const att of plan.attestations) {
    if (att.kind !== 'MIRROR') continue
    let uri: string
    try {
      ;[, uri] = decodeAbiParameters(MIRROR_FIELDS, att.data)
    } catch {
      continue // not a well-formed MIRROR: MirrorResolver refuses it at its layer anyway
    }
    assertMirrorUriUnderGasPolicy(uri, maxBytes, `mirror '${att.ref}'`)
  }
}

/**
 * One mirror URI against a gas policy's `maxMirrorUriBytes` (UTF-8 bytes; ADR-0024).
 * `fs.write` runs it on caller-supplied mirrors before any read or storage deploy; the
 * submitter runs it on every planned MIRROR before layer 1.
 *
 * @throws {EfsError} `InvalidArgument` when the URI is over the limit.
 */
export function assertMirrorUriUnderGasPolicy(
  uri: string,
  maxBytes: number | undefined,
  what = 'a mirror',
): void {
  if (maxBytes === undefined) return
  const bytes = new TextEncoder().encode(uri).length
  if (bytes > maxBytes) {
    throw new EfsError(
      `EFS write: ${what} has a ${bytes}-byte URI, over this chain's ${maxBytes}-byte limit — one MIRROR that long needs more gas than one transaction may use here, and it cannot be split. Nothing was sent. Use a shorter URI (e.g. a content-addressed \`ipfs://\` / \`ar://\` reference), or store the bytes on-chain instead of in a \`data:\` URI.`,
      { code: 'InvalidArgument' },
    )
  }
}

/** Does a classified revert NAME a reason — a decoded custom error, an `Error(string)`
 * reason, or ABI-shaped revert data? A bare revert (empty data) does not: it is also what
 * a resolver call running out of gas under a node's estimate cap looks like. */
function revertNamesAReason(cause: unknown): boolean {
  const revert =
    cause instanceof BaseError
      ? cause.walk((e) => e instanceof ContractFunctionRevertedError)
      : undefined
  if (!(revert instanceof ContractFunctionRevertedError)) return true // evidence was text/code
  if (revert.data !== undefined || revert.reason !== undefined) return true
  return isAbiRevertData(revert.raw) // a selector and whole words, as the classifier judges
}

/** `true` when the error tree holds a revert with revert BYTES (at least a 4-byte
 * selector: a custom error or an `Error(string)`), whatever code the classifier gives
 * it, from viem's error tree or a non-viem client's bare EIP-1474 code-3 error. Not `.reason` alone: viem copies a node's error text there when it has no revert
 * data (`-32603 "internal error"`), and that is not the contract naming a reason. */
function decodedRevertIn(cause: unknown): boolean {
  // EIP-1474 code 3 ("execution reverted") with revert bytes names its reason, wherever
  // it sits in the chain: the bare JSON-RPC error a client outside viem throws
  // (SubmitPublicClient is structural), or viem's inner `RpcRequestError` under an
  // undecoded `ExecutionRevertedError` (a raw `estimateGas`, as #72 found: the selector
  // is only in that inner error's `.data`).
  const seen = new Set<unknown>()
  for (let cur: unknown = cause; cur != null && !seen.has(cur); ) {
    seen.add(cur)
    const { code, data } = cur as { code?: unknown; data?: unknown }
    if (code === 3 && isAbiRevertData(data)) return true
    cur = (cur as { cause?: unknown }).cause
  }
  if (!(cause instanceof BaseError)) return false
  const revert = cause.walk((e) => e instanceof ContractFunctionRevertedError)
  if (!(revert instanceof ContractFunctionRevertedError)) return false
  if (revert.data !== undefined) return true
  return isAbiRevertData(revert.raw)
}

/** JSON-RPC "limit exceeded" (EIP-1474), Infura's rate-limit answer. */
const RATE_LIMIT_RPC_CODE = -32005

/**
 * `true` when no node answered the estimate: a rate limit (HTTP 429, a JSON-RPC 429 or
 * -32005 anywhere in the chain), or, in viem's own error tree, an HTTP status, a
 * timeout or no JSON-RPC code at all (a dropped connection). A node that ANSWERED with
 * an error (a revert, `gas required exceeds allowance`, an internal error) carries a
 * code and is not this; a code-less error from a client outside viem is not either.
 * Note that viem's `fallback` transport keeps only the LAST endpoint's error, so a
 * revert worded outside viem's `/execution reverted/` from one endpoint followed by a
 * 429 from the next reads as unanswered here; partitioning a layer before sending any
 * part of it keeps that safe.
 */
function estimateUnanswered(cause: unknown): boolean {
  // Rate limits arrive as an answer too: since viem 2.52 an HTTP error whose body is
  // JSON-RPC is returned as that RPC error (Alchemy: HTTP 429 with `code: 429`), and
  // Infura answers `-32005` (viem's LimitExceededRpcError). Read the whole chain.
  const seen = new Set<unknown>()
  let coded = false
  for (let cur: unknown = cause; cur != null && !seen.has(cur); ) {
    seen.add(cur)
    const { code, status } = cur as { code?: unknown; status?: unknown }
    if (code === 429 || code === RATE_LIMIT_RPC_CODE || status === 429) return true
    if (typeof code === 'number') coded = true
    cur = (cur as { cause?: unknown }).cause
  }
  // Only viem's own tree is read further: an HTTP status or a timeout, or a viem error
  // with no JSON-RPC code anywhere (a dropped connection). A client outside viem whose
  // error carries no numeric code (ethers puts a string code there) proves nothing
  // either way; it goes the halving way and ends as "the estimate call failed".
  if (!(cause instanceof BaseError)) return false
  if (cause.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError)) return true
  return !coded
}

/**
 * Partition a whole layer's remainder into parts under the ceiling BEFORE any of it is
 * sent ({@link leadingPartUnderCeiling}, repeated on what is left). Any refusal or
 * failed estimate throws here, so a layer is never half-sent because a LATER part
 * could not be estimated. The parts are then sent in order; each part after the first
 * is estimated AGAIN right before it is sent (the earlier parts have landed by then),
 * and that estimate is the one it is sent with.
 */
async function partitionLayer(
  remainder: readonly PlannedAttestation[],
  lookup: RefMap,
  ceiling: bigint,
  ctx: SubmitContext,
): Promise<Awaited<ReturnType<typeof leadingPartUnderCeiling>>[]> {
  const parts: Awaited<ReturnType<typeof leadingPartUnderCeiling>>[] = []
  let rest = remainder
  while (rest.length > 0) {
    const part = await leadingPartUnderCeiling(rest, lookup, ceiling, ctx)
    parts.push(part)
    const inPart = new Set(part.flatRefs)
    rest = rest.filter((a) => !inPart.has(a.ref))
  }
  return parts
}

/** Internal: a batch's gas estimate REVERTED with evidence. Carries the revert as
 * `cause`; the submitter unwraps it (never surfaced as-is). */
class GasEstimateReverted extends Error {
  constructor(override readonly cause: unknown) {
    super('gas estimate reverted')
  }
}

/**
 * Execute ANY {@link FileWriteGraph}-shaped plan as one `multiAttest` per
 * dependency layer (Tier-1, any-wallet) — the mechanism-neutral core shared by the
 * file write ({@link submitWriteTier1}) and the standalone edge/value writes
 * (`writes/edge.ts`: TAG / PROPERTY-triple / PIN). See the module doc for the
 * layer/UID-threading model. Performs NO file-specific interpretation of the result
 * (no placement-PIN/DATA extraction) — it just runs the plan and returns the raw
 * `ref → UID` map.
 *
 * @param plan A layered write plan (every attestation carries its `layer`).
 * @param ctx  Wallet + public clients, the EAS address, and optional account/chain.
 * @returns A {@link LayeredWriteResult}: all created UIDs keyed by ref + per-layer hashes.
 * @throws {WriteRevertedError} on a layer revert — the partial-write boundary.
 */
export async function submitLayeredTier1(
  plan: FileWriteGraph,
  ctx: SubmitContext,
): Promise<LayeredWriteResult> {
  // HARDLINK plans reuse a pre-existing DATA — enforce the self-authorship +
  // DATA-schema gates HERE, the common boundary EVERY exported executor
  // funnels through (submitWriteTier1 wraps this; the edge verbs call it
  // directly), so no entry point can bypass them (r3741216400). Edge plans are
  // hardlink:false, so this is a no-op for them; the Solidity SDK applies the
  // same gates on-chain (ForeignDataUID / NotDataUID).
  // The boundary gates below read EAS/indexer state through the (unguarded)
  // submit client — assert the LIVE chain BEFORE those reads (r3741637985): a
  // mutable provider could otherwise serve another chain's attestation/anchor
  // state to the gates, switch back, and pass the per-layer assertion at
  // broadcast — a plan approved with foreign proofs. Only plans that carry a
  // gate stamp pay the extra assertion.
  // Pure, so it runs before the boundary gates' reads: a MIRROR URI too long for the
  // chain's gas policy is refused before anything is read or sent.
  assertMirrorUrisUnderPolicy(plan, ctx.maxMirrorUriBytes)
  if (
    plan.hardlink ||
    plan.existingAnchorUID !== undefined ||
    plan.symlinkTargetUID !== undefined ||
    (plan.mirrorTransportUIDs?.length ?? 0) > 0 ||
    (plan.ancestorTagUIDs?.length ?? 0) > 0
  ) {
    await ctx.assertChain?.()
  }
  await assertHardlinkSelfAuthored(plan, ctx)
  await assertConcreteAnchorIsAnchor(plan, ctx)
  await assertSymlinkTargetReadable(plan, ctx)
  await assertMirrorTransportsValid(plan, ctx)
  await assertAncestorTagTargets(plan, ctx)
  await assertOverviewTagDefinition(plan, ctx)
  // Pure structural check — costs nothing, so it runs for EVERY plan.
  assertPlanRefsResolvable(plan)
  const maxBatchGas = ctx.maxBatchGas
  if (maxBatchGas !== undefined && (typeof maxBatchGas !== 'bigint' || maxBatchGas <= 0n)) {
    // A zero/negative ceiling would refuse every attestation; a non-bigint would
    // compare unpredictably. Either is a wiring bug — refuse before layer 1.
    throw new EfsError(
      `EFS write: maxBatchGas is ${String(maxBatchGas)} — the per-transaction gas ceiling must be a positive bigint (omit it for no ceiling).`,
      { code: 'InvalidArgument' },
    )
  }
  const resolved = new Map<string, Hex>()
  const reused = new Map<string, Hex>()
  const revertedAttemptTxHashes: Hex[] = []
  const layerTxHashes: Hex[] = []
  const layers: LayerResult[] = []

  for (const layer of layersOf(plan)) {
    const inLayer = plan.attestations.filter((a) => a.layer === layer)
    if (inLayer.length === 0) continue
    // Under a gas ceiling, fix the layer's split order ONCE (emission order, placement
    // PIN last) so every part is a contiguous slice of it, however the remainder
    // shrinks. Without one, the plan order is kept exactly as before.
    const planned = maxBatchGas !== undefined ? orderLayerForSplit(inLayer) : inLayer
    // Under a gas ceiling, the layer's parts, all estimated before the first is sent
    // (partitionLayer). Cleared whenever the remainder changes for any reason other
    // than a queued part landing (a slot race rebinds an anchor), so it is planned
    // again, whole, against the new remainder.
    let queue: Awaited<ReturnType<typeof partitionLayer>> | undefined

    // Each pass either lands the layer (or, under a gas ceiling, its next part), or
    // finds at least one planned ANCHOR's slot newly taken, drops it (binding to the
    // existing anchor) and tries again, or throws. The anchor set strictly shrinks
    // between retry passes, so a front-runner can cost at most one failed attempt per
    // anchor — and can never block the write, because a claimed slot stays claimed and
    // is simply reused (r3743049284). Each landed pass shrinks the remainder below, so
    // the loop ends once every attestation of the layer is minted or reused.
    for (;;) {
      // The layer's REMAINDER: not reused, and not minted by an earlier part of this
      // layer (ref ids are unique plan-wide, so `resolved` only holds this layer's
      // refs once a part of it landed). Without a gas ceiling the first pass sends
      // the whole layer, so this is the whole layer and the next pass is empty.
      const layerAtts = planned.filter((a) => !reused.has(a.ref) && !resolved.has(a.ref))
      if (layerAtts.length === 0) break // everything here landed or already existed — no tx

      // Did a slot get claimed while this attempt was in flight? Only then is a retry
      // warranted: the multiAttest is atomic, so a refused or reverted layer minted
      // nothing and resending without the claimed anchor is safe. Never re-prompt a
      // user who declined, and if the re-check itself fails, surface the ORIGINAL
      // error rather than the read failure.
      const slotRaceExplains = async (cause?: unknown): Promise<boolean> => {
        if (cause !== undefined && classifyError(cause).code === 'UserRejected') return false
        try {
          await ctx.assertChain?.()
          const refs = layerAtts.map((a) => a.ref)
          const rebound =
            (await claimTakenAnchorSlots(layer, layerAtts, refs, resolved, reused, ctx)) > 0
          // The remainder changed: the queued parts were planned for the old one.
          if (rebound) queue = undefined
          return rebound
        } catch {
          return false
        }
      }

      // Resolve symbols against prior layers' UIDs — minted OR reused — group by schema,
      // capture the flat ref order EAS will emit in. (Pure — no tx; the abort + chain
      // guards run just before the broadcast below so a bail is a no-tx failure that
      // still carries `flatRefs`.)
      const lookup: RefMap = new Map([...resolved, ...reused])
      let { requests, flatRefs } = buildLayerRequests(layerAtts, lookup)
      // Under a gas ceiling, the rest of the remainder after the part sent below:
      // every failure after the split names it, so a recovery cannot miss it.
      let notSentRefs: readonly string[] = []
      // Under a gas ceiling, the sent part's estimate: it goes to the wallet as an
      // explicit limit (estimate + 20%, at most 2^24), so a wallet cannot pad it past
      // what it will send. Undefined without a ceiling: the wallet estimates as before.
      let partGas: bigint | undefined

      // Cancellation boundary: bail BEFORE sending this layer's irreversible multiAttest (never
      // mid-flight — a tx already broadcast can't be unsent). Once an earlier layer has landed
      // (`resolved.size > 0`), a mid-write abort is a PARTIAL write — fold it into the no-tx
      // WriteNotSentError (landed map + PartialBatchFailure, the AbortError as `cause`) so the
      // caller can recover. On the first/only layer (nothing landed) let the raw AbortError
      // escape (no partial write to describe). Mirrors the pre-send chain-guard handling below.
      if (ctx.signal?.aborted) {
        if (resolved.size === 0) ctx.signal.throwIfAborted()
        throw new WriteNotSentError(layer, flatRefs, new Map(resolved), ctx.signal.reason)
      }

      // Send the layer's single multiAttest. The five failure modes are kept
      // DISTINCT so a caller can tell what (if anything) landed:
      //
      //   (a) writeContract fails WITH a refusal response — a wallet/node error code, a
      //       decoded revert, or our pre-send chain guard → NO tx was broadcast: nothing
      //       landed in THIS layer → WriteNotSentError (no txHash), carrying the
      //       landed-UID map (whole-write retry safety depends on `landed`/`storage`).
      //   (a′) writeContract fails WITHOUT a response (transport drop/timeout — no
      //       JSON-RPC/EIP-1193 code anywhere in the chain) → broadcast state UNKNOWN,
      //       no hash to reconcile by → WriteSendUnknownError (may still mine).
      //   (b) the receipt wait throws after a txHash exists → the tx may still mine
      //       later: outcome UNKNOWN, naive retry risks a duplicate →
      //       WriteRevertedError(mined:false) carrying the in-flight txHash.
      //   (c) the receipt reports status:'reverted' → the tx mined and reverted →
      //       WriteRevertedError(mined:true) carrying the txHash.
      //   (d) the receipt is SUCCESS but the Attested logs can't be extracted → the
      //       layer's attestations EXIST with unknown UIDs → WriteUidsUnknownError
      //       (resending would duplicate them; recover from the receipt logs).
      //
      // All four preserve the prior-layer landed refs.
      // Wrong-chain boundary (pre-send): re-assert the live wallet/public chain BEFORE
      // broadcasting — a multi-layer write prompts once per layer, so a switch after an earlier
      // layer mined must not broadcast this dependent layer to the new chain. When earlier layers
      // already landed (`resolved.size > 0`), a drift here is a PARTIAL write: fold it into the
      // no-tx WriteNotSentError so the caller keeps the landed-UID map + PartialBatchFailure
      // context (the WrongChain rides as `cause`). When NOTHING has landed yet (first/only layer),
      // let WrongChain escape raw — there's no partial write to describe, and a bare WrongChain is
      // the honest signal (matches the standalone single-layer write contract).
      try {
        await ctx.assertChain?.()
      } catch (cause) {
        if (resolved.size === 0) throw cause
        throw new WriteNotSentError(layer, flatRefs, new Map(resolved), cause)
      }

      // GET-OR-CREATE probe (r3743049284), deliberately right behind the chain guard
      // so its reads are chain-checked without adding a guard of its own. A slot
      // found taken is bound to rather than re-minted: rebuild this layer without it.
      if ((await claimTakenAnchorSlots(layer, layerAtts, flatRefs, resolved, reused, ctx)) > 0) {
        queue = undefined
        continue
      }

      // GAS CEILING (ADR-0024): under a chain gas policy, send only the leading part
      // of the remainder whose estimate fits. Every failure here is pre-broadcast,
      // so it is the no-tx WriteNotSentError — always, even on the first layer:
      // the chain-guard/abort raw-escape rule is for a caller's own signal, while
      // this is the write refusing itself, and a caller must see `landed` (earlier
      // parts of THIS layer may have landed). An estimate that reverts because a
      // planned anchor slot was just claimed is the slot race again: rebind and retry.
      if (maxBatchGas !== undefined) {
        // A revert an estimate surfaced is reported as the revert itself (as the
        // no-policy path's simulation revert is), unless the slot race explains it
        // (then the layer is planned again). Nothing of the remainder is sent.
        const refused = async (cause: unknown): Promise<void> => {
          const revert = cause instanceof GasEstimateReverted ? cause.cause : undefined
          if (revert !== undefined && (await slotRaceExplains(revert))) return
          throw new WriteNotSentError(layer, flatRefs, new Map(resolved), revert ?? cause)
        }
        let sizedNow = false
        if (queue === undefined) {
          try {
            queue = await partitionLayer(layerAtts, lookup, maxBatchGas, ctx)
            sizedNow = true
          } catch (cause) {
            await refused(cause)
            continue
          }
        }
        let part = queue.shift()
        if (
          part === undefined ||
          part.flatRefs.some((ref) => !layerAtts.some((a) => a.ref === ref))
        ) {
          // Internal invariant: the queue covers exactly the remainder. Never send a part
          // planned for a different remainder; plan the layer again instead.
          queue = undefined
          continue
        }
        if (!sizedNow) {
          // Sized before the earlier parts landed: estimate it again right before it is
          // sent, as a simulation against the state they produced (a wallet given an
          // explicit gas limit may not simulate) and for a current gas limit. If it no
          // longer fits, plan the rest of the layer again.
          const inPart = new Set(part.flatRefs)
          let again: Awaited<ReturnType<typeof leadingPartUnderCeiling>>
          try {
            again = await leadingPartUnderCeiling(
              layerAtts.filter((a) => inPart.has(a.ref)),
              lookup,
              maxBatchGas,
              ctx,
            )
          } catch (cause) {
            queue = undefined
            await refused(cause)
            continue
          }
          if (again.flatRefs.length !== part.flatRefs.length) {
            queue = undefined
            continue
          }
          part = again
        }
        requests = part.requests
        flatRefs = part.flatRefs
        partGas = part.gas
        const inPart = new Set(flatRefs)
        notSentRefs = layerAtts.map((a) => a.ref).filter((ref) => !inPart.has(ref))
        // The estimates took round trips: re-run the cancellation and chain guards so
        // they still sit IMMEDIATELY before this part's broadcast (same handling as
        // above — this part is unsent either way).
        if (ctx.signal?.aborted) {
          if (resolved.size === 0) ctx.signal.throwIfAborted()
          throw new WriteNotSentError(
            layer,
            flatRefs,
            new Map(resolved),
            ctx.signal.reason,
            notSentRefs,
          )
        }
        try {
          await ctx.assertChain?.()
        } catch (cause) {
          if (resolved.size === 0) throw cause
          throw new WriteNotSentError(layer, flatRefs, new Map(resolved), cause, notSentRefs)
        }
      }
      const call = buildMultiAttest(ctx.easAddress, requests)

      let txHash: Hex
      try {
        txHash = await ctx.walletClient.writeContract({
          address: call.address,
          abi: call.abi,
          functionName: call.functionName,
          args: call.args,
          value: call.value,
          ...(partGas !== undefined ? { gas: policyGasLimit(partGas) } : {}),
          ...(ctx.account !== undefined ? { account: ctx.account } : {}),
          ...(ctx.chain !== undefined ? { chain: ctx.chain } : {}),
        })
      } catch (cause) {
        // Split (a) from (a′) by whether the failure carries a RESPONSE
        // (r3740924421): a classified refusal proves the node/wallet ANSWERED —
        // nothing broadcast. A code-less transport failure proves nothing: the
        // request may have reached the node and the tx may still mine, so the
        // not-sent contract ("no tx exists, this layer is clean") must not be
        // asserted.
        if (isDefiniteSendRefusal(cause)) {
          // Typically a simulation revert: a planned slot was claimed after the check.
          if (await slotRaceExplains(cause)) continue
          throw new WriteNotSentError(layer, flatRefs, new Map(resolved), cause, notSentRefs)
        }
        throw new WriteSendUnknownError(layer, flatRefs, new Map(resolved), cause, notSentRefs)
      }

      let receipt: TransactionReceipt
      try {
        // The public client can drift to another chain AFTER the tx is broadcast and BEFORE
        // this wait; waiting on the wrong chain would surface a tx that is mining on the
        // deployment chain as not-found (a FALSE mined:false / partial failure). Re-assert
        // INSIDE the try so a drift is reported as the honest (b) outcome — "may still mine,
        // here's the in-flight txHash" — not a misleading revert, and recovery keeps the hash.
        await ctx.assertChain?.()
        receipt = await ctx.publicClient.waitForTransactionReceipt({ hash: txHash })
      } catch (cause) {
        // (b) Tx sent, receipt unknown — may still mine; carry the txHash, mined:false.
        throw new WriteRevertedError(
          layer,
          flatRefs,
          new Map(resolved),
          txHash,
          false,
          cause,
          notSentRefs,
        )
      }

      // (c) A mined-but-reverted tx yields a receipt with `status: 'reverted'`.
      if (receipt.status === 'reverted') {
        // A same-block front-run: the slot was free when checked, claimed before this
        // tx was included. Record the spent attempt and retry without that anchor.
        if (await slotRaceExplains()) {
          revertedAttemptTxHashes.push(txHash)
          continue
        }
        throw new WriteRevertedError(
          layer,
          flatRefs,
          new Map(resolved),
          txHash,
          true,
          new EfsError(`multiAttest reverted on-chain (tx ${txHash}).`, {
            code: 'ContractReverted',
          }),
          notSentRefs,
        )
      }

      // EAS emits one Attested per attestation, in submission order — zip against
      // the captured flat ref order.
      let uids: readonly Hex[]
      try {
        uids = extractMintedUIDs(receipt, ctx.easAddress, flatRefs.length)
      } catch (cause) {
        // The layer MINED (status success) — only the Attested-log extraction
        // failed (an RPC returning incomplete logs, or event drift). This is
        // mode (d): NOT a revert (WriteRevertedError's contract says failedRefs
        // did not mint — here every ref DID), and NOT unsent. The distinct class
        // makes the duplicate-on-resend hazard structural: recovery re-reads the
        // tx's logs instead of replaying the layer.
        throw new WriteUidsUnknownError(
          layer,
          flatRefs,
          new Map(resolved),
          txHash,
          cause,
          notSentRefs,
        )
      }
      const minted: { ref: string; uid: Hex }[] = flatRefs.map((ref, i) => {
        // `extractMintedUIDs` asserts `uids.length === flatRefs.length`, so the
        // index is always in range — the `?? ZERO_UID` only satisfies the
        // noUncheckedIndexedAccess type gate and is never taken.
        const u = uids[i] ?? ZERO_UID
        resolved.set(ref, u)
        return { ref, uid: u }
      })

      layerTxHashes.push(txHash)
      const result: LayerResult = { layer, txHash, minted }
      layers.push(result)
      // The progress hook is best-effort UI/reporting. A throw here — AFTER this layer mined —
      // must NOT propagate and abort the remaining (irreversible, dependent) layers: that would
      // manufacture a partial write from reporting code, with none of the structured
      // partial-write error a real tx failure carries. Cancellation has its own AbortSignal
      // (checked before each send); a callback bug is swallowed so it can't corrupt the write.
      try {
        ctx.onLayer?.(result)
      } catch {
        // best-effort progress only — a reporting-callback exception never interrupts the write
      }
      // Loop: the remainder is recomputed — empty (the whole layer landed) ends it;
      // under a gas ceiling the next part is partitioned against the fresh state.
    }
  }

  return { uids: resolved, reused, layerTxHashes, revertedAttemptTxHashes, layers }
}

/**
 * Execute a {@link FileWriteGraph} **file-write** plan as one `multiAttest` per
 * dependency layer (Tier-1, any-wallet) and project the file-specific result
 * (DATA + placement-PIN UIDs). Thin wrapper over {@link submitLayeredTier1}.
 *
 * @param plan The ordered file-write plan from `buildFileWriteGraph`.
 * @param ctx  Wallet + public clients, the EAS address, and optional account/chain.
 * @returns A {@link Tier1WriteResult}: all created UIDs keyed by ref, the per-layer
 *   tx hashes, and the file's DATA + placement-PIN UIDs.
 * @throws {WriteRevertedError} on a layer revert — the partial-write boundary,
 *   carrying which layer failed and what landed before it.
 */
export async function submitWriteTier1(
  plan: FileWriteGraph,
  ctx: SubmitContext,
): Promise<Tier1WriteResult> {
  // The hardlink authorship/schema gates run inside submitLayeredTier1 — the
  // common boundary every exported executor funnels through (r3741216400).
  const {
    uids: resolved,
    reused,
    layerTxHashes,
    revertedAttemptTxHashes,
    layers,
  } = await submitLayeredTier1(plan, ctx)

  const placementPinUID = resolved.get(REF.PLACEMENT_PIN)
  if (placementPinUID === undefined) {
    // Every file-write plan (fresh or hardlink) ends in a placement PIN; its
    // absence means an empty/malformed plan reached the submitter.
    throw new EfsError(
      'Tier-1 submit: plan produced no placement PIN — nothing was placed. The write plan is empty or malformed.',
      { code: 'EfsError' },
    )
  }

  // DATA is re-minted only for a fresh write; a hardlink reuses a pre-existing
  // DATA UID (carried in the plan's PIN refUID), so it is absent from `resolved`.
  const dataUID = resolved.get(REF.DATA)

  return {
    uids: resolved,
    reused,
    layerTxHashes,
    revertedAttemptTxHashes,
    layers,
    dataUID,
    placementPinUID,
  }
}
