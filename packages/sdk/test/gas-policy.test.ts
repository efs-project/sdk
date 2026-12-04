/**
 * The per-chain write gas policy table + resolver (ADR-0024).
 */
import {
  type Address,
  type Hex,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  custom,
} from 'viem'
import { sepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import {
  type EfsGasPolicy,
  GAS_POLICIES,
  HEADROOM_REFUSAL,
  MAX_POLICY_ESTIMATE,
  fitsPolicyHeadroom,
  policyGasLimit,
  resolveGasPolicy,
} from '../src/chain/gas-policy.js'
import * as chainEntry from '../src/chain/index.js'
import * as pkg from '../src/index.js'
import { createEfsClient } from '../src/index.js'
import { GasCeilingExceeded, WriteNotSentError } from '../src/writes/submit.js'
import { createMockProvider } from './helpers/mock-eip1193.js'

describe('the single-send headroom rule (shared with contracts PR #72)', () => {
  it('est × 21 ≤ 2^24 × 20: 15,978,300 is the boundary', () => {
    expect(MAX_POLICY_ESTIMATE).toBe(15_978_300n)
    expect(fitsPolicyHeadroom(15_978_300n)).toBe(true)
    expect(fitsPolicyHeadroom(15_978_301n)).toBe(false)
    // Sent at the boundary with exactly 2^24 (est × 1.2 is over it, so the cap applies).
    expect(policyGasLimit(15_978_300n)).toBe(16_777_216n)
    // At least 5% over the estimate.
    expect(policyGasLimit(MAX_POLICY_ESTIMATE) * 20n >= MAX_POLICY_ESTIMATE * 21n).toBe(true)
  })

  it('the shared refusal phrase names the same number', () => {
    expect(HEADROOM_REFUSAL).toContain(MAX_POLICY_ESTIMATE.toLocaleString('en-US'))
  })
})

describe('resolveGasPolicy', () => {
  it('Sepolia has the Explorer numbers (contracts PR #72)', () => {
    expect(resolveGasPolicy(11155111)).toEqual({
      maxBatchGas: 15_000_000n,
      maxChunkBytes: 9_400,
      maxMirrorUriBytes: 3_000,
    })
    // Every ceiling leaves room under 2^24 for estimate drift.
    expect((GAS_POLICIES[11155111]?.maxBatchGas ?? 0n) < 2n ** 24n).toBe(true)
  })

  it('no entry for any other chain ⇒ undefined (behaviour as today)', () => {
    for (const id of [1, 31337, 26001993, 10]) expect(resolveGasPolicy(id)).toBeUndefined()
  })

  it('override false turns the built-in entry off', () => {
    expect(resolveGasPolicy(11155111, false)).toBeUndefined()
    expect(resolveGasPolicy(31337, false)).toBeUndefined()
  })

  it('an override object replaces the entry, or applies one where there is none', () => {
    const custom = { maxBatchGas: 10_000_000n, maxChunkBytes: 4_000 }
    expect(resolveGasPolicy(11155111, custom)).toEqual(custom)
    expect(resolveGasPolicy(31337, custom)).toEqual(custom)
    const withUri = { ...custom, maxMirrorUriBytes: 500 }
    expect(resolveGasPolicy(31337, withUri)).toEqual(withUri)
  })

  it('refuses a malformed override (InvalidArgument)', () => {
    const bad = [
      { maxBatchGas: 0n, maxChunkBytes: 1 },
      { maxBatchGas: -1n, maxChunkBytes: 1 },
      { maxBatchGas: 15_000_000, maxChunkBytes: 1 },
      { maxBatchGas: 1n, maxChunkBytes: 0 },
      { maxBatchGas: 1n, maxChunkBytes: 1.5 },
      { maxBatchGas: 1n, maxChunkBytes: Number.NaN },
      { maxBatchGas: 1n, maxChunkBytes: 1, maxMirrorUriBytes: 0 },
      { maxBatchGas: 1n, maxChunkBytes: 1, maxMirrorUriBytes: 2.5 },
      { maxBatchGas: 1n, maxChunkBytes: 1, maxMirrorUriBytes: '3000' },
      // Under 256 the SDK's own ~60-byte web3:// on-chain mirror could be refused AFTER
      // its storage deploys were paid for.
      { maxBatchGas: 1n, maxChunkBytes: 1, maxMirrorUriBytes: 255 },
    ]
    for (const b of [...bad, null, 15_000_000n, 'sepolia', true]) {
      expect(() => resolveGasPolicy(1, b as never)).toThrowError(
        expect.objectContaining({ code: 'InvalidArgument' }),
      )
    }
  })

  it('the table is frozen', () => {
    expect(Object.isFrozen(GAS_POLICIES)).toBe(true)
    expect(Object.isFrozen(GAS_POLICIES[11155111])).toBe(true)
  })

  it('is exported from the package index and the chain entry', () => {
    expect(pkg.resolveGasPolicy).toBe(resolveGasPolicy)
    expect(chainEntry.resolveGasPolicy).toBe(resolveGasPolicy)
    expect(pkg.GAS_POLICIES).toBe(GAS_POLICIES)
    expect(chainEntry.GAS_POLICIES).toBe(GAS_POLICIES)
    expect(pkg.MAX_POLICY_ESTIMATE).toBe(MAX_POLICY_ESTIMATE)
    expect(chainEntry.fitsPolicyHeadroom).toBe(fitsPolicyHeadroom)
    expect(typeof pkg.GasCeilingExceeded).toBe('function')
    expect(typeof pkg.GasEstimateFailed).toBe('function')
  })
})

// ── Client wiring: the policy reaches the submit context (edge verbs) ─────────

describe('client wiring — write.gasPolicy and the built-in table', () => {
  const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
  const U = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex
  const depFor = (chainId: number) => ({
    chainId,
    contracts: {
      eas: A(0xea5),
      schemaRegistry: A(0x5c4),
      indexer: A(0x1dc),
      router: A(0x707),
      fileView: A(0xf17),
      edgeResolver: A(0xed6),
      mirrorResolver: A(0x319),
      listResolver: A(0x715),
      listEntryResolver: A(0x71e),
      listReader: A(0x71a),
      aliasResolver: A(0xa11),
      systemAccount: A(0x5e5),
    },
    schemas: {
      anchor: U(0xa),
      property: U(0xb),
      data: U(0xc),
      pin: U(0xd),
      tag: U(0xe),
      mirror: U(0xf),
      list: U(0x100),
      listEntry: U(0x101),
      redirect: U(0x102),
    },
    transports: {},
  })

  /** A client whose node estimates every multiAttest at `estimate` gas and whose
   * wallet REFUSES every send (4001) — so a send attempt is visible as a count and
   * ends the write without needing receipts. */
  function client(chainId: number, estimate: bigint, write?: { gasPolicy?: EfsGasPolicy | false }) {
    const provider = createMockProvider({
      chainId,
      handlers: {
        eth_estimateGas: () => `0x${estimate.toString(16)}`,
        eth_getBlockByNumber: () => ({
          number: '0x1',
          hash: U(0xb10c),
          timestamp: '0x1',
          baseFeePerGas: '0x1',
        }),
        eth_gasPrice: () => '0x1',
        eth_maxPriorityFeePerGas: () => '0x1',
        eth_getTransactionCount: () => '0x0',
        eth_sendTransaction: () => {
          throw Object.assign(new Error('User rejected the request.'), { code: 4001 })
        },
      },
    })
    const chain = { ...sepolia, id: chainId }
    const pc = createPublicClient({ chain, transport: custom(provider) })
    const wc = createWalletClient({ chain, account: A(0xbee), transport: custom(provider) })
    const efs = createEfsClient({
      publicClient: pc,
      walletClient: wc as WalletClient & { account: { address: Address; type: 'json-rpc' } },
      deployments: { [chainId]: depFor(chainId) },
      ...(write !== undefined ? { write } : {}),
    }) as unknown as {
      lists: {
        create(c: {
          allowsDuplicates: boolean
          appendOnly: boolean
          targetType: 'any'
        }): Promise<unknown>
      }
    }
    return { efs, provider }
  }
  const LIST = { allowsDuplicates: false, appendOnly: false, targetType: 'any' } as const

  it('Sepolia: a lone attestation over 15,978,300 is refused before any send', async () => {
    const { efs, provider } = client(11155111, 16_000_000n)
    const err = await efs.lists.create(LIST).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect((err as WriteNotSentError).cause).toBeInstanceOf(GasCeilingExceeded)
    expect(((err as WriteNotSentError).cause as GasCeilingExceeded).ceiling).toBe(15_978_300n)
    expect(provider.callCount('eth_sendTransaction')).toBe(0)
  })

  it('Sepolia boundary: a lone attestation at 15,978,300 is sent with 2^24; 15,978,301 is not sent', async () => {
    const at = client(11155111, 15_978_300n)
    await at.efs.lists.create(LIST).catch((e) => e)
    const sends = at.provider.calls.filter((c) => c.method === 'eth_sendTransaction')
    expect(sends).toHaveLength(1)
    expect(BigInt((sends[0]?.params[0] as { gas?: string }).gas ?? '0x0')).toBe(16_777_216n)

    const over = client(11155111, 15_978_301n)
    const err = await over.efs.lists.create(LIST).catch((e) => e)
    const cause = (err as WriteNotSentError).cause as GasCeilingExceeded
    expect(cause).toBeInstanceOf(GasCeilingExceeded)
    expect(cause.estimate).toBe(15_978_301n)
    expect(cause.message).toContain(HEADROOM_REFUSAL)
    expect(over.provider.callCount('eth_sendTransaction')).toBe(0)
  })

  it('Sepolia: estimates FROM the signer and sends the estimate + 20% as the gas limit', async () => {
    const { efs, provider } = client(11155111, 1_000_000n)
    await efs.lists.create(LIST).catch((e) => e)
    const estimate = provider.calls.find((c) => c.method === 'eth_estimateGas')
    expect((estimate?.params[0] as { from?: string }).from?.toLowerCase()).toBe(A(0xbee))
    const sends = provider.calls.filter((c) => c.method === 'eth_sendTransaction')
    expect(sends).toHaveLength(1)
    // A site-supplied limit: the wallet sends it as given instead of padding its own.
    expect(BigInt((sends[0]?.params[0] as { gas?: string }).gas ?? '0x0')).toBe(1_200_000n)
  })

  it('Sepolia: a batch estimated near the ceiling is sent with exactly 2^24, never more', async () => {
    const { efs, provider } = client(11155111, 14_500_000n)
    await efs.lists.create(LIST).catch((e) => e)
    const send = provider.calls.find((c) => c.method === 'eth_sendTransaction')
    expect(BigInt((send?.params[0] as { gas?: string }).gas ?? '0x0')).toBe(16_777_216n)
  })

  it('no policy (gasPolicy: false, or a chain without an entry) ⇒ no gas field is sent', async () => {
    for (const { efs, provider } of [
      client(11155111, 1_000_000n, { gasPolicy: false }),
      client(31337, 1_000_000n),
    ]) {
      await efs.lists.create(LIST).catch((e) => e)
      const send = provider.calls.find((c) => c.method === 'eth_sendTransaction')
      expect(send).toBeDefined()
      expect((send?.params[0] as { gas?: string }).gas).toBeUndefined()
    }
  })

  it('Sepolia: mirrors.add refuses a 3,001-byte URI before any send (the wiring, not just the submitter)', async () => {
    const { efs, provider } = client(11155111, 1_000_000n)
    const mirrors = (
      efs as unknown as {
        mirrors: { add(d: Hex, o: { uri: string; transport: Hex }): Promise<unknown> }
      }
    ).mirrors
    const uri = `https://example.org/${'x'.repeat(2_981)}`
    expect(new TextEncoder().encode(uri).length).toBe(3_001)
    const err = await mirrors.add(U(0xda7a), { uri, transport: U(0x7a) }).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/3001-byte URI, over this chain's 3000-byte/)
    expect(provider.callCount('eth_sendTransaction')).toBe(0)
    expect(provider.callCount('eth_estimateGas')).toBe(0)
  })

  it('a malformed write.gasPolicy fails at client creation, not at the first write', () => {
    expect(() =>
      client(31337, 1n, { gasPolicy: { maxBatchGas: 0n, maxChunkBytes: 9_400 } }),
    ).toThrowError(expect.objectContaining({ code: 'InvalidArgument' }))
  })

  it('Sepolia with write.gasPolicy: false ⇒ no ceiling, the send is attempted', async () => {
    const { efs, provider } = client(11155111, 16_000_000n, { gasPolicy: false })
    const err = await efs.lists.create(LIST).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError) // the wallet refused it
    expect((err as WriteNotSentError).cause).not.toBeInstanceOf(GasCeilingExceeded)
    expect(provider.callCount('eth_sendTransaction')).toBe(1)
  })

  it('31337: no built-in entry ⇒ no ceiling; an override object applies one', async () => {
    const plain = client(31337, 16_000_000n)
    await plain.efs.lists.create(LIST).catch((e) => e)
    expect(plain.provider.callCount('eth_sendTransaction')).toBe(1)

    const capped = client(31337, 16_000_000n, {
      gasPolicy: { maxBatchGas: 1_000_000n, maxChunkBytes: 9_400 },
    })
    const err = await capped.efs.lists.create(LIST).catch((e) => e)
    expect(((err as WriteNotSentError).cause as GasCeilingExceeded).ceiling).toBe(15_978_300n)
    expect(capped.provider.callCount('eth_sendTransaction')).toBe(0)

    // maxBatchGas is a split target: one attestation cannot be split, so a lone one
    // over it but inside the headroom rule is still sent.
    const lone = client(31337, 5_000_000n, {
      gasPolicy: { maxBatchGas: 1_000_000n, maxChunkBytes: 9_400 },
    })
    await lone.efs.lists.create(LIST).catch((e) => e)
    expect(lone.provider.callCount('eth_sendTransaction')).toBe(1)
  })
})
