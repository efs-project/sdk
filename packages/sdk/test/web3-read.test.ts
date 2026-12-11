/**
 * Unit tests for the `web3://` (SSTORE2) read transport (`mirror/web3.ts`) and its
 * wiring into the fetch engine (`mirror/fetch.ts`'s injected `web3Reader`).
 *
 * The read mirrors `EFSRouter.sol`'s `web3://` branch exactly: parse the
 * `web3://0x<40hex>` URI → chunk-manager address, `chunkCount()` then `chunkAddress(i)`
 * per chunk, `getCode(addr)` per chunk, strip the leading SSTORE2 `0x00` STOP byte,
 * concatenate. The mocked `publicClient` returns `chunkCount → 2`, two chunk addresses,
 * and `0x00 || chunkBytes` per chunk; the test asserts the concatenated bytes equal the
 * original (STOP byte stripped).
 */

import { type Address, ContractFunctionZeroDataError, type Hex, bytesToHex, getAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import { hashContent } from '../src/content/hash.js'
import { AllMirrorsFailedError, fetchVerified } from '../src/mirror/fetch.js'
import {
  Web3MirrorSkippedError,
  type Web3ReadClient,
  Web3ReadError,
  classifyWeb3Uri,
  parseWeb3Uri,
  readWeb3Bytes,
} from '../src/mirror/web3.js'

const enc = (s: string) => new TextEncoder().encode(s)

const MANAGER = '0x00000000000000000000000000000000000a1234' as Address
const CHUNK_0 = '0x000000000000000000000000000000000000c0d0' as Address
const CHUNK_1 = '0x000000000000000000000000000000000000c0d1' as Address

/** Wrap content bytes in the SSTORE2 runtime convention: `0x00 || content` — exactly
 * what the write path's `buildSstore2InitCode` deploys and the router skips byte 0 of. */
function sstore2Code(content: Uint8Array): Hex {
  const runtime = new Uint8Array(content.byteLength + 1)
  runtime[0] = 0x00 // STOP byte
  runtime.set(content, 1)
  return bytesToHex(runtime)
}

/**
 * A mocked {@link Web3ReadClient}: `chunkCount` → number of chunks, `chunkAddress(i)`
 * → the i-th address, `getCode(addr)` → that chunk's `0x00`-prefixed runtime.
 */
function makeClient(chunks: { addr: Address; content: Uint8Array }[]): Web3ReadClient {
  const codeByAddr = new Map<string, Hex>(
    chunks.map((c) => [c.addr.toLowerCase(), sstore2Code(c.content)]),
  )
  return {
    async readContract(args) {
      if (args.functionName === 'chunkCount') return BigInt(chunks.length)
      if (args.functionName === 'chunkAddress') {
        const [i] = (args.args ?? []) as [bigint]
        return chunks[Number(i)]?.addr ?? '0x0000000000000000000000000000000000000000'
      }
      throw new Error(`unexpected ${args.functionName}`)
    },
    async getCode(args) {
      return codeByAddr.get(args.address.toLowerCase())
    },
  }
}

describe('parseWeb3Uri', () => {
  it('parses web3://0x<40hex> to the checksummed address', () => {
    expect(parseWeb3Uri(`web3://${MANAGER}`).toLowerCase()).toBe(MANAGER.toLowerCase())
  })

  it('accepts the 0X uppercase prefix (router parity)', () => {
    expect(parseWeb3Uri(`web3://0X${MANAGER.slice(2)}`).toLowerCase()).toBe(MANAGER.toLowerCase())
  })

  it('accepts a bare 40-hex (no 0x) and tolerates a trailing path', () => {
    const bare = MANAGER.slice(2)
    expect(parseWeb3Uri(`web3://${bare}`).toLowerCase()).toBe(MANAGER.toLowerCase())
    expect(parseWeb3Uri(`web3://${MANAGER}/some/path`).toLowerCase()).toBe(MANAGER.toLowerCase())
  })

  it('throws Web3ReadError on a non-web3 scheme or a too-short / non-hex address', () => {
    expect(() => parseWeb3Uri('https://x')).toThrow(Web3ReadError)
    expect(() => parseWeb3Uri('web3://0x1234')).toThrow(Web3ReadError)
    expect(() => parseWeb3Uri(`web3://0x${'z'.repeat(40)}`)).toThrow(Web3ReadError)
  })

  it('redacts credentials before truncating the rejected URI (exported entry point)', () => {
    // This is a PUBLIC export, so the argument is arbitrary — and the message
    // slices the head of it. Raw, `https://alice:hunter2@…`.slice(0,16) would
    // print `https://alice:hu`. Summarize first, then slice.
    const err = (() => {
      try {
        parseWeb3Uri('https://alice:hunter2@example.com/file')
      } catch (e) {
        return e as Error
      }
      throw new Error('expected rejection')
    })()
    expect(err.message).not.toContain('alice')
    expect(err.message).not.toContain('hunter2')
  })

  it('accepts a router-valid mixed-case address with NO valid EIP-55 checksum', () => {
    // The router parses the address case-insensitively, so a mirror from another client
    // may carry arbitrary mixed-case hex. Build a variant with every alpha case flipped
    // vs the canonical checksum — guaranteed-invalid EIP-55 (the address has letters).
    // The old code passed it verbatim to getAddress and threw; we must accept it.
    const lower = `0x${'da7a'.repeat(10)}` as Address
    const canonical = getAddress(lower)
    const badChecksum = `0x${canonical
      .slice(2)
      .split('')
      .map((c) =>
        c >= 'a' && c <= 'f' ? c.toUpperCase() : c >= 'A' && c <= 'F' ? c.toLowerCase() : c,
      )
      .join('')}`
    expect(badChecksum).not.toBe(canonical) // genuinely a wrong checksum
    expect(() => parseWeb3Uri(`web3://${badChecksum}`)).not.toThrow()
    expect(parseWeb3Uri(`web3://${badChecksum}`)).toBe(canonical) // normalized back
  })
})

describe('readWeb3Bytes (matches EFSRouter web3:// read)', () => {
  it('concatenates two chunks with the STOP byte stripped', async () => {
    const part0 = enc('hello, ')
    const part1 = enc('on-chain world')
    const client = makeClient([
      { addr: CHUNK_0, content: part0 },
      { addr: CHUNK_1, content: part1 },
    ])

    const bytes = await readWeb3Bytes(`web3://${MANAGER}`, client)

    const expected = new Uint8Array([...part0, ...part1])
    expect(bytes).toEqual(expected)
    // The STOP byte is stripped: the first byte is 'h', not 0x00.
    expect(bytes[0]).toBe(part0[0])
  })

  it('reads a single chunk back exactly', async () => {
    const content = enc('single chunk payload ✅')
    const client = makeClient([{ addr: CHUNK_0, content }])
    const bytes = await readWeb3Bytes(`web3://${MANAGER}`, client)
    expect(bytes).toEqual(content)
  })

  it('throws when a chunk contract has no code (router HTTP 500 parity)', async () => {
    const client: Web3ReadClient = {
      async readContract(args) {
        if (args.functionName === 'chunkCount') return 1n
        return CHUNK_0
      },
      async getCode() {
        return '0x'
      },
    }
    await expect(readWeb3Bytes(`web3://${MANAGER}`, client)).rejects.toBeInstanceOf(Web3ReadError)
  })

  it('throws when the manager reports zero chunks', async () => {
    const client = makeClient([])
    await expect(readWeb3Bytes(`web3://${MANAGER}`, client)).rejects.toBeInstanceOf(Web3ReadError)
  })

  it('falls back to a RAW SSTORE2 target when chunkCount() is absent (router parity)', async () => {
    // A web3:// mirror may point directly at a single raw SSTORE2 contract (older store /
    // another client) with no chunkCount(). The router treats the failed staticcall as
    // "not chunked" and reads the target's own code; we must too, not fail the read.
    const content = enc('raw single-contract SSTORE2 payload')
    // A raw SSTORE2 contract returns 0x for chunkCount() → viem ContractFunctionZeroDataError.
    const zeroData = new ContractFunctionZeroDataError({ functionName: 'chunkCount' })
    const client: Web3ReadClient = {
      async readContract(args) {
        if (args.functionName === 'chunkCount') throw zeroData
        throw new Error(`unexpected ${args.functionName}`)
      },
      async getCode(args) {
        // The TARGET's own runtime is `0x00 || content` (raw SSTORE2), read directly.
        return args.address.toLowerCase() === MANAGER.toLowerCase()
          ? sstore2Code(content)
          : undefined
      },
    }
    const bytes = await readWeb3Bytes(`web3://${MANAGER}`, client)
    expect(bytes).toEqual(content) // STOP byte stripped, content returned
  })

  it('surfaces a no-code raw target as Web3ReadError (router HTTP 500 parity)', async () => {
    const zeroData = new ContractFunctionZeroDataError({ functionName: 'chunkCount' })
    const client: Web3ReadClient = {
      async readContract(args) {
        if (args.functionName === 'chunkCount') throw zeroData
        throw new Error('unexpected')
      },
      async getCode() {
        return '0x'
      },
    }
    await expect(readWeb3Bytes(`web3://${MANAGER}`, client)).rejects.toBeInstanceOf(Web3ReadError)
  })

  it('does NOT raw-fall-back on a transport/RPC error (real manager — try the next mirror)', async () => {
    // A timeout/connection error on a genuine chunk manager must NOT be mistaken for a raw
    // store: returning the manager's own bytecode as content would be garbage and skip
    // later mirrors. It propagates as a Web3ReadError (a failed attempt) — getCode is
    // never even consulted (the manager IS a chunk manager).
    let getCodeCalled = false
    const client: Web3ReadClient = {
      async readContract(args) {
        if (args.functionName === 'chunkCount') throw new Error('HTTP request failed: ETIMEDOUT')
        throw new Error('unexpected')
      },
      async getCode() {
        getCodeCalled = true
        return sstore2Code(enc('manager bytecode — must NOT be returned'))
      },
    }
    await expect(readWeb3Bytes(`web3://${MANAGER}`, client)).rejects.toBeInstanceOf(Web3ReadError)
    expect(getCodeCalled).toBe(false)
  })

  it('stops early when the running total exceeds maxBytes (no full-payload read)', async () => {
    const ten = enc('0123456789') // 10 content bytes per chunk
    let chunksRead = 0
    const code = new Map<string, Hex>([
      [CHUNK_0.toLowerCase(), sstore2Code(ten)],
      [CHUNK_1.toLowerCase(), sstore2Code(ten)],
    ])
    const client: Web3ReadClient = {
      async readContract(args) {
        if (args.functionName === 'chunkCount') return 3n // claims 3 chunks
        if (args.functionName === 'chunkAddress') {
          const [i] = (args.args ?? []) as [bigint]
          return [CHUNK_0, CHUNK_1, CHUNK_0][Number(i)] as Address
        }
        throw new Error(`unexpected ${args.functionName}`)
      },
      async getCode(args) {
        chunksRead += 1
        return code.get(args.address.toLowerCase())
      },
    }
    // cap 15: chunk 0 (10, ok) → chunk 1 (total 20 > 15, trips) → throw before chunk 2.
    await expect(readWeb3Bytes(`web3://${MANAGER}`, client, 15)).rejects.toBeInstanceOf(
      Web3ReadError,
    )
    expect(chunksRead).toBe(2) // the 3rd chunk was never read/allocated
  })
})

describe('fetchVerified web3:// transport (engine integration)', () => {
  it('reads on-chain bytes via the injected web3Reader and verifies the hash', async () => {
    const content = enc('verified on-chain bytes')
    const hash = hashContent(content)
    const client = makeClient([{ addr: CHUNK_0, content }])

    const res = await fetchVerified([`web3://${MANAGER}`], hash, {
      web3Reader: (uri) => readWeb3Bytes(uri, client),
    })

    expect(res.bytes).toEqual(content)
    expect(res.verification).toBe('matches-author')
    expect(res.mirrorUsed).toBe(`web3://${MANAGER}`)
  })

  it('reports a mismatch when the on-chain bytes do not match the claimed hash', async () => {
    const client = makeClient([{ addr: CHUNK_0, content: enc('actual bytes') }])
    const wrongHash = hashContent(enc('different bytes'))
    const res = await fetchVerified([`web3://${MANAGER}`], wrongHash, {
      web3Reader: (uri) => readWeb3Bytes(uri, client),
    })
    expect(res.verification).toBe('mismatch')
  })

  it('without a web3Reader, web3:// is a failed attempt and a later mirror wins', async () => {
    const content = enc('fallback')
    const hash = hashContent(content)
    const fetchImpl: typeof fetch = async () =>
      new Response(content, { status: 200, headers: { 'content-length': String(content.length) } })
    const res = await fetchVerified([`web3://${MANAGER}`, 'https://ok.example/f'], hash, {
      fetchImpl,
    })
    expect(res.mirrorUsed).toBe('https://ok.example/f')
    expect(res.attempts[0]?.scheme).toBe('web3')
  })
})

describe('readWeb3Bytes entry validation + cancellation (reviews r3740521402 / r3740521400)', () => {
  it('rejects non-finite/non-positive maxBytes at the public entry', async () => {
    const { readWeb3Bytes } = await import('../src/mirror/web3.js')
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
      await expect(
        readWeb3Bytes(
          `web3://0x${'aa'.repeat(20)}`,
          { readContract: async () => 0n, getCode: async () => '0x' } as never,
          { maxBytes: bad },
        ),
        String(bad),
      ).rejects.toThrow(RangeError)
    }
  })

  it('an aborted signal stops the chunk walk between RPCs', async () => {
    const { readWeb3Bytes } = await import('../src/mirror/web3.js')
    const controller = new AbortController()
    let chunkReads = 0
    const client = {
      readContract: async (a: { functionName: string }) => {
        if (a.functionName === 'chunkCount') return 100n
        chunkReads += 1
        if (chunkReads === 1) controller.abort() // abort mid-walk
        return `0x${'bb'.repeat(20)}`
      },
      getCode: async () => `0x00${'cc'.repeat(4)}`,
    } as never
    const err = await readWeb3Bytes(`web3://0x${'aa'.repeat(20)}`, client, {
      signal: controller.signal,
    }).catch((e) => e)
    expect((err as Error).name).toBe('AbortError')
    expect(chunkReads).toBeLessThanOrEqual(2) // stopped promptly, not 100 chunks
  })
})

describe('second cancellation point inside the chunk iteration (review r3740584997)', () => {
  it('an abort while chunkAddress is pending prevents the getCode call', async () => {
    const { readWeb3Bytes } = await import('../src/mirror/web3.js')
    const controller = new AbortController()
    let codeReads = 0
    const client = {
      readContract: async (a: { functionName: string }) => {
        if (a.functionName === 'chunkCount') return 3n
        controller.abort() // abort DURING chunkAddress
        return `0x${'bb'.repeat(20)}`
      },
      getCode: async () => {
        codeReads += 1
        return `0x00${'cc'.repeat(4)}`
      },
    } as never
    const err = await readWeb3Bytes(`web3://0x${'aa'.repeat(20)}`, client, {
      signal: controller.signal,
    }).catch((e) => e)
    expect((err as Error).name).toBe('AbortError')
    expect(codeReads).toBe(0) // getCode never started after the abort
  })
})

/**
 * Router parity for which `web3://` mirrors are read on this chain (contracts#74, merged at
 * contracts main 2dcf2ee: `EFSRouter._web3UriServesLocally`). Each block names the
 * `EFSRouter.test.ts` case it mirrors. The router keeps a path/query or other-chain mirror
 * as a redirect fallback; the SDK's v1 choice is to skip it (never read the address's code)
 * and report the skip, so an older same-chain store or a later transport serves instead.
 */
describe('classifyWeb3Uri (EFSRouter._web3UriServesLocally parity, contracts#74)', () => {
  const CHAIN = 31337 // hardhat, the router suite's chain
  const SITE = '0x00000000000000000000000000000000000000Ea'
  const kind = (uri: string, chainId: number | undefined = CHAIN) => {
    const t = classifyWeb3Uri(uri, chainId)
    return t.local ? 'local' : (t.notLocal as string)
  }

  // EFSRouter.test.ts: "Should redirect a same-chain web3:// mirror that names a path, not
  // serve the target's bytecode"
  it('a path or query on a same-chain target is not read; the store itself, with one trailing slash, is', () => {
    for (const uri of [
      `web3://${SITE}/logo.png`,
      `web3://${SITE}:${CHAIN}/logo.png`,
      `web3://${SITE}?x=1`,
    ]) {
      expect(kind(uri), uri).toBe('path-or-query')
      expect(classifyWeb3Uri(uri, CHAIN).sameChain, uri).toBe(true)
    }
    for (const uri of [`web3://${SITE}`, `web3://${SITE}/`, `web3://${SITE}:${CHAIN}/`]) {
      expect(kind(uri), uri).toBe('local')
    }
  })

  // "Should serve a web3:// mirror on-chain when its :chainId suffix matches block.chainid"
  it("this chain's own id is the same as no suffix", () => {
    expect(kind(`web3://${SITE}:${CHAIN}`)).toBe('local')
    expect(kind(`web3://${SITE}:0${CHAIN}`)).toBe('local') // leading zero: the same number
  })

  // "Should redirect a cross-chain web3:// mirror (:chainId != block.chainid)" and
  // "Should redirect (not revert) on an absurdly long :chainId suffix — overflow guard"
  it('another chain, or an id above uint64, is another chain', () => {
    expect(kind(`web3://${SITE}:1`)).toBe('other-chain')
    expect(kind(`web3://${SITE}:${'9'.repeat(100)}`)).toBe('other-chain')
    expect(kind(`web3://${SITE}:18446744073709551616`)).toBe('other-chain') // 2^64
    expect(classifyWeb3Uri(`web3://${SITE}:1`, CHAIN).sameChain).toBe(false)
  })

  // "Should skip a dead same-chain target that names a path, and serve a lower mirror": the
  // cross-chain path mirror there is another chain first (the router redirects it whole).
  it('a path on another chain is another chain', () => {
    expect(kind(`web3://${SITE}:1/logo.png`)).toBe('other-chain')
  })

  // "Should read the store itself when other bytes trail its address (ADR-0058 decision 5)"
  it('other trailing bytes, a lone ? and a colon with no digits stay local; two slashes are a path', () => {
    for (const uri of [
      `web3://${SITE}ab`,
      `web3://${SITE}:abc`,
      `web3://${SITE}#f`,
      `web3://${SITE}?`,
      `web3://${SITE}:${CHAIN}?`,
      `web3://${SITE}:`,
      `web3://${SITE}:/logo.png`, // ":" with no digit is malformed: local, path or not
    ]) {
      expect(kind(uri), uri).toBe('local')
    }
    expect(kind(`web3://${SITE}//`)).toBe('path-or-query')
  })

  // "Should redirect a path without 0x, and skip a bare address without 0x as malformed"
  it('a path without 0x is a path; a bare address without 0x is still read (a deliberate difference)', () => {
    const hex = SITE.slice(2)
    expect(kind(`web3://${hex}/a`)).toBe('path-or-query')
    // The router refuses any URI under 49 bytes as malformed; parseWeb3Uri has always
    // read this form, so the SDK keeps reading it.
    expect(kind(`web3://${hex}`)).toBe('local')
    expect(kind(`web3://${hex}/`)).toBe('local')
  })

  it('a path or query of one non-ASCII character is still a path or query', () => {
    expect(kind(`web3://${SITE}/é`)).toBe('path-or-query')
    expect(kind(`web3://${SITE}?é`)).toBe('path-or-query')
  })

  it('with no chain to compare, any chain suffix is another chain', () => {
    // (Called directly: `kind`'s default parameter would turn `undefined` into CHAIN.)
    expect(classifyWeb3Uri(`web3://${SITE}:${CHAIN}`, undefined).notLocal).toBe('other-chain')
    expect(classifyWeb3Uri(`web3://${SITE}`, undefined).local).toBe(true)
    expect(classifyWeb3Uri(`web3://${SITE}/logo.png`, undefined).notLocal).toBe('path-or-query')
  })

  it('an uppercase scheme is read: a deliberate difference (the router matches web3:// exactly)', () => {
    expect(kind(`WEB3://${SITE}`)).toBe('local')
    expect(kind(`Web3://${SITE}/logo.png`)).toBe('path-or-query')
  })

  it('refuses a chainId that is not a non-negative safe integer', () => {
    for (const bad of [1.5, Number.NaN, -1, 2 ** 53]) {
      expect(() => classifyWeb3Uri(`web3://${SITE}:1`, bad), String(bad)).toThrow(RangeError)
    }
  })

  it('a malformed address still throws Web3ReadError, as parseWeb3Uri does', () => {
    expect(() => classifyWeb3Uri('web3://0x1234/logo.png', CHAIN)).toThrow(Web3ReadError)
  })
})

describe('readWeb3Bytes never reads a mirror the router would not serve from its code', () => {
  const CHAIN = 31337
  /** A client that counts every RPC, so a skipped mirror can be shown to cost none. */
  function counting(content: Uint8Array) {
    const calls: string[] = []
    const inner = makeClient([{ addr: CHUNK_0, content }])
    const client: Web3ReadClient = {
      readContract(args) {
        calls.push(args.functionName)
        return inner.readContract(args)
      },
      getCode(args) {
        calls.push('getCode')
        return inner.getCode(args)
      },
    }
    return { client, calls }
  }

  it('a path, a query or another chain throws Web3MirrorSkippedError before any RPC', async () => {
    const { client, calls } = counting(enc('store bytes'))
    for (const [uri, skip] of [
      [`web3://${MANAGER}/logo.png`, 'path-or-query'],
      [`web3://${MANAGER}?x=1`, 'path-or-query'],
      [`web3://${MANAGER}:1`, 'other-chain'],
    ] as const) {
      const err = await readWeb3Bytes(uri, client, { chainId: CHAIN }).catch((e) => e)
      expect(err, uri).toBeInstanceOf(Web3MirrorSkippedError)
      expect(err, uri).toBeInstanceOf(Web3ReadError) // existing Web3ReadError handlers still match
      expect((err as Web3MirrorSkippedError).skip, uri).toBe(skip)
      expect((err as Error).message, uri).toMatch(/^web3:\/\/ mirror skipped: /)
    }
    expect(calls).toEqual([])
  })

  it("the bare address and this chain's own id are still read", async () => {
    const content = enc('store bytes')
    for (const uri of [`web3://${MANAGER}`, `web3://${MANAGER}:${CHAIN}`, `web3://${MANAGER}/`]) {
      const { client } = counting(content)
      expect(await readWeb3Bytes(uri, client, { chainId: CHAIN }), uri).toEqual(content)
    }
  })

  it('null opts are still accepted', async () => {
    const content = enc('store bytes')
    const { client } = counting(content)
    expect(await readWeb3Bytes(`web3://${MANAGER}`, client, null as never)).toEqual(content)
  })

  it('without a chainId, a chain suffix is skipped rather than read on an unknown chain', async () => {
    const { client, calls } = counting(enc('store bytes'))
    const err = await readWeb3Bytes(`web3://${MANAGER}:${CHAIN}`, client).catch((e) => e)
    expect(err).toBeInstanceOf(Web3MirrorSkippedError)
    expect((err as Error).message).toMatch(/no chainId/)
    expect(calls).toEqual([])
  })
})

describe('fetchVerified reports a skipped web3:// mirror as skipped (contracts#74 parity)', () => {
  const CHAIN = 31337
  const content = enc('local store bytes')
  const hash = hashContent(content)
  const reader = (client: Web3ReadClient) => (uri: string, o?: { maxBytes?: number }) =>
    readWeb3Bytes(uri, client, { chainId: CHAIN, ...(o?.maxBytes ? { maxBytes: o.maxBytes } : {}) })

  // EFSRouter.test.ts: "Should serve an older same-chain store before a newer cross-chain
  // web3:// mirror". The SDK gets mirrors oldest-first, so the cross-chain one is put first
  // here: the skip, not the order, is what lets the same-chain store serve.
  it('a cross-chain or path mirror is skipped and a same-chain store serves', async () => {
    for (const notLocal of [`web3://${MANAGER}:1`, `web3://${MANAGER}/logo.png`]) {
      const client = makeClient([{ addr: CHUNK_0, content }])
      const res = await fetchVerified([notLocal, `web3://${MANAGER}`], hash, {
        web3Reader: reader(client),
      })
      expect(res.mirrorUsed, notLocal).toBe(`web3://${MANAGER}`)
      expect(res.verification, notLocal).toBe('matches-author')
      expect(res.attempts, notLocal).toHaveLength(1)
      expect(res.attempts[0]?.skipped, notLocal).toBe(true)
      expect(res.attempts[0]?.scheme, notLocal).toBe('web3')
      expect(res.attempts[0]?.reason, notLocal).toMatch(/^web3:\/\/ mirror skipped: /)
      expect(res.attempts[0]?.reason, notLocal).not.toMatch(/mismatch/)
    }
  })

  it('when only skipped mirrors remain, the read fails with every skip in the log, never a mismatch', async () => {
    const client = makeClient([{ addr: CHUNK_0, content }])
    const err = await fetchVerified([`web3://${MANAGER}:1`, `web3://${MANAGER}?x=1`], hash, {
      web3Reader: reader(client),
    }).catch((e) => e)
    expect(err).toBeInstanceOf(AllMirrorsFailedError)
    const attempts = (err as AllMirrorsFailedError).attempts
    expect(attempts.map((a) => a.skipped)).toEqual([true, true])
    expect(attempts.every((a) => !/mismatch/.test(a.reason))).toBe(true)
  })

  it('a later transport serves after a skipped web3:// mirror', async () => {
    const client = makeClient([{ addr: CHUNK_0, content: enc('target bytecode, not the file') }])
    const fetchImpl: typeof fetch = async () =>
      new Response(content, { status: 200, headers: { 'content-length': String(content.length) } })
    const res = await fetchVerified([`web3://${MANAGER}/logo.png`, 'https://ok.example/f'], hash, {
      web3Reader: reader(client),
      fetchImpl,
    })
    expect(res.mirrorUsed).toBe('https://ok.example/f')
    expect(res.attempts[0]?.skipped).toBe(true)
  })

  // EFSRouter.test.ts: "Should fall through a dead (no-code) same-chain web3:// mirror to a
  // good ipfs:// mirror, not 500". The SDK tries the dead store and logs the failure (it
  // is a read, not a skip); a later mirror serves.
  it('a dead same-chain store fails over to a later mirror, logged as a failure', async () => {
    const DEAD = '0x00000000000000000000000000000000000dead1' as Address
    const fetchImpl: typeof fetch = async () =>
      new Response(content, { status: 200, headers: { 'content-length': String(content.length) } })
    const client: Web3ReadClient = {
      async readContract() {
        // A call to an address with no code returns no data.
        throw new ContractFunctionZeroDataError({ functionName: 'chunkCount' })
      },
      async getCode() {
        return undefined
      },
    }
    const res = await fetchVerified([`web3://${DEAD}`, 'https://ok.example/f'], hash, {
      web3Reader: reader(client),
      fetchImpl,
    })
    expect(res.mirrorUsed).toBe('https://ok.example/f')
    expect(res.attempts[0]?.reason).toMatch(/has no code/)
    expect(res.attempts[0]?.skipped).toBeUndefined()
  })

  it('a skip from another copy of the SDK (same error name) is still marked skipped', async () => {
    const foreign = Object.assign(new Error('web3:// mirror skipped: elsewhere'), {
      name: 'Web3MirrorSkippedError',
    })
    const res = await fetchVerified(
      [`web3://${MANAGER}/x`, `data:text/plain;base64,${Buffer.from(content).toString('base64')}`],
      hash,
      {
        web3Reader: async () => {
          throw foreign
        },
      },
    )
    expect(res.attempts[0]?.skipped).toBe(true)
  })

  it('an ordinary failed web3:// read is not marked skipped', async () => {
    const res = await fetchVerified(
      [`web3://${MANAGER}`, `data:text/plain;base64,${Buffer.from(content).toString('base64')}`],
      hash,
      { web3Reader: reader(makeClient([])) }, // zero chunks: a real failure
    )
    expect(res.attempts[0]?.skipped).toBeUndefined()
  })
})
