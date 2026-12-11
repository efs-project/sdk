// ADR-0025: the write check and the reader agree on which mirrors the SDK can
// follow. Each vector pins the expected answer, then checks it three ways: the
// shared decision (mirrorNotFollowedReason), the write plan builder, and a real
// read through fetchVerified + readWeb3Bytes. A refused mirror must make no
// network or chain call at read time; a followed one must reach its transport.
import type { Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import type { EfsSchemaUIDs } from '../src/chain/deployments.js'
import { hashContent } from '../src/content/hash.js'
import { MirrorsNotFollowed, isDefiniteSendRefusal } from '../src/errors.js'
import {
  AllMirrorsFailedError,
  fetchVerified,
  mirrorNotFollowedReason,
} from '../src/mirror/fetch.js'
import { type Web3ReadClient, readWeb3Bytes } from '../src/mirror/web3.js'
import { checkMirrorsFollowed } from '../src/writes/edge.js'
import { buildFileWriteGraph } from '../src/writes/graph.js'

const CHAIN = 31337
const STORE = '0x00000000000000000000000000000000000057a1'
const CID = 'QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d'
const uid = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex
const SCHEMAS: EfsSchemaUIDs = {
  anchor: uid(0xa),
  property: uid(0xb),
  data: uid(0xc),
  pin: uid(0xd),
  tag: uid(0xe),
  mirror: uid(0xf),
  list: uid(0x10),
  listEntry: uid(0x11),
  redirect: uid(0x12),
}
const BYTES = new Uint8Array([1, 2, 3])

// [uri, refused, where the vector comes from]
const VECTORS: [string, boolean, string][] = [
  [`web3://${STORE}`, false, 'bare same-chain store'],
  [`web3://${STORE}/`, false, 'EFSRouter.test.ts: lone trailing slash'],
  [`web3://${STORE}?`, false, 'router: lone query mark'],
  [`web3://${STORE}:`, false, 'router code comment: colon without digits'],
  [`web3://${STORE}:${CHAIN}`, false, 'router: same chain'],
  [`web3://${STORE}/logo.png`, true, 'EFSRouter.test.ts: path mirror'],
  [`web3://${STORE}?x=1`, true, 'router: query'],
  [`web3://${STORE}:1`, true, 'EFSRouter.test.ts: cross-chain'],
  [`web3://${STORE}:${CHAIN}/logo.png`, true, 'router: same chain with a path'],
  [`ipfs://${CID}`, false, 'ipfs, default gateways'],
  ['ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', false, 'arweave, default gateways'],
  ['https://example.com/file.bin', false, 'https'],
  ['http://example.com/file.bin', false, 'http, read with allowInsecureHttp'],
  [`bzz://${'a'.repeat(64)}/`, false, 'bzz, read with a Swarm gateway'],
  [`magnet:?xt=urn:btih:${'c'.repeat(40)}`, true, 'magnet: no HTTP resolution path in this SDK'],
  ['myproto://anything', true, 'custom scheme: no transport in this SDK'],
]

function build(uri: string, opts: { chainId?: number; allow?: boolean } = {}) {
  return buildFileWriteGraph({
    path: '/docs/f.bin',
    content: { kind: 'bytes', bytes: BYTES },
    mirrors: [{ uri, transportDefinition: uid(0x200) }],
    ...(opts.chainId !== undefined ? { chainId: opts.chainId } : {}),
    ...(opts.allow ? { allowUnfollowedMirrors: true } : {}),
    contentHash: hashContent(BYTES),
    size: 3n,
    schemas: SCHEMAS,
    parentAnchorUID: uid(0x100),
    fileName: 'f.bin',
  })
}

async function readOnce(
  uri: string,
): Promise<{ fetched: number; chainCalls: number; err: unknown }> {
  let fetched = 0
  let chainCalls = 0
  const client: Web3ReadClient = {
    async readContract() {
      chainCalls++
      throw new Error('mock chain: no store here')
    },
    async getCode() {
      chainCalls++
      return '0x'
    },
  }
  const err = await fetchVerified([uri], hashContent(BYTES), {
    fetchImpl: (async () => {
      fetched++
      return new Response('nope', { status: 404 })
    }) as typeof fetch,
    allowInsecureHttp: true,
    swarmGateways: ['https://bee.example'],
    web3Reader: (u, o) => readWeb3Bytes(u, client, { ...o, chainId: CHAIN }),
  }).then(
    () => undefined,
    (e: unknown) => e,
  )
  return { fetched, chainCalls, err }
}

describe('which mirrors the SDK follows: the write check agrees with the reader (ADR-0025)', () => {
  for (const [uri, refused, source] of VECTORS) {
    it(`${refused ? 'refuses' : 'follows'} ${uri.slice(0, 40)} (${source})`, async () => {
      expect(mirrorNotFollowedReason(uri, CHAIN) !== undefined).toBe(refused)
      if (refused) {
        expect(() => build(uri, { chainId: CHAIN })).toThrowError(MirrorsNotFollowed)
        expect(() => build(uri, { chainId: CHAIN, allow: true })).not.toThrow()
      } else {
        expect(() => build(uri, { chainId: CHAIN })).not.toThrow()
      }
      const { fetched, chainCalls, err } = await readOnce(uri)
      expect(err).toBeInstanceOf(AllMirrorsFailedError) // nothing serves in this harness
      if (refused) {
        expect(fetched + chainCalls).toBe(0) // the read never tried it
      } else {
        expect(fetched + chainCalls).toBeGreaterThan(0) // the read reached its transport
      }
    })
  }
})

describe('checkMirrorsFollowed', () => {
  it('refuses with a typed error naming every mirror, and that refusal is definite (nothing sent)', () => {
    const err = (() => {
      try {
        checkMirrorsFollowed(['myproto://x', `web3://${STORE}:1`], CHAIN, false, 'EFS write')
      } catch (e) {
        return e
      }
    })() as MirrorsNotFollowed
    expect(err).toBeInstanceOf(MirrorsNotFollowed)
    expect(err.mirrors.map((m) => m.uri)).toEqual(['myproto://x', `web3://${STORE}:1`])
    expect(err.mirrors[0]?.reason).toMatch(/unrecognized scheme/)
    expect(err.mirrors[1]?.reason).toMatch(/names another chain than 31337/)
    expect(isDefiniteSendRefusal(err)).toBe(true)
    // Names the one option, and says the file may still be served elsewhere (PM).
    expect(err.message).toContain('allowUnfollowedMirrors: true')
    expect(err.message).toMatch(/router or another reader may still serve/)
  })

  it('a bad chainId is a typed InvalidArgument, also from the builder', () => {
    expect(() => checkMirrorsFollowed([`ipfs://${CID}`], 1.5, false, 'EFS write')).toThrowError(
      expect.objectContaining({ code: 'InvalidArgument' }),
    )
    expect(() => build(`web3://${STORE}`, { chainId: -1 })).toThrowError(
      expect.objectContaining({ code: 'InvalidArgument' }),
    )
  })

  it('a data: mirror is followed', () => {
    expect(mirrorNotFollowedReason('data:text/plain,hi', CHAIN)).toBeUndefined()
  })

  it('a long refused URI is summarized in uri, reason and message, never copied whole', () => {
    const tail = 'ghijklmnop-'.repeat(80) // well past summarizeUri's cut; no hex runs
    const uri = `myproto://host/${tail}`
    const err = (() => {
      try {
        build(uri, { chainId: CHAIN })
      } catch (e) {
        return e
      }
    })() as MirrorsNotFollowed
    expect(err).toBeInstanceOf(MirrorsNotFollowed)
    expect(JSON.stringify(err.mirrors)).not.toContain(tail)
    expect(err.message).not.toContain(tail)
  })
})
