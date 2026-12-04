/**
 * `efs.eas.*` raw EAS verbs — the imperative escape hatch over the connected
 * wallet/public client (P1-4). The existing `eas` namespace already exposes the
 * *pure* tools (encoder / computeUID / verifyUID / attestationsFor builders); this
 * adds the four verbs that actually touch the chain:
 *
 *   - `attest` / `multiAttest` / `revoke` — writes, gated on a wallet (mirrors the
 *     SDK's `WalletRequired` type-gate; the runtime guard is the backstop).
 *   - `getAttestation` — a read, available always.
 *
 * Every call routes through {@link classifyError} (ADR-0007) so an EAS revert or
 * an RPC failure surfaces as a typed `EfsError`, never a raw viem/RPC string —
 * identical to the rest of the SDK's chain surface. The request builders
 * (`buildAttest`/`buildMultiAttest`) compute the payable `value` and shape the
 * args; these verbs add execution (wallet + account/chain) on top of them.
 */

import { type Account, type Address, type Chain, type Hex, encodeFunctionData } from 'viem'
import { EasSendUnknown, EfsError, classifyError, isDefiniteSendRefusal } from '../errors.js'
import type { Attestation } from '../types.js'
import { easAbi } from './abi.js'
import {
  type AttestationRequest,
  type MultiAttestationRequest,
  buildAttest,
  buildMultiAttest,
} from './attest.js'

/** `RevocationRequest` (IEAS.sol): the schema the target was attested under, plus
 * the target UID and an optional resolver `value` (`0n` for EFS schemas). */
export interface RevocationRequest {
  /** The schema UID the attestation being revoked was created under. */
  schema: Hex
  /** The UID of the attestation to revoke. */
  uid: Hex
  /** Explicit ETH forwarded to a payable resolver's `onRevoke`. Defaults to `0n`. */
  value?: bigint
}

/**
 * The narrow viem wallet surface the write verbs need: `writeContract` over the
 * vendored `easAbi`. Structurally satisfied by a viem `WalletClient`; kept narrow
 * so the verbs are trivially mockable and don't couple to the full client type.
 */
export interface EasWalletClient {
  writeContract(args: {
    address: Address
    abi: typeof easAbi
    functionName: 'attest' | 'multiAttest' | 'revoke'
    args: readonly unknown[]
    value?: bigint
    account?: Account | Address | undefined
    chain?: Chain | undefined
  }): Promise<Hex>
}

/** The narrow viem public surface the read verb needs: a typed `readContract`. */
export interface EasPublicClient {
  readContract(args: {
    address: Address
    abi: typeof easAbi
    functionName: 'getAttestation'
    args: readonly [Hex]
  }): Promise<unknown>
}

/** Everything the verbs operate over: the EAS address + the clients + account/chain. */
export interface EasVerbContext {
  /** The EAS contract address from the resolved deployment. */
  easAddress: Address
  /** Read client (always present). */
  publicClient: EasPublicClient
  /** Write client — `undefined` on a read-only client (gates the write verbs). */
  walletClient: EasWalletClient | undefined
  /** Throws {@link WalletRequired} when no wallet is set (the runtime backstop). */
  requireWallet(): void
  /** Optional pre-flight assertion run BEFORE every write tx (attest/multiAttest/revoke).
   * The client wires this to the wallet-vs-deployment chain guard, so a wrong-chain wallet
   * cannot send EAS txs to the deployment addresses on another chain — and it covers the
   * standalone-verb `remove`/revoke paths, which route through {@link EasVerbs.revoke}.
   * Omitted ⇒ no check (e.g. a pre-validated mock). */
  assertChain?: () => Promise<void>
  /** The signing account, forwarded to `writeContract` when set. */
  account?: Account | Address
  /** The chain, forwarded to `writeContract` when set. */
  chain?: Chain
}

/** The `efs.eas.*` verb surface added to the namespace (the four raw EAS verbs). */
export interface EasVerbs {
  /** Submit one `attest` over the wallet; returns the tx hash. Requires a wallet. */
  attest(request: AttestationRequest): Promise<Hex>
  /** Submit one `multiAttest` (grouped by schema); returns the tx hash. Requires a wallet. */
  multiAttest(requests: readonly MultiAttestationRequest[]): Promise<Hex>
  /** Revoke an attestation (only the original attester may); tx hash. Requires a wallet. */
  revoke(request: RevocationRequest): Promise<Hex>
  /** Read one `getAttestation(uid)`; `undefined` when the UID is absent (zero record). */
  getAttestation(uid: Hex): Promise<Attestation | undefined>
}

const ZERO_UID = '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex

/** Shared write-tx options (account/chain) forwarded to `writeContract` when set. */
function txExtras(ctx: EasVerbContext): { account?: Account | Address; chain?: Chain } {
  return {
    ...(ctx.account !== undefined ? { account: ctx.account } : {}),
    ...(ctx.chain !== undefined ? { chain: ctx.chain } : {}),
  }
}

/** Build the raw `Attestation` view from viem's decoded `getAttestation` tuple. */
function toAttestation(raw: {
  uid: Hex
  schema: Hex
  time: bigint
  expirationTime: bigint
  revocationTime: bigint
  refUID: Hex
  recipient: Address
  attester: Address
  revocable: boolean
  data: Hex
}): Attestation {
  return {
    uid: raw.uid,
    schema: raw.schema,
    time: raw.time,
    expirationTime: raw.expirationTime,
    revocationTime: raw.revocationTime,
    refUID: raw.refUID,
    recipient: raw.recipient,
    attester: raw.attester,
    revocable: raw.revocable,
    data: raw.data,
  }
}

/** The call a write verb hands to `writeContract` (before account/chain extras). */
type EasWriteCall = {
  address: Address
  abi: typeof easAbi
  functionName: 'attest' | 'multiAttest' | 'revoke'
  args: readonly unknown[]
  value: bigint
}

/**
 * Build the call and ABI-encode it exactly as `writeContract` will, BEFORE any
 * request. A failure here (a malformed request: a TypeError in the builder, a
 * viem `AbiEncoding*`/`InvalidAddress`/`IntegerOutOfRange` error) provably sent
 * nothing, so it is a definite refusal (`InvalidArgument`) — never
 * {@link EasSendUnknown}'s "may still mine". viem encodes outside its own send
 * `try`, so without this the raw encode error reached the send-outcome split
 * as an unclassified error and read as an unknown send.
 */
function prepareCall(op: EasVerbOp, build: () => EasWriteCall): EasWriteCall {
  try {
    const call = build()
    encodeFunctionData({
      abi: call.abi,
      functionName: call.functionName,
      args: call.args,
    } as Parameters<typeof encodeFunctionData>[0])
    return call
  } catch (cause) {
    const detail =
      (cause as { shortMessage?: unknown }).shortMessage ?? (cause as { message?: unknown }).message
    throw new EfsError(
      `EFS eas.${op}: the request could not be encoded, so nothing was sent${typeof detail === 'string' && detail.length > 0 ? `: ${detail}` : '.'}`,
      { code: 'InvalidArgument', cause },
    )
  }
}

type EasVerbOp = 'attest' | 'multiAttest' | 'revoke'

/** Run one write verb: wallet + chain guards, pre-send encode, then the send. */
async function sendVerb(
  ctx: EasVerbContext,
  op: EasVerbOp,
  build: () => EasWriteCall,
): Promise<Hex> {
  ctx.requireWallet()
  await ctx.assertChain?.() // fail closed on a wrong-chain wallet before any tx
  const wallet = ctx.walletClient as EasWalletClient
  const call = prepareCall(op, build)
  try {
    return await wallet.writeContract({
      address: call.address,
      abi: call.abi,
      functionName: call.functionName,
      args: call.args,
      value: call.value,
      ...txExtras(ctx),
    })
  } catch (err) {
    // Refusal-vs-transport split (r3741189816; the same rule as the layered
    // submitter and the storage deploys): a code-less transport failure
    // cannot prove the tx was never broadcast — it may still mine, and a
    // blind retry duplicates the attestation (or reverts AlreadyRevoked).
    if (isDefiniteSendRefusal(err)) throw classifyError(err)
    throw new EasSendUnknown(op, err)
  }
}

/** Construct the `efs.eas.*` verb implementations bound to a context. */
export function makeEasVerbs(ctx: EasVerbContext): EasVerbs {
  return {
    attest: (request) => sendVerb(ctx, 'attest', () => buildAttest(ctx.easAddress, request)),
    multiAttest: (requests) =>
      sendVerb(ctx, 'multiAttest', () => buildMultiAttest(ctx.easAddress, requests)),
    revoke: (request) =>
      sendVerb(ctx, 'revoke', () => ({
        address: ctx.easAddress,
        abi: easAbi,
        functionName: 'revoke',
        args: [
          { schema: request.schema, data: { uid: request.uid, value: request.value ?? 0n } },
        ] as const,
        value: request.value ?? 0n,
      })),
    getAttestation: async (uid) => {
      if (uid === ZERO_UID) return undefined
      try {
        const raw = (await ctx.publicClient.readContract({
          address: ctx.easAddress,
          abi: easAbi,
          functionName: 'getAttestation',
          args: [uid],
        })) as Parameters<typeof toAttestation>[0]
        if (raw.uid === ZERO_UID) return undefined
        return toAttestation(raw)
      } catch (err) {
        throw classifyError(err)
      }
    },
  }
}
