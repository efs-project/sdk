/**
 * `ViemReadSource` — the LIVE {@link ReadSource} adapter wrapping a viem `PublicClient`
 * (ADR-0014). This is today's behavior made explicit: it is the only implemented source, and
 * the construction path's existing `publicClient as ReadContext['publicClient']` cast becomes
 * a typed constructor.
 *
 * `state: 'head'` — a live node follows its backend's chain head, so existence and
 * revocation answers are current as the endpoint sees them (the trust descriptor derives
 * `freshness: 'current'`; the RPC endpoint is the stated residual trust — never a claim of
 * canonical-chain authority). `chainId` is supplied explicitly (chain-as-data) when the
 * client is chainless; otherwise it falls back to the bound `client.chain.id`.
 */

import type { Address, Hex, PublicClient } from 'viem'
import { liveChainId } from '../../chain/guard.js'
import { EfsError } from '../../errors.js'
import type { ReadSource } from '../source.js'

/**
 * Wrap a viem `PublicClient` as a live {@link ReadSource}. `opts.chainId` supplies the
 * deployment chain as data for a chainless client (`createPublicClient({ transport })`);
 * when omitted it falls back to the bound `client.chain?.id`, throwing if neither is present
 * (a write-capable client genuinely needs a synchronous chain anchor — ADR-0014).
 */
export function viemReadSource(client: PublicClient, opts?: { chainId?: number }): ReadSource {
  const chainId = opts?.chainId ?? client.chain?.id
  if (chainId === undefined) {
    throw new EfsError(
      'viemReadSource: the supplied `publicClient` has no bound `chain` and no `chainId` was provided — cannot resolve the EFS deployment. Pass `{ chainId }`, or construct the client with a chain.',
      { code: 'InvalidArgument' },
    )
  }
  return {
    chainId,
    readContract: (a) => client.readContract(a as Parameters<PublicClient['readContract']>[0]),
    getCode: (a: { address: Address }) => client.getCode(a) as Promise<Hex | undefined>,
    getEnsAddress: (a: { name: string }) => client.getEnsAddress(a),
    // A fresh eth_chainId per call, never merged with one in flight (chain/guard.ts).
    getChainId: () => liveChainId(client),
    capabilities: {
      kind: 'live',
      state: 'head',
      supportsGetCode: true,
      supportsEns: true,
      readContract: 'arbitrary',
      supportsRangeQueries: true,
    },
  }
}
