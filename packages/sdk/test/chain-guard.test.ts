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
  type PublicClient,
  type Transport,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  numberToHex,
  parseAbi,
} from 'viem'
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

// One HTTP server for every http/fallback case; each test points it at its own node.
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

  for (const op of ['getCode', 'readContract'] as const) {
    it(`a ${op} post-check never joins an eth_chainId sent before the switch`, async () => {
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
      const other = client.getChainId()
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

  it('a write pre-check never joins an eth_chainId sent before the switch', async () => {
    const { node, transport } = make()
    const wallet = createWalletClient({ transport, account: ADDR }) as WalletClient
    node.holdChainId = true
    const other = wallet.getChainId()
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

  it('on the right chain every check is its own request, and the read goes through', async () => {
    const { node, client } = make()
    const guarded = chainGuardedPublicClient(client, () => CHAIN_A)
    await Promise.all([guarded.getCode({ address: ADDR }), guarded.getCode({ address: ADDR })])
    // Two reads, a pre-check and a post-check each: four requests, none merged.
    expect(node.count('eth_chainId')).toBe(4)
  })
})

describe('liveChainId', () => {
  it('refuses a malformed eth_chainId answer instead of reading it as a chain', async () => {
    for (const bad of ['', '0x', 'aa36a7', 42, null, '0xzz']) {
      const client = { getChainId: async () => CHAIN_A, request: async () => bad }
      await expect(liveChainId(client)).rejects.toThrow(/not a hex quantity/)
    }
  })

  it('falls back to getChainId on an object with no transport', async () => {
    expect(await liveChainId({ getChainId: async () => 7 })).toBe(7)
  })
})
