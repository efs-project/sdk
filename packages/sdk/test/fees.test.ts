/**
 * Per-chain fee policy (ADR-0023): exact base fee, no tip, on fixed-fee chains
 * (Humanode mainnet 5234 / Testnet 5 14853); untouched elsewhere.
 *
 * Unit tests drive `withFeePolicy` with stub clients; the client-level tests
 * drive `createEfsClient` over the mock EIP-1193 provider and read the fee
 * fields off the `eth_sendTransaction` request a real send produces.
 */

import { describe, expect, it } from 'vitest'
import { withFeePolicy } from '../src/chain/fees.js'
import type { Address, Chain, EfsContracts, Hex, WalletClient } from '../src/index.js'
import {
  DeploymentNotFound,
  type DeploymentsMap,
  type EfsSchemaUIDs,
  FIXED_FEE_CHAIN_IDS,
  HUMANODE_CHAIN_ID,
  HUMANODE_TESTNET5_CHAIN_ID,
  createEfsClient,
  feeModelOf,
  fixedFeeFields,
  resolveDeployment,
} from '../src/index.js'
import { createMockProvider } from './helpers/mock-eip1193.js'

// Humanode's fixed base fee, read live from both networks 2026-12-04: 715,000 gwei.
const HUMANODE_BASE_FEE = 715_000_000_000_000n

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const pad32 = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex

const contracts: EfsContracts = {
  eas: addr(1),
  schemaRegistry: addr(2),
  indexer: addr(3),
  router: addr(4),
  fileView: addr(5),
  edgeResolver: addr(6),
  mirrorResolver: addr(7),
  listResolver: addr(8),
  listEntryResolver: addr(9),
  listReader: addr(10),
  aliasResolver: addr(11),
  systemAccount: addr(12),
}
const schemas: EfsSchemaUIDs = {
  anchor: pad32(1),
  property: pad32(2),
  data: pad32(3),
  pin: pad32(4),
  tag: pad32(5),
  mirror: pad32(6),
  list: pad32(7),
  listEntry: pad32(8),
  redirect: pad32(9),
}

const chainOf = (id: number) =>
  ({
    id,
    name: `Mock ${id}`,
    nativeCurrency: { name: 'Native', symbol: 'NAT', decimals: 18 },
    rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
  }) as const satisfies Chain

type Sent = { method: string; args: Record<string, unknown> }

/** A stub wallet recording each priced send's arguments. */
function stubWallet(): { wallet: WalletClient; sent: Sent[] } {
  const sent: Sent[] = []
  const record = (method: string) => async (args: Record<string, unknown>) => {
    sent.push({ method, args })
    return pad32(0xbeef)
  }
  const wallet = {
    account: { address: addr(7), type: 'json-rpc' },
    writeContract: record('writeContract'),
    sendTransaction: record('sendTransaction'),
    deployContract: record('deployContract'),
    getChainId: async () => HUMANODE_TESTNET5_CHAIN_ID,
  } as unknown as WalletClient
  return { wallet, sent }
}

const blocksWith = (baseFeePerGas: bigint | null | undefined) => {
  let reads = 0
  return {
    reader: {
      async getBlock() {
        reads++
        return { baseFeePerGas }
      },
    },
    reads: () => reads,
  }
}

describe('feeModelOf', () => {
  it('is fixed on both Humanode chains and market elsewhere', () => {
    expect(feeModelOf({ chainId: HUMANODE_CHAIN_ID })).toBe('fixed')
    expect(feeModelOf({ chainId: HUMANODE_TESTNET5_CHAIN_ID })).toBe('fixed')
    expect(feeModelOf({ chainId: 11155111 })).toBe('market')
    expect(feeModelOf({ chainId: 31337 })).toBe('market')
    expect([...FIXED_FEE_CHAIN_IDS].sort((a, b) => a - b)).toEqual([5234, 14853])
  })

  it("lets a record's own `fees` field win either way", () => {
    expect(feeModelOf({ chainId: 31337, fees: 'fixed' })).toBe('fixed')
    expect(feeModelOf({ chainId: HUMANODE_TESTNET5_CHAIN_ID, fees: 'market' })).toBe('market')
  })
})

describe('fixedFeeFields', () => {
  it('pays exactly the latest base fee with no tip', async () => {
    const { reader } = blocksWith(HUMANODE_BASE_FEE)
    expect(await fixedFeeFields(reader)).toEqual({
      maxFeePerGas: HUMANODE_BASE_FEE,
      maxPriorityFeePerGas: 0n,
    })
  })

  it('declines to guess on a chain with no base fee', async () => {
    expect(await fixedFeeFields(blocksWith(undefined).reader)).toBeUndefined()
    expect(await fixedFeeFields(blocksWith(null).reader)).toBeUndefined()
  })
})

describe('withFeePolicy', () => {
  const call = { address: addr(1), functionName: 'multiAttest', args: [] }

  it('adds the fixed fees to every priced send on a fixed-fee chain', async () => {
    const { wallet, sent } = stubWallet()
    const { reader } = blocksWith(HUMANODE_BASE_FEE)
    const w = withFeePolicy(wallet, reader, () => ({ chainId: HUMANODE_TESTNET5_CHAIN_ID }))
    await w.writeContract(call as never)
    await w.sendTransaction({ data: '0x00' } as never)
    await w.deployContract({ abi: [], bytecode: '0x00' } as never)
    expect(sent.map((s) => s.method)).toEqual([
      'writeContract',
      'sendTransaction',
      'deployContract',
    ])
    for (const s of sent) {
      expect(s.args.maxFeePerGas).toBe(HUMANODE_BASE_FEE)
      expect(s.args.maxPriorityFeePerGas).toBe(0n)
    }
    // The caller's own arguments survive untouched alongside the fees.
    expect(sent[0]?.args.functionName).toBe('multiAttest')
    expect(sent[1]?.args.data).toBe('0x00')
  })

  it('reads the base fee per send, never caching a stale one', async () => {
    const { wallet } = stubWallet()
    const blocks = blocksWith(HUMANODE_BASE_FEE)
    const w = withFeePolicy(wallet, blocks.reader, () => ({ chainId: HUMANODE_CHAIN_ID }))
    await w.writeContract(call as never)
    await w.writeContract(call as never)
    expect(blocks.reads()).toBe(2)
  })

  it('passes every call through untouched on a market chain (no block read)', async () => {
    const { wallet, sent } = stubWallet()
    const blocks = blocksWith(1n)
    const w = withFeePolicy(wallet, blocks.reader, () => ({ chainId: 11155111 }))
    await w.writeContract(call as never)
    expect(sent[0]?.args).toEqual(call)
    expect(blocks.reads()).toBe(0)
  })

  it("respects a caller's own fee fields", async () => {
    for (const own of [{ gasPrice: 5n }, { maxFeePerGas: 9n }, { maxPriorityFeePerGas: 1n }]) {
      const { wallet, sent } = stubWallet()
      const blocks = blocksWith(HUMANODE_BASE_FEE)
      const w = withFeePolicy(wallet, blocks.reader, () => ({ chainId: HUMANODE_CHAIN_ID }))
      await w.writeContract({ ...call, ...own } as never)
      expect(sent[0]?.args).toEqual({ ...call, ...own })
      expect(blocks.reads()).toBe(0)
    }
  })

  it('leaves the send untouched when no deployment resolves', async () => {
    const { wallet, sent } = stubWallet()
    const blocks = blocksWith(HUMANODE_BASE_FEE)
    const w = withFeePolicy(wallet, blocks.reader, () => {
      throw new DeploymentNotFound(999)
    })
    await w.writeContract(call as never)
    expect(sent[0]?.args).toEqual(call)
  })

  it('leaves pricing to viem when the chain reports no base fee', async () => {
    const { wallet, sent } = stubWallet()
    const w = withFeePolicy(wallet, blocksWith(undefined).reader, () => ({ chainId: 5234 }))
    await w.writeContract(call as never)
    expect(sent[0]?.args).toEqual(call)
  })

  it('passes non-send members through (account, reads)', async () => {
    const { wallet } = stubWallet()
    const w = withFeePolicy(wallet, blocksWith(1n).reader, () => ({ chainId: 5234 }))
    expect(w.account?.address).toBe(addr(7))
    expect(await w.getChainId()).toBe(HUMANODE_TESTNET5_CHAIN_ID)
  })
})

describe('resolveDeployment on Humanode', () => {
  it('says EFS is not deployed there yet and points at the override', () => {
    for (const id of [HUMANODE_CHAIN_ID, HUMANODE_TESTNET5_CHAIN_ID]) {
      expect(() => resolveDeployment(id)).toThrow(DeploymentNotFound)
      expect(() => resolveDeployment(id)).toThrow(/no recorded deployment on Humanode/)
    }
  })

  it('resolves a caller override for Humanode', () => {
    const deployments: DeploymentsMap = {
      [HUMANODE_TESTNET5_CHAIN_ID]: { chainId: HUMANODE_TESTNET5_CHAIN_ID, contracts, schemas },
    }
    expect(resolveDeployment(HUMANODE_TESTNET5_CHAIN_ID, deployments).chainId).toBe(14853)
  })
})

describe('createEfsClient sends under the fee policy', () => {
  const attestArgs = {
    schema: schemas.data,
    data: {
      recipient: addr(0),
      expirationTime: 0n,
      revocable: true,
      refUID: pad32(0),
      data: '0x' as Hex,
    },
  }

  /** Drive one `efs.eas.attest` on `chainId` and return the sent tx request. */
  async function sendOn(chainId: number): Promise<Record<string, string>> {
    let tx: Record<string, string> | undefined
    const provider = createMockProvider({
      chainId,
      handlers: {
        eth_getBlockByNumber: () => ({
          number: '0x10',
          hash: pad32(0x10),
          parentHash: pad32(0xf),
          timestamp: '0x1',
          gasLimit: '0x3938700',
          gasUsed: '0x0',
          baseFeePerGas: `0x${HUMANODE_BASE_FEE.toString(16)}`,
          transactions: [],
        }),
        eth_estimateGas: () => '0x5208',
        eth_gasPrice: () => '0x7',
        eth_maxPriorityFeePerGas: () => '0x3',
        eth_getTransactionCount: () => '0x0',
        eth_sendTransaction: (params) => {
          tx = params[0] as Record<string, string>
          return pad32(0xdead)
        },
      },
    })
    const deployments: DeploymentsMap = { [chainId]: { chainId, contracts, schemas } }
    const efs = createEfsClient({
      provider,
      chain: chainOf(chainId),
      deployments,
      account: addr(7),
    })
    await efs.eas.attest(attestArgs)
    if (tx === undefined) throw new Error('no eth_sendTransaction')
    return tx
  }

  it('Humanode Testnet 5: maxFeePerGas = base fee, tip 0', async () => {
    const tx = await sendOn(HUMANODE_TESTNET5_CHAIN_ID)
    expect(BigInt(tx.maxFeePerGas ?? '0x0')).toBe(HUMANODE_BASE_FEE)
    expect(BigInt(tx.maxPriorityFeePerGas ?? '0x1')).toBe(0n)
  })

  it('a market chain leaves pricing to the wallet, as before', async () => {
    const tx = await sendOn(31337)
    // A JSON-RPC (injected) account: viem sends no fee fields and the wallet
    // prices the transaction. The policy adds nothing on a market chain.
    expect(tx.maxFeePerGas).toBeUndefined()
    expect(tx.maxPriorityFeePerGas).toBeUndefined()
    expect(tx.gasPrice).toBeUndefined()
  })
})
