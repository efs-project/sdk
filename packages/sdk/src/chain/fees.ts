/**
 * Per-chain fee policy (ADR-0023).
 *
 * Most chains run an EIP-1559 fee market. There the SDK sets no fees of its own:
 * viem's defaults (or the wallet) pick them, as before.
 *
 * Some chains charge a FIXED base fee that never moves. Humanode (mainnet 5234,
 * Testnet 5 14853; Substrate Frontier) charges 715,000 gwei per gas in every
 * block, and its nodes suggest a priority fee of 0. On those chains the
 * market defaults only cost money: viem prices a local account at 1.2 × base
 * fee plus the node's tip, an injected wallet (viem leaves a JSON-RPC
 * account's fees to it) commonly asks for 2×, and the balance check runs
 * against `maxFeePerGas × gas`, so an account needs up to twice the HMND a
 * write really costs. Worse, Frontier's
 * `eth_feeHistory` predicts the NEXT base fee with the EIP-1559 formula
 * (0.875 × after an empty block), so a wallet that prices from that
 * prediction offers too little and the transaction never mines.
 *
 * The `fixed` policy pays exactly the latest block's `baseFeePerGas` with no
 * tip: `maxFeePerGas = baseFee`, `maxPriorityFeePerGas = 0` (or `gasPrice =
 * baseFee` for a caller's `legacy`/`eip2930` send). Applied to every SDK send
 * (`writeContract`, `sendTransaction`, `deployContract`) unless the caller
 * already set its own fee fields.
 *
 * `fixed` is only correct where the base fee does not move block to block. On a
 * fee-market chain (Sepolia, mainnet) a transaction priced at exactly the base
 * fee with no tip is stranded by the next base-fee rise.
 */

import type { Chain, Transport, WalletClient } from 'viem'
import { FeeQuoteFailed } from '../errors.js'
import type { EfsDeployment } from './deployments.js'

/** How the SDK prices a transaction on a chain. `market`: leave fees to viem or
 * the wallet (EIP-1559 chains). `fixed`: pay exactly the base fee, no tip. */
export type EfsFeeModel = 'market' | 'fixed'

/** Humanode mainnet (viem `humanode`). */
export const HUMANODE_CHAIN_ID = 5234
/** Humanode Testnet 5 (viem `humanodeTestnet5`). */
export const HUMANODE_TESTNET5_CHAIN_ID = 14853

/** Chains known to charge a fixed base fee. A deployment record for one of
 * these gets the `fixed` policy even when it does not say so (a caller's
 * `deployments` override is the usual way a Humanode record arrives). Frozen:
 * the list is read, never extended at runtime (set `fees` on a record instead). */
export const FIXED_FEE_CHAIN_IDS: readonly number[] = Object.freeze([
  HUMANODE_CHAIN_ID,
  HUMANODE_TESTNET5_CHAIN_ID,
])

/** `true` for a chain known to charge a fixed base fee ({@link FIXED_FEE_CHAIN_IDS}). */
export function isFixedFeeChain(chainId: number): boolean {
  return FIXED_FEE_CHAIN_IDS.includes(chainId)
}

/** The fee policy for a deployment: its own `fees` field, else `fixed` for a
 * known fixed-fee chain, else `market`. */
export function feeModelOf(deployment: Pick<EfsDeployment, 'chainId' | 'fees'>): EfsFeeModel {
  if (deployment.fees !== undefined) return deployment.fees
  return isFixedFeeChain(deployment.chainId) ? 'fixed' : 'market'
}

/** The block read {@link fixedFeeFields} needs (a viem `PublicClient` satisfies it). */
export type FeeBlockReader = {
  getBlock(args: { blockTag: 'latest' }): Promise<{ baseFeePerGas?: bigint | null }>
}

/** The fee fields for one send under the `fixed` policy, read from the latest
 * block. `undefined` when the chain reports no base fee (a pre-London chain):
 * then the SDK leaves pricing to viem rather than guess. */
export async function fixedFeeFields(
  client: FeeBlockReader,
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | undefined> {
  const block = await client.getBlock({ blockTag: 'latest' })
  const baseFee = block.baseFeePerGas
  if (baseFee === undefined || baseFee === null) return undefined
  return { maxFeePerGas: baseFee, maxPriorityFeePerGas: 0n }
}

/** True when the caller already priced the send (any fee field present). */
function hasOwnFees(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false
  const a = args as Record<string, unknown>
  return (
    a.gasPrice !== undefined || a.maxFeePerGas !== undefined || a.maxPriorityFeePerGas !== undefined
  )
}

/** True for a send whose caller asked for a transaction type that carries a
 * single `gasPrice` instead of the EIP-1559 fee pair. */
function isGasPriceType(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false
  const type = (args as { type?: unknown }).type
  return type === 'legacy' || type === 'eip2930'
}

const PRICED_SENDS = new Set<PropertyKey>(['writeContract', 'sendTransaction', 'deployContract'])

/**
 * Wrap a wallet client so every SDK send follows the deployment's fee policy.
 * Under `market` (the default for every chain but the fixed-fee ones) the
 * wrapper passes each call through untouched. Under `fixed` it adds
 * {@link fixedFeeFields} to any send the caller did not price itself (as
 * `gasPrice` when the caller asked for a `legacy` or `eip2930` transaction).
 *
 * The policy is resolved per call. That is cheap, but it does NOT track a chain
 * switch: `deployment` is the client's fixed resolution (construction chain +
 * `deployments` override), and the send's own chain guard reports a drift. A
 * deployment that cannot be resolved leaves the call untouched for the same
 * guard to report.
 *
 * A failed base-fee read throws {@link FeeQuoteFailed} (a definite refusal:
 * the wallet was never called) with the read's error as its `cause`.
 *
 * Only the three send methods are wrapped. `wallet.extend(...)` returns a NEW,
 * unwrapped client; the SDK never calls it, and a caller that extends the
 * wrapped wallet gets no fee policy on the result.
 */
export function withFeePolicy<W extends WalletClient<Transport, Chain | undefined>>(
  wallet: W,
  blocks: FeeBlockReader,
  deployment: () => Pick<EfsDeployment, 'chainId' | 'fees'>,
): W {
  return new Proxy(wallet, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (!PRICED_SENDS.has(prop) || typeof value !== 'function') return value
      const send = (value as (args: unknown) => Promise<unknown>).bind(target)
      return async (args: unknown) => {
        let model: EfsFeeModel = 'market'
        try {
          model = feeModelOf(deployment())
        } catch {
          // No deployment for this chain: nothing to price against. The send's
          // own chain/deployment guard raises the real error.
        }
        if (model !== 'fixed' || hasOwnFees(args)) return send(args)
        let fees: Awaited<ReturnType<typeof fixedFeeFields>>
        try {
          fees = await fixedFeeFields(blocks)
        } catch (cause) {
          // Nothing has been sent: report a definite refusal, not an
          // unknown send (errors.ts DEFINITE_SEND_REFUSALS).
          throw new FeeQuoteFailed(cause)
        }
        if (fees === undefined) return send(args)
        const priced = isGasPriceType(args) ? { gasPrice: fees.maxFeePerGas } : fees
        return send({ ...(args as object), ...priced })
      }
    },
  }) as W
}
