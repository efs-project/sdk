/**
 * The chain guard's live-chain checks must never be merged with an `eth_chainId` already in
 * flight. viem's `getChainId()` dedupes (viem 2.52 `actions/public/getChainId`, `dedupe: true`),
 * so a post-check that used it could join a request sent BEFORE a network switch, get the old
 * chain, and accept a read that executed on the new chain. Same for a write pre-check.
 *
 * Each scenario runs over the three transports a caller can hand the SDK: `custom` (EIP-1193),
 * `http`, and `fallback`. A controllable node answers `eth_chainId` with the chain it was on when
 * the request ARRIVED, and can hold requests open to model a slow round trip.
 */
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  http,
  type Address,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  fallback,
  numberToHex,
  parseAbi,
} from 'viem'
import { sepolia } from 'viem/chains'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  assertChainMatches,
  chainGuardedPublicClient,
  chainGuardedWallet,
  liveChainId,
} from '../src/chain/guard.js'

const CHAIN_A = 11_155_111
const CHAIN_B = 1
const ADDR = '0x00000000000000000000000000000000000000aa' as Address
const abi = parseAbi(['function value() view returns (uint256)'])

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 2))
  }
}

/** A node whose chain can switch, with `eth_chainId` holds and a gate on the read call. */
function makeNode() {
  const node = {
    chain: CHAIN_A,
    holdChainId: false,
    held: [] as { answer: () => void }[],
    callGate: undefined as Deferred<void> | undefined,
    seen: [] as string[],
    async request({ method }: { method: string; params?: unknown }): Promise<unknown> {
      node.seen.push(method)
      if (method === 'eth_chainId') {
        const answer = numberToHex(node.chain) // the chain when this request arrived
        if (!node.holdChainId) return answer
        const d = deferred<string>()
        node.held.push({ answer: () => d.resolve(answer) })
        return d.promise
      }
      if (method === 'eth_getCode' || method === 'eth_call') {
        if (node.callGate) await node.callGate.promise
        return method === 'eth_getCode' ? '0x6001600101' : numberToHex(node.chain, { size: 32 })
      }
      throw new Error(`unexpected ${method}`)
    },
    count(method: string) {
      return node.seen.filter((m) => m === method).length
    },
  }
  return node
}
type Node = ReturnType<typeof makeNode>

// One HTTP server for every http/fallback case; each test points it at its own node through
// the module-level `current`, which is safe only because these tests run one at a time (do
// not mark them concurrent).
let server: Server
let url = ''
let current: Node | undefined
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', async () => {
      const msg = JSON.parse(body) as { id: number; method: string; params?: unknown }
      try {
        const result = await (current as Node).request(msg)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      } catch (e) {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: String(e) },
          }),
        )
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

const transports: Record<string, (node: Node) => Transport> = {
  custom: (node) => custom({ request: (a) => node.request(a) }),
  http: (node) => {
    current = node
    return http(url, { retryCount: 0 })
  },
  fallback: (node) => {
    current = node
    return fallback([http(url, { retryCount: 0 })], { retryCount: 0 })
  },
}

describe.each(Object.keys(transports))('chain guard over %s', (name) => {
  const make = () => {
    const node = makeNode()
    const transport = (transports[name] as (n: Node) => Transport)(node)
    const client = createPublicClient({ transport }) as PublicClient
    return { node, client, transport }
  }

  // The pending pre-switch request comes from viem's own getChainId (liveDeployment before
  // this fix, any caller using viem) or from another guard check on the same client.
  const pendingFrom = {
    'viem getChainId': (c: PublicClient) => c.getChainId(),
    'another guard check': (c: PublicClient) => liveChainId(c),
  }
  for (const op of ['getCode', 'readContract'] as const) {
    for (const [source, ask] of Object.entries(pendingFrom)) {
      it(`a ${op} post-check never joins an eth_chainId sent before the switch (${source})`, async () => {
        const { node, client } = make()
        const guarded = chainGuardedPublicClient(client, () => CHAIN_A)
        node.callGate = deferred<void>()
        const read =
          op === 'getCode'
            ? guarded.getCode({ address: ADDR })
            : guarded.readContract({ address: ADDR, abi, functionName: 'value' })
        const outcome = read.then(
          () => 'accepted',
          (e: { code?: string }) => e.code ?? String(e),
        )
        const rpc = op === 'getCode' ? 'eth_getCode' : 'eth_call'
        await until(() => node.count(rpc) === 1, 'the read to be in flight')

        // Another caller on the SAME client (another read's check, liveDeployment, a write
        // probe) asks for the chain while still on A, and its answer is slow to come back.
        node.holdChainId = true
        const other = ask(client)
        await until(() => node.held.length === 1, 'the pending eth_chainId')

        // The wallet switches to B; the in-flight read executes there and returns.
        node.chain = CHAIN_B
        node.holdChainId = false
        node.callGate.resolve()
        // Give a merged post-check time to latch onto the pending request, then answer it
        // with the pre-switch chain. A fresh post-check has already been answered B.
        await new Promise((r) => setTimeout(r, 25))
        node.held[0]?.answer()

        expect(await outcome).toBe('WrongChain')
        expect(await other).toBe(CHAIN_A)
      })
    }
  }

  for (const [source, ask] of Object.entries({
    'viem getChainId': (w: WalletClient) => w.getChainId(),
    'another guard check': (w: WalletClient) => liveChainId(w),
  }))
    it(`a write pre-check never joins an eth_chainId sent before the switch (${source})`, async () => {
      const { node, transport } = make()
      const wallet = createWalletClient({ transport, account: ADDR }) as WalletClient
      node.holdChainId = true
      const other = ask(wallet)
      await until(() => node.held.length === 1, 'the pending eth_chainId')
      node.chain = CHAIN_B
      node.holdChainId = false

      const check = assertChainMatches(wallet, CHAIN_A).then(
        () => 'accepted',
        (e: { code?: string }) => e.code ?? String(e),
      )
      const write = chainGuardedWallet(wallet, () => CHAIN_A)
        .writeContract({
          address: ADDR,
          abi: parseAbi(['function set(uint256)']),
          functionName: 'set',
          args: [1n],
          account: ADDR,
          chain: null,
        })
        .then(
          () => 'sent',
          (e: { code?: string }) => e.code ?? String(e),
        )
      await new Promise((r) => setTimeout(r, 25))
      node.held[0]?.answer()

      expect(await check).toBe('WrongChain')
      expect(await write).toBe('WrongChain')
      expect(await other).toBe(CHAIN_A)
    })
})

describe('liveChainId', () => {
  const counting = () => {
    const sent: number[] = []
    const client = {
      getChainId: async () => -1,
      request: async () => {
        sent.push(sent.length)
        return numberToHex(CHAIN_A)
      },
    }
    return { client, sent }
  }

  it('checks asked for in the same tick share one request', async () => {
    const { client, sent } = counting()
    const all = await Promise.all([liveChainId(client), liveChainId(client), liveChainId(client)])
    expect(all).toEqual([CHAIN_A, CHAIN_A, CHAIN_A])
    expect(sent).toHaveLength(1)
  })

  it('a check asked for after the request went out gets a new request', async () => {
    const releases: (() => void)[] = []
    const client = {
      getChainId: async () => -1,
      request: () =>
        new Promise<string>((r) => {
          releases.push(() => r(numberToHex(CHAIN_A)))
        }),
    }
    const first = liveChainId(client)
    await until(() => releases.length === 1, 'the first request to go out')
    const second = liveChainId(client) // the first is in flight: must not be joined
    await until(() => releases.length === 2, 'a second request')
    for (const release of releases) release()
    await Promise.all([first, second])
  })

  it('a request that throws synchronously rejects the check instead of hanging it', async () => {
    const client = {
      getChainId: async () => -1,
      request: () => {
        throw new Error('provider exploded')
      },
    }
    await expect(liveChainId(client)).rejects.toThrow(/provider exploded/)
    // The failed request left nothing behind: the next check sends a new one.
    await expect(liveChainId(client)).rejects.toThrow(/provider exploded/)
  })

  it('a non-promise answer still settles the check', async () => {
    const client = { getChainId: async () => -1, request: () => numberToHex(CHAIN_A) }
    expect(await liveChainId(client as never)).toBe(CHAIN_A)
  })

  it('16 reads under multicall send one pre-check and one post-check, not 32', async () => {
    const mc = parseAbi([
      'function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])',
    ])
    const seen: string[] = []
    const provider = {
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        seen.push(method)
        if (method === 'eth_chainId') return numberToHex(sepolia.id)
        if (method === 'eth_call') {
          const [call] = params as [{ data: Hex }]
          const { args } = decodeFunctionData({ abi: mc, data: call.data })
          const one = encodeAbiParameters([{ type: 'uint256' }], [7n])
          return encodeAbiParameters(
            [{ type: 'tuple[]', components: [{ type: 'bool' }, { type: 'bytes' }] }],
            [(args[0] as unknown[]).map(() => [true, one] as const)],
          )
        }
        throw new Error(method)
      },
    }
    const client = createPublicClient({
      chain: sepolia,
      transport: custom(provider),
      batch: { multicall: { batchSize: 8192 } },
    }) as PublicClient
    const guarded = chainGuardedPublicClient(client, () => sepolia.id)
    const out = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        guarded.readContract({
          address: `0x${(i + 1).toString(16).padStart(40, '0')}` as Address,
          abi,
          functionName: 'value',
        }),
      ),
    )
    expect(out).toEqual(Array(16).fill(7n))
    expect(seen.filter((m) => m === 'eth_call')).toHaveLength(1)
    expect(seen.filter((m) => m === 'eth_chainId')).toHaveLength(2)
  })

  it('refuses a malformed eth_chainId answer instead of reading it as a chain', async () => {
    for (const bad of ['', '0x', 'aa36a7', 42, null, '0xzz', 10n, '0xffffffffffffffff']) {
      const client = { getChainId: async () => CHAIN_A, request: async () => bad }
      await expect(liveChainId(client)).rejects.toThrow(/not a hex quantity/)
    }
  })

  it('falls back to getChainId on an object with no transport', async () => {
    expect(await liveChainId({ getChainId: async () => 7 })).toBe(7)
  })
})
