/**
 * Per-chain fee policy (ADR-0023): exact base fee, no tip, on fixed-fee chains
 * (Humanode mainnet 5234 / Testnet 5 14853); untouched elsewhere.
 *
 * Unit tests drive `withFeePolicy` with stub clients; the client-level tests
 * drive `createEfsClient` (and real viem clients) over the mock EIP-1193
 * provider and read the fee fields off the `eth_sendTransaction` request, or
 * the signed `eth_sendRawTransaction` bytes, that a real send produces. No
 * transaction leaves the process.
 */

import {
  type Log,
  type PublicClient,
  type TransactionReceipt,
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  fromRlp,
  parseTransaction,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import { withFeePolicy } from '../src/chain/fees.js'
import { attestedEventAbi, easAbi } from '../src/eas/abi.js'
import type { Address, Chain, EfsContracts, Hex, WalletClient } from '../src/index.js'
import {
  DeploymentNotFound,
  type DeploymentsMap,
  EasSendUnknown,
  type EfsSchemaUIDs,
  FIXED_FEE_CHAIN_IDS,
  FeeQuoteFailed,
  HUMANODE_CHAIN_ID,
  HUMANODE_TESTNET5_CHAIN_ID,
  createEfsClient,
  feeModelOf,
  fixedFeeFields,
  isDefiniteSendRefusal,
  isFixedFeeChain,
  resolveDeployment,
} from '../src/index.js'
import { OnchainSendUnknown } from '../src/writes/onchain.js'
import { WriteNotSentError, WriteSendUnknownError } from '../src/writes/submit.js'
import { type MockProvider, createMockProvider } from './helpers/mock-eip1193.js'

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
    expect(isFixedFeeChain(HUMANODE_CHAIN_ID)).toBe(true)
    expect(isFixedFeeChain(HUMANODE_TESTNET5_CHAIN_ID)).toBe(true)
    expect(isFixedFeeChain(11155111)).toBe(false)
  })

  it('the known fixed-fee list is frozen', () => {
    expect(Object.isFrozen(FIXED_FEE_CHAIN_IDS)).toBe(true)
    expect(() => (FIXED_FEE_CHAIN_IDS as number[]).push(1)).toThrow(TypeError)
    expect(feeModelOf({ chainId: 1 })).toBe('market')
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

  it('a failed base-fee read throws FeeQuoteFailed (a definite refusal) and sends nothing', async () => {
    const { wallet, sent } = stubWallet()
    const transportLoss = new Error('fetch failed')
    const w = withFeePolicy(
      wallet,
      {
        async getBlock() {
          throw transportLoss
        },
      },
      () => ({ chainId: HUMANODE_CHAIN_ID }),
    )
    for (const send of [
      () => w.writeContract(call as never),
      () => w.sendTransaction({ data: '0x00' } as never),
      () => w.deployContract({ abi: [], bytecode: '0x00' } as never),
    ]) {
      const err = await send().catch((e: unknown) => e)
      expect(err).toBeInstanceOf(FeeQuoteFailed)
      expect((err as FeeQuoteFailed).code).toBe('FeeQuoteFailed')
      expect((err as FeeQuoteFailed).cause).toBe(transportLoss)
      expect(isDefiniteSendRefusal(err)).toBe(true)
    }
    expect(sent).toEqual([])
  })

  it("prices a caller's legacy or eip2930 send with gasPrice = base fee, not the EIP-1559 pair", async () => {
    for (const type of ['legacy', 'eip2930'] as const) {
      const { wallet, sent } = stubWallet()
      const w = withFeePolicy(wallet, blocksWith(HUMANODE_BASE_FEE).reader, () => ({
        chainId: HUMANODE_CHAIN_ID,
      }))
      await w.sendTransaction({ data: '0x00', type } as never)
      expect(sent[0]?.args).toEqual({ data: '0x00', type, gasPrice: HUMANODE_BASE_FEE })
    }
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

// ── client-level: real viem clients over the mock EIP-1193 provider ──────────

const BASE_FEE_HEX = `0x${HUMANODE_BASE_FEE.toString(16)}`

/** A latest block on a fixed-fee chain. */
const latestBlock = () => ({
  number: '0x10',
  hash: pad32(0x10),
  parentHash: pad32(0xf),
  timestamp: '0x1',
  gasLimit: '0x3938700',
  gasUsed: '0x0',
  baseFeePerGas: BASE_FEE_HEX,
  transactions: [],
})

/** The reads viem may make while preparing a send. */
const prepareHandlers = {
  eth_estimateGas: () => '0x5208',
  eth_gasPrice: () => '0x7',
  eth_maxPriorityFeePerGas: () => '0x3',
  eth_getTransactionCount: () => '0x0',
}

/** Anvil's well-known dev account #0: a PUBLIC test key, funded nowhere real. */
const ANVIL_DEV_KEY_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

/** A JSON-RPC error a node answers when it is overloaded: proves nothing was sent. */
const rateLimited = () => Object.assign(new Error('rate limited'), { code: -32005 })
/** A node answer that is no refusal of a send (the base-fee read's block is missing). */
const headerNotFound = () => Object.assign(new Error('header not found'), { code: -32000 })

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

describe('createEfsClient sends under the fee policy', () => {
  /** Drive one `efs.eas.attest` on `chainId`; return the sent tx request and the provider. */
  async function sendOn(
    chainId: number,
  ): Promise<{ tx: Record<string, string>; provider: MockProvider }> {
    let tx: Record<string, string> | undefined
    const provider = createMockProvider({
      chainId,
      handlers: {
        eth_getBlockByNumber: latestBlock,
        ...prepareHandlers,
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
    return { tx, provider }
  }

  it('Humanode Testnet 5: maxFeePerGas = base fee, tip 0', async () => {
    const { tx } = await sendOn(HUMANODE_TESTNET5_CHAIN_ID)
    expect(BigInt(tx.maxFeePerGas ?? '0x0')).toBe(HUMANODE_BASE_FEE)
    expect(BigInt(tx.maxPriorityFeePerGas ?? '0x1')).toBe(0n)
  })

  it('a market chain leaves pricing to the wallet and reads no block', async () => {
    const { tx, provider } = await sendOn(31337)
    // A JSON-RPC (injected) account: viem sends no fee fields and the wallet
    // prices the transaction. The policy adds nothing on a market chain.
    expect(tx.maxFeePerGas).toBeUndefined()
    expect(tx.maxPriorityFeePerGas).toBeUndefined()
    expect(tx.gasPrice).toBeUndefined()
    // ...and costs nothing: no base-fee read through the real client.
    expect(provider.callCount('eth_getBlockByNumber')).toBe(0)
  })

  it('a local account signs an EIP-1559 tx at exactly the base fee, tip 0', async () => {
    const account = privateKeyToAccount(ANVIL_DEV_KEY_0)
    const raw: Hex[] = []
    const provider = createMockProvider({
      chainId: HUMANODE_TESTNET5_CHAIN_ID,
      handlers: {
        eth_getBlockByNumber: latestBlock,
        ...prepareHandlers,
        // A node without eth_fillTransaction: viem prepares the tx itself.
        eth_fillTransaction: () => {
          throw Object.assign(new Error('method not found'), { code: -32601 })
        },
        eth_sendRawTransaction: (params) => {
          raw.push(params[0] as Hex)
          return pad32(0xdead)
        },
      },
    })
    const efs = createEfsClient({
      provider,
      chain: chainOf(HUMANODE_TESTNET5_CHAIN_ID),
      deployments: {
        [HUMANODE_TESTNET5_CHAIN_ID]: { chainId: HUMANODE_TESTNET5_CHAIN_ID, contracts, schemas },
      },
      account,
    })
    await efs.eas.attest(attestArgs)
    expect(provider.callCount('eth_sendTransaction')).toBe(0)
    expect(raw).toHaveLength(1)
    const tx = parseTransaction(raw[0] as Hex)
    expect(tx.type).toBe('eip1559')
    expect(tx.maxFeePerGas).toBe(HUMANODE_BASE_FEE)
    expect(tx.chainId).toBe(HUMANODE_TESTNET5_CHAIN_ID)
    // viem's parser drops zero-valued fields, so read the tip off the RLP list
    // itself: 0x02 || rlp([chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, ...]).
    const fields = fromRlp(`0x${(raw[0] as Hex).slice(4)}`, 'hex') as Hex[]
    expect(fields[2]).toBe('0x') // tip: RLP zero
    expect(BigInt(fields[3] as Hex)).toBe(HUMANODE_BASE_FEE)
  })

  it("a caller's legacy or eip2930 send is signed with gasPrice = base fee", async () => {
    for (const type of ['legacy', 'eip2930'] as const) {
      const raw: Hex[] = []
      const provider = createMockProvider({
        chainId: HUMANODE_CHAIN_ID,
        handlers: {
          eth_getBlockByNumber: latestBlock,
          ...prepareHandlers,
          eth_fillTransaction: () => {
            throw Object.assign(new Error('method not found'), { code: -32601 })
          },
          eth_sendRawTransaction: (params) => {
            raw.push(params[0] as Hex)
            return pad32(0xdead)
          },
        },
      })
      const chain = chainOf(HUMANODE_CHAIN_ID)
      const wallet = withFeePolicy(
        createWalletClient({
          chain,
          account: privateKeyToAccount(ANVIL_DEV_KEY_0),
          transport: custom(provider),
        }),
        createPublicClient({ chain, transport: custom(provider) }),
        () => ({ chainId: HUMANODE_CHAIN_ID }),
      )
      await wallet.sendTransaction({ to: addr(9), type })
      const tx = parseTransaction(raw[0] as Hex)
      expect(tx.type).toBe(type)
      expect(tx.gasPrice).toBe(HUMANODE_BASE_FEE)
      expect(tx.maxFeePerGas).toBeUndefined()
    }
  })

  it('prices an efs.raw write (fee policy under the raw chain guard)', async () => {
    const txs: Record<string, string>[] = []
    const provider = createMockProvider({
      chainId: HUMANODE_CHAIN_ID,
      handlers: {
        eth_getBlockByNumber: latestBlock,
        ...prepareHandlers,
        eth_sendTransaction: (params) => {
          txs.push(params[0] as Record<string, string>)
          return pad32(0xdead)
        },
      },
    })
    const efs = createEfsClient({
      provider,
      chain: chainOf(HUMANODE_CHAIN_ID),
      deployments: { [HUMANODE_CHAIN_ID]: { chainId: HUMANODE_CHAIN_ID, contracts, schemas } },
      account: addr(7),
    })
    await efs.raw.indexer.write.index([pad32(0x99)])
    expect(txs).toHaveLength(1)
    expect(txs[0]?.to?.toLowerCase()).toBe(contracts.indexer.toLowerCase())
    expect(BigInt(txs[0]?.maxFeePerGas ?? '0x0')).toBe(HUMANODE_BASE_FEE)
    expect(BigInt(txs[0]?.maxPriorityFeePerGas ?? '0x1')).toBe(0n)
  })

  it('efs.eas.attest: a failed base-fee read is FeeQuoteFailed, never EasSendUnknown', async () => {
    for (const failure of [() => new Error('fetch failed'), rateLimited]) {
      const provider = createMockProvider({
        chainId: HUMANODE_TESTNET5_CHAIN_ID,
        handlers: {
          eth_getBlockByNumber: () => {
            throw failure()
          },
          ...prepareHandlers,
          eth_sendTransaction: () => pad32(0xdead),
        },
      })
      const efs = createEfsClient({
        provider,
        chain: chainOf(HUMANODE_TESTNET5_CHAIN_ID),
        deployments: {
          [HUMANODE_TESTNET5_CHAIN_ID]: {
            chainId: HUMANODE_TESTNET5_CHAIN_ID,
            contracts,
            schemas,
          },
        },
        account: addr(7),
      })
      const err = await efs.eas.attest(attestArgs).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(FeeQuoteFailed)
      expect(err).not.toBeInstanceOf(EasSendUnknown)
      expect((err as FeeQuoteFailed).cause).toBeDefined()
      expect(provider.callCount('eth_sendTransaction')).toBe(0)
    }
  })
})

// ── fs.write through the real client, on-chain storage ───────────────────────

const ACCOUNT = addr(7)
const ROOT = pad32(0x1001)
const DOCS = pad32(0x1010)
const TRANSPORTS = pad32(0x102b)
const TRANSPORT_ONCHAIN = pad32(0x102c)
const TAGS = pad32(0x17a6)
const SYSTEM_TAG = pad32(0x1751)
const CHUNK = addr(0x5c01)
const MANAGER = addr(0x11a0)

const anchorData = (name: string) =>
  encodeAbiParameters([{ type: 'string' }, { type: 'bytes32' }], [name, pad32(0)])

/** One `Attested` log per minted attestation, in submission order. */
function attestedLog(schema: Hex, minted: Hex, logIndex: number): Log {
  const topics = encodeEventTopics({
    abi: attestedEventAbi,
    eventName: 'Attested',
    args: { recipient: addr(0), attester: ACCOUNT, schemaUID: schema },
  })
  return {
    address: contracts.eas,
    topics: topics as [Hex, ...Hex[]],
    data: encodeAbiParameters([{ name: 'uid', type: 'bytes32' }], [minted]),
    blockNumber: 1n,
    blockHash: pad32(0xbbbb),
    logIndex,
    transactionHash: pad32(0x7777),
    transactionIndex: 0,
    removed: false,
  } as Log
}

/**
 * A full `efs.fs.write` harness through `createEfsClient`: a real viem wallet
 * and public client over the mock provider, so every send reaches
 * `eth_sendTransaction` through the fee wrapper. The planning reads and receipt
 * waits (the file-write.test.ts harness's model: `/docs` exists and is already
 * tagged, `/transports/onchain` is the web3 transport) are answered by a thin
 * proxy over the public client. Base-fee read number `failFrom` (1-based) and
 * every later one fail with `failure`.
 */
function fsWriteHarness(opts: { failFrom?: number; failure?: () => Error } = {}) {
  const chainId = HUMANODE_TESTNET5_CHAIN_ID
  const txs: Record<string, string>[] = []
  const deployed = new Map<Hex, Address>()
  const receipts = new Map<Hex, TransactionReceipt>()
  let blockReads = 0
  let minted = 0
  const provider = createMockProvider({
    chainId,
    handlers: {
      eth_getBlockByNumber: () => {
        blockReads++
        if (opts.failFrom !== undefined && blockReads >= opts.failFrom) {
          throw (opts.failure ?? headerNotFound)()
        }
        return latestBlock()
      },
      ...prepareHandlers,
      eth_sendTransaction: (params) => {
        const tx = params[0] as Record<string, string>
        txs.push(tx)
        const hash = pad32(0xa000 + txs.length)
        if (!tx.to) {
          // A storage deploy: the SSTORE2 chunk first, then its manager.
          deployed.set(hash, deployed.size === 0 ? CHUNK : MANAGER)
          return hash
        }
        const { args } = decodeFunctionData({ abi: easAbi, data: tx.data as Hex })
        const requests = (args as readonly unknown[])[0] as readonly {
          schema: Hex
          data: readonly unknown[]
        }[]
        const logs: Log[] = []
        for (const r of requests) {
          for (const _ of r.data) {
            logs.push(attestedLog(r.schema, pad32(0xd000 + minted), logs.length))
            minted++
          }
        }
        receipts.set(hash, {
          transactionHash: hash,
          status: 'success',
          logs,
          blockNumber: 1n,
        } as TransactionReceipt)
        return hash
      },
    },
  })
  const chain = chainOf(chainId)
  const basePublic = createPublicClient({ chain, transport: custom(provider) })
  async function readContract(args: { functionName: string; args?: readonly unknown[] }) {
    const a = args.args ?? []
    switch (args.functionName) {
      case 'rootAnchorUID':
        return ROOT
      case 'resolvePath': {
        const key = `${a[0]}|${a[1]}`
        const edges: Record<string, Hex> = {
          [`${ROOT}|docs`]: DOCS,
          [`${ROOT}|transports`]: TRANSPORTS,
          [`${ROOT}|tags`]: TAGS,
          [`${TAGS}|system`]: SYSTEM_TAG,
        }
        return edges[key] ?? pad32(0)
      }
      case 'resolveAnchor':
        return pad32(0) // a first write at the path
      case 'getAttestation': {
        const u = a[0] as Hex
        // The transport gate walks the transport anchor up to /transports.
        return {
          uid: u,
          schema: schemas.anchor,
          refUID: u === TRANSPORTS ? ROOT : TRANSPORTS,
          data: anchorData(u === TRANSPORTS ? 'transports' : 'onchain'),
        }
      }
      case 'getActiveTagWeight':
        return [true, 1n] // every ancestor already tagged: no TAG layer
      default:
        throw new Error(`unexpected readContract ${args.functionName}`)
    }
  }
  async function waitForTransactionReceipt({ hash }: { hash: Hex }) {
    const address = deployed.get(hash)
    if (address !== undefined) {
      return { transactionHash: hash, status: 'success', contractAddress: address }
    }
    const r = receipts.get(hash)
    if (r === undefined) throw new Error(`mock: no receipt for ${hash}`)
    return r
  }
  const publicClient = new Proxy(basePublic, {
    get(target, prop, receiver) {
      if (prop === 'readContract') return readContract
      if (prop === 'waitForTransactionReceipt') return waitForTransactionReceipt
      return Reflect.get(target, prop, receiver)
    },
  }) as PublicClient
  const walletClient = createWalletClient({ chain, account: ACCOUNT, transport: custom(provider) })
  const efs = createEfsClient({
    publicClient,
    walletClient,
    deployments: {
      [chainId]: {
        chainId,
        contracts,
        schemas,
        transports: { onchain: TRANSPORT_ONCHAIN, web3: TRANSPORT_ONCHAIN },
      },
    },
  })
  return { efs, txs, provider, blockReads: () => blockReads }
}

const CONTENT = new Uint8Array([1, 2, 3, 4])

describe('fs.write with on-chain storage on a fixed-fee chain', () => {
  it('prices the chunk (sendTransaction), the manager (deployContract) and every EAS layer', async () => {
    const { efs, txs, blockReads } = fsWriteHarness()
    const receipt = await efs.fs.write('/docs/readme.md', CONTENT, { storage: 'onchain' })
    expect(receipt.status).toBe('confirmed')
    // Two storage deploys (no `to`) first, then the EAS layers.
    expect(txs.length).toBeGreaterThanOrEqual(3)
    expect(txs[0]?.to).toBeUndefined()
    expect(txs[1]?.to).toBeUndefined()
    expect(txs.slice(2).every((t) => t.to?.toLowerCase() === contracts.eas.toLowerCase())).toBe(
      true,
    )
    expect(receipt.signatureCount).toBe(txs.length)
    for (const tx of txs) {
      expect(BigInt(tx.maxFeePerGas ?? '0x0')).toBe(HUMANODE_BASE_FEE)
      expect(BigInt(tx.maxPriorityFeePerGas ?? '0x1')).toBe(0n)
      expect(tx.gasPrice).toBeUndefined()
    }
    // One base-fee read per send, never cached.
    expect(blockReads()).toBe(txs.length)
  })

  it('a failed base-fee read on the chunk leg is the not-sent outcome, not OnchainSendUnknown', async () => {
    const { efs, txs } = fsWriteHarness({ failFrom: 1 })
    const err = await efs.fs.write('/docs/readme.md', CONTENT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FeeQuoteFailed)
    expect(err).not.toBeInstanceOf(OnchainSendUnknown)
    expect(txs).toHaveLength(0)
  })

  it('a failed base-fee read on an EAS layer is WriteNotSentError, not WriteSendUnknownError', async () => {
    // Reads 1 and 2 price the chunk and the manager; read 3 (layer 0) fails.
    const { efs, txs } = fsWriteHarness({ failFrom: 3, failure: rateLimited })
    const err = await efs.fs.write('/docs/readme.md', CONTENT).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(err).not.toBeInstanceOf(WriteSendUnknownError)
    expect((err as WriteNotSentError).walk((e) => e instanceof FeeQuoteFailed)).toBeInstanceOf(
      FeeQuoteFailed,
    )
    // The two storage deploys landed and ride the error for reuse; no EAS tx was sent.
    expect(txs).toHaveLength(2)
    expect((err as WriteNotSentError).storage?.web3Uri).toMatch(/^web3:\/\/0x/)
  })
})
