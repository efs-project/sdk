/**
 * Standalone MIRROR write primitive — the pure plan builder (`buildMirrorPlan`),
 * the transport-anchor resolver (`resolveMirrorTransport`), and the namespace verbs
 * (`makeMirrorsNs`) over mock clients. No live chain.
 *
 * Verifies: `add` with an explicit transport, `add` with a scheme-derived transport
 * (deployment map + /transports/<scheme> path fallback), the transport-not-found
 * error, `remove` revoking the right UID under the MIRROR schema, and the lens-scoped
 * `list`.
 */

import {
  type Address,
  type Hex,
  type Log,
  type TransactionReceipt,
  encodeAbiParameters,
  encodeEventTopics,
} from 'viem'
import { describe, expect, it } from 'vitest'
import type { EfsDeployment, EfsSchemaUIDs } from '../src/chain/deployments.js'
import { attestedEventAbi } from '../src/eas/abi.js'
import { SchemaEncoder } from '../src/eas/schema-encoder.js'
import { EFS_SCHEMA_FIELDS } from '../src/eas/schemas.js'
import { EasSendUnknown, MirrorsNotFollowed } from '../src/errors.js'
import { EfsError, LensRequired } from '../src/errors.js'
import { identity, lens } from '../src/lenses/resolve.js'
import type { EdgeSubmitContext } from '../src/writes/edge-submit.js'
import { EDGE_REF, buildMirrorPlan, validateMirrorUri } from '../src/writes/edge.js'
import { makeMirrorsNs, resolveMirrorTransport } from '../src/writes/mirrors.js'

const uid = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex
const addr = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}` as Address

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

const EAS = addr(0xea51)
const INDEXER_ADDR = addr(0x1dc5)
const INDEXER = addr(0x1de7)
const FILE_VIEW = addr(0x202)
const ATTESTER = addr(0xacc01)

const IPFS_TRANSPORT = uid(0x7191)
const WEB3_TRANSPORT = uid(0x7193)
const ARWEAVE_TRANSPORT = uid(0x7195)

const deployment: EfsDeployment = {
  chainId: 11155111,
  schemas: SCHEMAS,
  contracts: {
    eas: EAS,
    schemaRegistry: addr(0x5c),
    indexer: INDEXER,
    router: addr(0x201),
    fileView: FILE_VIEW,
    edgeResolver: addr(0xed6e),
    mirrorResolver: addr(0x203),
    listResolver: addr(0x204),
    listEntryResolver: addr(0x205),
    listReader: addr(0x206),
    aliasResolver: addr(0x207),
    systemAccount: addr(0x208),
  },
  transports: { ipfs: IPFS_TRANSPORT, web3: WEB3_TRANSPORT, arweave: ARWEAVE_TRANSPORT },
}

const mirrorEnc = new SchemaEncoder(EFS_SCHEMA_FIELDS.mirror)

// ── Pure builder ─────────────────────────────────────────────────────────────────

describe('buildMirrorPlan', () => {
  const DATA = uid(0x900)

  it('emits one MIRROR (refUID = DATA, data = (transport, uri)) — single-layer', () => {
    const plan = buildMirrorPlan(
      SCHEMAS,
      DATA,
      IPFS_TRANSPORT,
      'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
    )
    expect(plan.attestations).toHaveLength(1)
    const m = plan.attestations[0]
    expect(m?.kind).toBe('MIRROR')
    expect(m?.ref).toBe(EDGE_REF.MIRROR)
    expect(m?.layer).toBe(1)
    expect(m?.schema).toBe(SCHEMAS.mirror)
    expect(m?.revocable).toBe(true) // MirrorResolver requires revocable
    expect(m?.refUID).toBe(DATA) // DATA rides in refUID (concrete)
    expect(m?.dataRefs).toEqual([]) // no fresh siblings
    // data = (transportDefinition, uri) — the exact encoder shape graph.ts emits
    expect(m?.data).toBe(
      mirrorEnc.encodeData([
        IPFS_TRANSPORT,
        'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      ]),
    )
  })
})

// ── Mock chain for the submit path ───────────────────────────────────────────────

function attestedLog(schema: Hex, mintedUID: Hex, logIndex: number): Log {
  const topics = encodeEventTopics({
    abi: attestedEventAbi,
    eventName: 'Attested',
    args: {
      recipient: '0x0000000000000000000000000000000000000000',
      attester: ATTESTER,
      schemaUID: schema,
    },
  })
  const data = encodeAbiParameters([{ name: 'uid', type: 'bytes32' }], [mintedUID])
  return {
    address: EAS,
    topics: topics as [Hex, ...Hex[]],
    data,
    blockNumber: 1n,
    blockHash: uid(0xbbbb),
    logIndex,
    transactionHash: uid(0x7777),
    transactionIndex: 0,
    removed: false,
  } as Log
}

function makeSubmitCtx(): {
  ctx: EdgeSubmitContext
  calls: { schema: Hex; data: { refUID: Hex; data: Hex; revocable: boolean }[] }[][]
} {
  let globalIndex = 0
  let callIndex = 0
  const receipts = new Map<Hex, TransactionReceipt>()
  const calls: {
    schema: Hex
    data: { refUID: Hex; data: Hex; revocable: boolean }[]
  }[][] = []
  const walletClient = {
    async writeContract(args: {
      args: readonly [
        readonly { schema: Hex; data: readonly { refUID: Hex; data: Hex; revocable: boolean }[] }[],
      ]
    }) {
      callIndex += 1
      const txHash = uid(callIndex)
      const layer = args.args[0].map((r) => ({ schema: r.schema, data: [...r.data] }))
      calls.push(layer)
      const entries: { schema: Hex }[] = []
      for (const r of args.args[0]) for (const _ of r.data) entries.push({ schema: r.schema })
      const logs = entries.map((e, i) => attestedLog(e.schema, uid(0xd000 + globalIndex + i), i))
      globalIndex += entries.length
      receipts.set(txHash, {
        transactionHash: txHash,
        status: 'success',
        logs,
      } as unknown as TransactionReceipt)
      return txHash
    },
  }
  const TRANSPORTS_ROOT = uid(0x2b)
  const publicClient = {
    // The boundary transport gate's reads: /transports resolves to a fixed root
    // and every transport anchor in this harness hangs directly under it.
    async readContract(a: { functionName: string }) {
      if (a.functionName === 'rootAnchorUID') return uid(0x1)
      if (a.functionName === 'resolvePath') return TRANSPORTS_ROOT
      if (a.functionName === 'getAttestation') {
        return {
          schema: SCHEMAS.anchor,
          refUID: TRANSPORTS_ROOT,
          data: encodeAbiParameters([{ type: 'string' }, { type: 'bytes32' }], ['ipfs', uid(0)]),
        }
      }
      throw new Error(`mirrors submit-ctx mock: unexpected ${a.functionName}`)
    },
    async waitForTransactionReceipt({ hash }: { hash: Hex }) {
      const r = receipts.get(hash)
      if (!r) throw new Error(`no receipt for ${hash}`)
      return r
    },
  }
  return {
    calls,
    ctx: {
      walletClient: walletClient as unknown as EdgeSubmitContext['walletClient'],
      publicClient: publicClient as unknown as EdgeSubmitContext['publicClient'],
      easAddress: EAS,
      indexerAddress: INDEXER_ADDR,
      chainId: 11155111,
      attester: ATTESTER,
      account: ATTESTER,
    },
  }
}

function makeReadClient(handler: (fn: string, args: readonly unknown[]) => unknown): {
  readContract(a: { functionName: string; args?: readonly unknown[] }): Promise<unknown>
} {
  return {
    async readContract(a: { functionName: string; args?: readonly unknown[] }) {
      return handler(a.functionName, a.args ?? [])
    },
  }
}

// ── resolveMirrorTransport ─────────────────────────────────────────────────────────

describe('resolveMirrorTransport', () => {
  it('rejects an empty/blank URI with InvalidArgument even with an explicit transport', async () => {
    // An explicit transport must NOT smuggle an empty URI into the MIRROR plan — that would
    // make the caller sign a tx MirrorResolver can only revert. Same preflight as fs.write.
    const err = await resolveMirrorTransport(
      makeReadClient(() => {
        throw new Error('should not read — rejected before any resolution')
      }) as never,
      deployment,
      '',
      uid(0xe5b1), // explicit transport present
    ).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
  })

  it('never echoes a secret when WRAPPING a parser failure (r3742930210)', () => {
    // UnsupportedUriError already redacts, but the outer wrapper rebuilt the
    // message from the RAW uri, reintroducing the secret one layer up. Four
    // wrapper sites had this shape, not just the one reported.
    const cred = 'https://alice:hunter2@example.com/file'
    const err = (() => {
      try {
        validateMirrorUri(cred, 'EFS write')
      } catch (e) {
        return e as Error
      }
      throw new Error('expected rejection')
    })()
    expect(err.message).not.toContain('hunter2')
    expect(err.message).not.toContain('alice')
    expect(err.message).toContain('<credentials redacted>')

    // The same wrapper carries `data:` payloads. A malformed one must not copy
    // its inline body into the error either.
    const secret = 'SUPERSECRETPAYLOAD'.repeat(40)
    const badData = `data:text/plain;base64,${secret}%%%`
    const dataErr = (() => {
      try {
        validateMirrorUri(badData, 'EFS write')
      } catch (e) {
        return e as Error
      }
      return undefined
    })()
    if (dataErr !== undefined) expect(dataErr.message).not.toContain(secret)
  })

  it('rejects a whitespace-padded URI instead of minting it as "custom" (r3742636237)', async () => {
    // The scheme regex is ANCHORED, so a leading space makes a known scheme
    // invisible: `" https://…"` falls out of the known-scheme branch, mints as
    // a custom transport, and then resolveTransport rejects the unchanged
    // string at read time — an only-mirror that can never be read. Rejected
    // rather than trimmed: the chain stores the URI verbatim, so trimming would
    // mint a locator the caller never wrote.
    for (const padded of [' https://cdn.example/file', 'ipfs://bafytest\n', '\tar://x']) {
      const err = await resolveMirrorTransport(
        makeReadClient(() => {
          throw new Error('should not read — rejected before any resolution')
        }) as never,
        deployment,
        padded,
        uid(0xe5b1), // explicit transport present — must not smuggle it through
      ).catch((e) => e)
      expect((err as { code?: string }).code).toBe('InvalidArgument')
      expect(String((err as Error).message)).toMatch(/leading or trailing whitespace/)
    }
  })

  it('rejects a locator whose scheme is only NEARLY valid, explicit anchor or not (r3742660066)', async () => {
    // `"https ://…"` has no surrounding whitespace, so the trim guard misses it,
    // and the space before the colon means it parses as SCHEMELESS. With an
    // explicit anchor the transport lookup used to return before any scheme
    // check, so it minted as a "custom" transport and then failed to parse at
    // read time. The anchor names the transport; it cannot supply a scheme.
    for (const anchor of [uid(0xe5b1), undefined]) {
      const err = await resolveMirrorTransport(
        makeReadClient(() => uid(0)) as never,
        deployment,
        'https ://cdn.example/file',
        anchor,
      ).catch((e) => e)
      expect((err as { code?: string }).code).toBe('MissingTransport')
      expect(String((err as Error).message)).toMatch(/no 'scheme:' prefix/)
    }
  })

  it('does NOT spill inline data: payloads into validation errors (r3742660068)', async () => {
    // A data: mirror carries its content INLINE and this check runs before the
    // length cap, so interpolating the raw URI would put up to 8 KiB of file
    // content into an error that applications routinely ship to logs.
    const secret = 'SUPERSECRETPAYLOAD'.repeat(50)
    const err = await resolveMirrorTransport(
      makeReadClient(() => uid(0)) as never,
      deployment,
      ` data:text/plain;base64,${secret}`, // leading space → the whitespace branch
      uid(0xe5b1),
    ).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).not.toContain(secret)
    expect(String((err as Error).message)).toMatch(/chars elided/)
  })

  it('rejects a URI over the 8192-byte MirrorResolver limit (even with an explicit transport)', async () => {
    const huge = `ipfs://${'a'.repeat(8200)}` // > 8192 UTF-8 bytes
    const err = await resolveMirrorTransport(
      makeReadClient(() => {
        throw new Error('should not read — rejected before any resolution')
      }) as never,
      deployment,
      huge,
      uid(0xe5b1), // explicit transport present
    ).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/8192-byte limit/)
  })

  it('an explicit transport UID wins (scheme not consulted)', async () => {
    const out = await resolveMirrorTransport(
      makeReadClient(() => {
        throw new Error('should not read when transport is explicit')
      }) as never,
      deployment,
      'whatever://x',
      uid(0xe5b1),
    )
    expect(out).toBe(uid(0xe5b1))
  })

  it('derives from the deployment transports map by scheme (ipfs)', async () => {
    const out = await resolveMirrorTransport(
      makeReadClient(() => {
        throw new Error('should not read when the map has the scheme')
      }) as never,
      deployment,
      'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      undefined,
    )
    expect(out).toBe(IPFS_TRANSPORT)
  })

  it("normalizes ar:// to the 'arweave' transport key", async () => {
    const out = await resolveMirrorTransport(
      makeReadClient(() => {
        throw new Error('should not read when the map has arweave')
      }) as never,
      deployment,
      'ar://AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      undefined,
    )
    expect(out).toBe(ARWEAVE_TRANSPORT)
  })

  it('falls back to resolving /transports/<scheme> on-chain when the map lacks it', async () => {
    const HTTPS_ANCHOR = uid(0x7199)
    const segments: string[] = []
    const out = await resolveMirrorTransport(
      makeReadClient((fn, args) => {
        if (fn === 'rootAnchorUID') return uid(0x1)
        if (fn === 'resolvePath') {
          segments.push(args[1] as string)
          return HTTPS_ANCHOR // both /transports and https resolve
        }
        return uid(0)
      }) as never,
      deployment, // no `https` key in the map
      'https://example.com/x',
      undefined,
    )
    expect(out).toBe(HTTPS_ANCHOR)
    expect(segments).toEqual(['transports', 'https'])
  })

  it('a bzz:// mirror resolves the anchor named after the network, /transports/swarm (ADR-0021)', async () => {
    const SWARM_ANCHOR = uid(0x5a42)
    const segments: string[] = []
    const out = await resolveMirrorTransport(
      makeReadClient((fn, args) => {
        if (fn === 'rootAnchorUID') return uid(0x1)
        if (fn === 'resolvePath') {
          segments.push(args[1] as string)
          return SWARM_ANCHOR
        }
        return uid(0)
      }) as never,
      deployment,
      `bzz://${'ab'.repeat(32)}/`,
      undefined,
    )
    expect(out).toBe(SWARM_ANCHOR)
    expect(segments).toEqual(['transports', 'swarm'])
  })

  it('a node failure during the transport walk surfaces as itself, not MissingTransport', async () => {
    const nodeDown = Object.assign(new Error('upstream connect error'), { code: -32603 })
    const err = await resolveMirrorTransport(
      makeReadClient((fn) => {
        if (fn === 'rootAnchorUID') return uid(0x1)
        throw nodeDown
      }) as never,
      deployment,
      'ftp://nowhere',
      undefined,
    ).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('RpcError')
    expect((err as { cause?: unknown }).cause).toBe(nodeDown) // the real cause is kept
  })

  it('a WrongChain from the guarded client surfaces as itself, not MissingTransport', async () => {
    const wrong = new EfsError('wallet is on chain 1, deployment is 11155111', {
      code: 'WrongChain',
    })
    const err = await resolveMirrorTransport(
      makeReadClient(() => {
        throw wrong
      }) as never,
      deployment,
      'ftp://nowhere',
      undefined,
    ).catch((e: unknown) => e)
    expect(err).toBe(wrong)
  })

  it('throws MissingTransport when neither the map nor the on-chain anchor resolves', async () => {
    await expect(
      resolveMirrorTransport(
        makeReadClient((fn) => {
          if (fn === 'rootAnchorUID') return uid(0x1)
          if (fn === 'resolvePath') return uid(0) // ZERO → ParentNotFound in the walk
          return uid(0)
        }) as never,
        deployment,
        'ftp://nowhere',
        undefined,
      ),
    ).rejects.toMatchObject({ code: 'MissingTransport' })
  })

  it('throws MissingTransport for a URI with no scheme prefix', async () => {
    await expect(
      resolveMirrorTransport(
        makeReadClient(() => uid(0)) as never,
        deployment,
        'no-scheme-here',
        undefined,
      ),
    ).rejects.toMatchObject({ code: 'MissingTransport' })
  })
})

// ── mirrors namespace ──────────────────────────────────────────────────────────────

describe('buildMirrorPlan URI preflight (review r3741848624)', () => {
  const DATA = uid(0x900)

  it('REJECTS malformed known locators — the exported builder is public surface', () => {
    expect(() => buildMirrorPlan(SCHEMAS, DATA, IPFS_TRANSPORT, 'ipfs://!')).toThrowError(
      /not a valid ipfs: locator/,
    )
    expect(() => buildMirrorPlan(SCHEMAS, DATA, IPFS_TRANSPORT, 'web3://0x1234')).toThrowError(
      /not a valid web3: locator/,
    )
    expect(() => buildMirrorPlan(SCHEMAS, DATA, IPFS_TRANSPORT, '')).toThrowError(/empty/)
  })

  it('ACCEPTS a well-formed locator and a custom scheme (ADR-0056 escape hatch)', () => {
    expect(
      buildMirrorPlan(
        SCHEMAS,
        DATA,
        IPFS_TRANSPORT,
        'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      ).attestations,
    ).toHaveLength(1)
    expect(
      buildMirrorPlan(SCHEMAS, DATA, IPFS_TRANSPORT, 'ftps://legacy.example/f').attestations,
    ).toHaveLength(1)
  })
})

describe('makeMirrorsNs', () => {
  const DATA = uid(0x900)

  it('add (explicit transport) emits the MIRROR and submits (one signature)', async () => {
    const { ctx, calls } = makeSubmitCtx()
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient(() => {
        throw new Error('explicit transport should not read')
      }) as never,
      submitContext: () => ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0xfee),
    })
    const receipt = await mirrors.add(DATA, {
      uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      transport: uid(0xe5b1),
    })
    expect(receipt.signatureCount).toBe(1) // single layer → one popup
    expect(receipt.steps).toHaveLength(1)
    expect(calls).toHaveLength(1)
    const entry = calls[0]?.[0]?.data[0]
    expect(entry?.refUID).toBe(DATA)
    expect(entry?.revocable).toBe(true)
    expect(entry?.data).toBe(
      mirrorEnc.encodeData([uid(0xe5b1), 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d']),
    )
  })

  it('add publishes a mirror the SDK will not follow, and the receipt names it (ADR-0025 §6)', async () => {
    const STORE = '0x00000000000000000000000000000000000057a1'
    const mk = () => {
      const { ctx, calls } = makeSubmitCtx()
      const ns = makeMirrorsNs({
        getDeployment: () => deployment,
        publicClient: makeReadClient(() => {
          throw new Error('explicit transport should not read')
        }) as never,
        submitContext: () => ctx,
        attester: () => ATTESTER,
        revoke: async () => uid(0xfee),
      })
      return { ns, calls }
    }
    // A path mirror (EFSRouter.test.ts "path mirror"): sent, not refused, but named.
    const a = mk()
    const receipt = await a.ns.add(DATA, {
      uri: `web3://${STORE}/logo.png`,
      transport: uid(0xe5b1),
    })
    expect(a.calls).toHaveLength(1)
    expect(receipt.unfollowedMirrors).toEqual([
      { uri: `web3://${STORE}/logo.png`, reason: expect.stringMatching(/names a path or query/) },
    ])
    expect(receipt.sdkCannotReadBack).toBeUndefined() // add does not read the file's other mirrors (ADR-0025 §6)
    // A bare same-chain store: followed, no note.
    const b = mk()
    const plain = await b.ns.add(DATA, { uri: `web3://${STORE}`, transport: uid(0xe5b1) })
    expect(plain.unfollowedMirrors).toBeUndefined()
  })

  it('REFUSES an explicit transport outside /transports/ before broadcasting (r3741818438)', async () => {
    // mirrors.add takes `opts.transport` verbatim; the standalone plan is now
    // stamped so the boundary gate runs — an arbitrary/stale UID must not
    // reach MirrorResolver and pay for a reverted transaction.
    const { ctx, calls } = makeSubmitCtx()
    const orphan = uid(0xbad0)
    const orig = (ctx.publicClient as unknown as { readContract: (a: unknown) => Promise<unknown> })
      .readContract
    const gated = {
      ...ctx,
      publicClient: {
        ...ctx.publicClient,
        async readContract(a: { functionName: string }) {
          // A REAL anchor whose parent chain never reaches /transports.
          if (a.functionName === 'getAttestation') {
            return { schema: SCHEMAS.anchor, refUID: uid(0) }
          }
          return orig(a)
        },
      },
    } as typeof ctx
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient(() => uid(0)) as never,
      submitContext: () => gated,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const err = await mirrors
      .add(DATA, {
        uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
        transport: orphan,
      })
      .catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/not a descendant of \/transports\//)
    expect(calls).toHaveLength(0)
  })

  it('add (scheme-derived transport) resolves the anchor from the deployment map', async () => {
    const { ctx, calls } = makeSubmitCtx()
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient(() => {
        throw new Error('map hit should not read')
      }) as never,
      submitContext: () => ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0xfee),
    })
    await mirrors.add(DATA, { uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d' })
    const entry = calls[0]?.[0]?.data[0]
    expect(entry?.data).toBe(
      mirrorEnc.encodeData([
        IPFS_TRANSPORT,
        'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      ]),
    )
  })

  it('add throws MissingTransport when the scheme cannot be resolved (no chain revert)', async () => {
    const { ctx } = makeSubmitCtx()
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn) => {
        if (fn === 'rootAnchorUID') return uid(0x1)
        if (fn === 'resolvePath') return uid(0)
        return uid(0)
      }) as never,
      submitContext: () => ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0xfee),
    })
    await expect(mirrors.add(DATA, { uri: 'ftp://nope' })).rejects.toMatchObject({
      code: 'MissingTransport',
    })
  })

  it('add guards the live chain BEFORE the transport-resolution read (WrongChain, no read, no submit)', async () => {
    // The on-chain transport fallback (resolveMirrorTransport → /transports/<scheme>) FEEDS
    // the plan, so a drifted public client could resolve it on the wrong chain. The guard must
    // run BEFORE that read — a scheme NOT in the deployment map forces the on-chain fallback;
    // assert the read never fires and nothing submits.
    const { ctx, calls } = makeSubmitCtx()
    let readCalled = false
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient(() => {
        readCalled = true
        return uid(0)
      }) as never,
      submitContext: () => ({
        ...ctx,
        assertChain: async () => {
          throw Object.assign(new Error('wrong chain'), { code: 'WrongChain' })
        },
      }),
      attester: () => ATTESTER,
      revoke: async () => uid(0xfee),
    })
    const err = await mirrors.add(DATA, { uri: 'https://example.com/x' }).catch((e) => e)
    expect((err as { code?: string }).code).toBe('WrongChain')
    expect(readCalled).toBe(false) // transport-resolution read never ran
    expect(calls).toHaveLength(0) // nothing submitted
  })

  it('remove revokes the right UID under the MIRROR schema', async () => {
    let revokeCall: { schema: Hex; uid: Hex } | undefined
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient(() => uid(0)) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async (schema, u) => {
        revokeCall = { schema, uid: u }
        return uid(0xfee)
      },
    })
    const mirrorUID = uid(0xabc)
    const tx = await mirrors.remove(mirrorUID)
    expect(tx).toBe(uid(0xfee))
    expect(revokeCall).toEqual({ schema: SCHEMAS.mirror, uid: mirrorUID })
  })

  describe('remove keeps the file readable through the SDK (ADR-0025)', () => {
    const DATA_UID = uid(0xda7a)
    const M1 = uid(0x3141)
    const M2 = uid(0x3142)
    const IPFS = 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d'
    const PATH = `web3://0x${'57'.repeat(20)}/logo.png`
    const row = (u: Hex, uri: string) => ({
      uid: u,
      transportDefinition: uid(0xe5b1),
      uri,
      attester: ATTESTER,
      timestamp: 1n,
    })
    /** `rows` sit at physical slots: `slots[i]` (default i) out of `raw` (default
     * rows.length). getDataMirrors serves the window [start, start+len) of the raw
     * array, as FileView does. */
    const setup = (
      rows: ReturnType<typeof row>[],
      att: Record<string, unknown> = {
        schema: SCHEMAS.mirror,
        refUID: DATA_UID,
        attester: ATTESTER,
        revocationTime: 0n,
      },
      layout: {
        raw?: number
        slots?: number[]
        guarded?: boolean
        remover?: Address
        /** Make the revoke of this UID throw this error. */
        failRevoke?: { uid: Hex; err: Error }
      } = {},
    ) => {
      const revoked: Hex[] = []
      let reads = 0
      let guardedReads = 0
      const raw = layout.raw ?? rows.length
      const slotOf = (i: number) => layout.slots?.[i] ?? i
      const handler = (fn: string, args: readonly unknown[]) => {
        reads++
        if (fn === 'getAttestation') return att
        if (fn === 'getReferencingBySchemaAndAttesterCount') return BigInt(raw)
        if (fn === 'getDataMirrors') {
          const start = Number(args[2] as bigint)
          const len = Number(args[3] as bigint)
          return rows.filter((_, i) => slotOf(i) >= start && slotOf(i) < start + len)
        }
        throw new Error(`unexpected ${fn}`)
      }
      const base = makeSubmitCtx().ctx
      const ns = makeMirrorsNs({
        getDeployment: () => deployment,
        publicClient: makeReadClient(
          layout.guarded
            ? () => {
                throw new Error('the unguarded client must not be read')
              }
            : handler,
        ) as never,
        ...(layout.guarded
          ? {
              guardReadClient: (chainId: number) => {
                expect(chainId).toBe(deployment.chainId)
                return makeReadClient((fn, args) => {
                  guardedReads++
                  return handler(fn, args)
                }) as never
              },
            }
          : {}),
        submitContext: () => ({ ...base, attester: layout.remover ?? ATTESTER }),
        attester: () => ATTESTER,
        revoke: async (_schema, u) => {
          if (layout.failRevoke?.uid === u) throw layout.failRevoke.err
          revoked.push(u)
          return uid(0xfee)
        },
      })
      return {
        ns,
        revoked: () => revoked[revoked.length - 1],
        all: () => revoked,
        reads: () => reads,
        guardedReads: () => guardedReads,
      }
    }

    it('REFUSES removing the only followed mirror, before anything is sent', async () => {
      const t = setup([row(M1, IPFS), row(M2, PATH)])
      const err = await t.ns.remove(M1).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(MirrorsNotFollowed)
      expect((err as MirrorsNotFollowed).message).toMatch(/would leave .* no mirror on DATA/)
      expect((err as MirrorsNotFollowed).message).toMatch(
        /router or another reader may still serve/,
      )
      expect((err as MirrorsNotFollowed).mirrors.map((m) => m.uri)).toEqual([PATH])
      expect(t.revoked()).toBeUndefined()
    })

    it('REFUSES removing the very last mirror', async () => {
      const t = setup([row(M1, IPFS)])
      await expect(t.ns.remove(M1)).rejects.toThrowError(/it is the only active mirror/)
      expect(t.revoked()).toBeUndefined()
    })

    it('removes when another followed mirror remains', async () => {
      const t = setup([row(M1, IPFS), row(M2, `web3://0x${'57'.repeat(20)}`)])
      await t.ns.remove(M1)
      expect(t.revoked()).toBe(M1)
    })

    it('always removes a mirror the SDK never followed, even with no followed mirror left', async () => {
      // Removing it changes nothing a read can do: it was never followed.
      const t = setup([row(M2, PATH)])
      await t.ns.remove(M2)
      expect(t.revoked()).toBe(M2)
    })

    it('allowUnfollowedMirrors revokes anyway, with no gate reads', async () => {
      const t = setup([row(M1, IPFS)])
      await t.ns.remove(M1, { allowUnfollowedMirrors: true })
      expect(t.revoked()).toBe(M1)
      expect(t.reads()).toBe(0)
    })

    it('a read-only client gets WalletRequired before any gate read', async () => {
      let reads = 0
      const ns = makeMirrorsNs({
        getDeployment: () => deployment,
        publicClient: makeReadClient(() => {
          reads++
          return undefined
        }) as never,
        submitContext: () => {
          throw Object.assign(new Error('no wallet'), { code: 'WalletRequired' })
        },
        attester: () => undefined,
        revoke: async () => uid(0xfee),
      })
      const err = await ns.remove(M1).catch((e: unknown) => e)
      expect((err as { code?: string }).code).toBe('WalletRequired')
      expect(reads).toBe(0)
    })

    it('sequential removes on one client: the second sees the first as gone and refuses', async () => {
      // The revoke returns when SENT; chain state still shows M1 active.
      const t = setup([row(M1, IPFS), row(M2, `web3://0x${'57'.repeat(20)}`)])
      await t.ns.remove(M1)
      await expect(t.ns.remove(M2)).rejects.toThrowError(/revoke already sent/)
      expect(t.all()).toEqual([M1])
    })

    it('parallel removes on one client cannot strand the file either', async () => {
      const t = setup([row(M1, IPFS), row(M2, `web3://0x${'57'.repeat(20)}`)])
      const results = await Promise.allSettled([t.ns.remove(M1), t.ns.remove(M2)])
      expect(results.every((r) => r.status === 'rejected')).toBe(true) // safe side: both refused
      expect(t.all()).toEqual([])
      // Nothing stays reserved after a refusal: a lone remove now goes through.
      await t.ns.remove(M2)
      expect(t.all()).toEqual([M2])
    })

    it('an override revoke is reserved too: a later checked remove refuses', async () => {
      const t = setup([row(M1, IPFS), row(M2, IPFS)])
      await t.ns.remove(M1, { allowUnfollowedMirrors: true })
      await expect(t.ns.remove(M2)).rejects.toBeInstanceOf(MirrorsNotFollowed)
      expect(t.all()).toEqual([M1])
    })

    it('a send with an unknown outcome stays reserved (it may still mine)', async () => {
      const unknown = new EasSendUnknown('revoke', new Error('socket hang up'))
      const t = setup([row(M1, IPFS), row(M2, IPFS)], undefined, {
        failRevoke: { uid: M1, err: unknown },
      })
      await expect(t.ns.remove(M1)).rejects.toBe(unknown)
      await expect(t.ns.remove(M2)).rejects.toBeInstanceOf(MirrorsNotFollowed)
      expect(t.all()).toEqual([])
    })

    it('a definite send refusal releases the reservation (nothing was broadcast)', async () => {
      const refused = new EfsError('user said no', { code: 'UserRejected' })
      const t = setup([row(M1, IPFS), row(M2, IPFS)], undefined, {
        failRevoke: { uid: M1, err: refused },
      })
      await expect(t.ns.remove(M1)).rejects.toBe(refused)
      await t.ns.remove(M2)
      expect(t.all()).toEqual([M2])
    })

    it('a refused retry does not drop an earlier reservation of the same UID', async () => {
      const layout: Parameters<typeof setup>[2] = {}
      const t = setup([row(M1, IPFS), row(M2, IPFS)], undefined, layout)
      await t.ns.remove(M1) // sent; M1 reserved
      // The retry of M1 passes the gate, then its send is definitely refused.
      layout.failRevoke = { uid: M1, err: new EfsError('no', { code: 'UserRejected' }) }
      await expect(t.ns.remove(M1)).rejects.toThrow('no')
      // The first send of M1 is still in flight: M2 is now the last followed mirror.
      await expect(t.ns.remove(M2)).rejects.toBeInstanceOf(MirrorsNotFollowed)
    })

    it('overlapping removes of one UID: a refused attempt keeps the claim of one that was sent', async () => {
      // Codex on 673cdc5: attempt A starts first, attempt B (same UID) is sent, then A
      // is definitely refused. A's cleanup must not drop B's in-flight revoke.
      let refuseNext = false
      let releaseA: (() => void) | undefined
      const gateA = new Promise<void>((r) => {
        releaseA = r
      })
      const revoked: Hex[] = []
      const ns = makeMirrorsNs({
        getDeployment: () => deployment,
        publicClient: makeReadClient((fn, args) => {
          if (fn === 'getAttestation') {
            return {
              schema: SCHEMAS.mirror,
              refUID: DATA_UID,
              attester: ATTESTER,
              revocationTime: 0n,
            }
          }
          if (fn === 'getReferencingBySchemaAndAttesterCount') return 2n
          if (fn === 'getDataMirrors') return [row(M1, IPFS), row(M2, IPFS)]
          throw new Error(`unexpected ${fn} ${String(args)}`)
        }) as never,
        submitContext: () => ({ ...makeSubmitCtx().ctx, attester: ATTESTER }),
        attester: () => ATTESTER,
        revoke: async (_schema, u) => {
          if (refuseNext) {
            refuseNext = false
            await gateA // A's send resolves only after B was sent
            throw new EfsError('no', { code: 'UserRejected' })
          }
          revoked.push(u)
          return uid(0xfee)
        },
      })
      refuseNext = true
      const a = ns.remove(M1, { allowUnfollowedMirrors: true }).catch((e: unknown) => e)
      await ns.remove(M1, { allowUnfollowedMirrors: true }) // B: sent
      releaseA?.()
      expect((await a) as EfsError).toBeInstanceOf(EfsError)
      expect(revoked).toEqual([M1])
      // B's revoke of M1 is in flight: M2 is the last followed mirror.
      await expect(ns.remove(M2)).rejects.toBeInstanceOf(MirrorsNotFollowed)
    })

    it("judges by the reader's window: a followed mirror below the newest 500 does not count", async () => {
      // raw = 600: the reader scans slots [100, 600). M2 (followed) sits at slot 10.
      const t = setup([row(M1, IPFS), row(M2, IPFS)], undefined, { raw: 600, slots: [550, 10] })
      await expect(t.ns.remove(M1)).rejects.toBeInstanceOf(MirrorsNotFollowed)
      // And a mirror outside the window is not the gate's business: left to the revoke.
      await t.ns.remove(M2)
      expect(t.revoked()).toBe(M2)
    })

    it('reads through the chain-guarded client pinned to the deployment chain', async () => {
      const t = setup([row(M1, IPFS)], undefined, { guarded: true })
      await expect(t.ns.remove(M1)).rejects.toBeInstanceOf(MirrorsNotFollowed)
      expect(t.guardedReads()).toBeGreaterThan(0)
    })

    it('matches the UID in any hex case, and a mirror on another chain does not count', async () => {
      const otherChain = `web3://0x${'57'.repeat(20)}:1`
      const t = setup([row(M1, IPFS), row(M2, otherChain)])
      await expect(t.ns.remove(M1.toUpperCase().replace('0X', '0x') as Hex)).rejects.toBeInstanceOf(
        MirrorsNotFollowed,
      )
    })

    it('skips the gate for a remover who is not the attester (EAS refuses that revoke itself)', async () => {
      const t = setup([row(M1, IPFS)], undefined, { remover: addr(0xbad) })
      await t.ns.remove(M1)
      expect(t.revoked()).toBe(M1)
    })

    it('leaves a non-MIRROR or already-revoked UID to the revoke (refuses only on evidence)', async () => {
      const notMirror = setup([row(M1, IPFS)], {
        schema: SCHEMAS.data,
        refUID: DATA_UID,
        attester: ATTESTER,
      })
      await notMirror.ns.remove(M1)
      expect(notMirror.revoked()).toBe(M1)
      const gone = setup([row(M1, IPFS)], {
        schema: SCHEMAS.mirror,
        refUID: DATA_UID,
        attester: ATTESTER,
        revocationTime: 5n,
      })
      await gone.ns.remove(M1)
      expect(gone.revoked()).toBe(M1)
    })
  })

  it('list pages by RAW count — a revoked hole never truncates the scan (r3740924418)', async () => {
    // 60 raw slots; window [0,50) has 5 revoked entries filtered WITHIN it (45
    // rows), window [50,60) serves 10. The old short-window break treated 45 <
    // 50 as exhaustion and dropped the last 10 active mirrors.
    const row = (i: number) => ({
      uid: uid(0xa000 + i),
      transportDefinition: IPFS_TRANSPORT,
      uri: `ipfs://m${i}`,
      attester: ATTESTER,
      timestamp: 1n,
    })
    const reads: { fn: string; args: readonly unknown[] }[] = []
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn, args) => {
        reads.push({ fn, args })
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 60n
        if (fn === 'getDataMirrors') {
          const start = args[2] as bigint
          if (start === 0n) return Array.from({ length: 45 }, (_, i) => row(i))
          if (start === 50n) return Array.from({ length: 10 }, (_, i) => row(50 + i))
          throw new Error(`InvalidOffset: unexpected start ${start}`)
        }
        return uid(0)
      }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const out = await mirrors.list(DATA)
    expect(out).toHaveLength(55) // 45 + 10 — nothing behind the holes is lost
    const starts = reads.filter((r) => r.fn === 'getDataMirrors').map((r) => r.args[2])
    expect(starts).toEqual([0n, 50n]) // disjoint physical windows over the raw count
  })

  it('list windows the NEWEST 500 raw slots, so a freshly added mirror is in view (r3742144271)', async () => {
    // 620 raw slots (revoked ones keep theirs — the array only grows). Scanning
    // [0,500) would pin us to the OLDEST 500 and hide every mirror added after
    // the 500th, while EFSRouter._bestMirrorUri reads its 500 in REVERSE and
    // serves them fine. The window must start at 620-500=120.
    const reads: { fn: string; args: readonly unknown[] }[] = []
    const newest = {
      uid: uid(0xbeef),
      transportDefinition: IPFS_TRANSPORT,
      uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      attester: ATTESTER,
      timestamp: 9n,
    }
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn, args) => {
        reads.push({ fn, args })
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 620n
        if (fn === 'getDataMirrors') {
          const start = args[2] as bigint
          if (start >= 620n) throw new Error(`InvalidOffset: start ${start} past the raw end`)
          return start === 570n ? [newest] : [] // everything older is revoked
        }
        return uid(0)
      }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const out = await mirrors.list(DATA)
    expect(out).toHaveLength(1)
    expect(out[0]?.uid).toBe(newest.uid) // the newly appended mirror, not lost
    const starts = reads.filter((r) => r.fn === 'getDataMirrors').map((r) => r.args[2])
    expect(starts[0]).toBe(120n) // 620 - MAX_MIRRORS, not 0
    expect(starts.at(-1)).toBe(570n)
    expect(starts).toHaveLength(10) // still capped at MAX_MIRRORS/MIRROR_PAGE reads
  })

  it('list stops AT the raw count — an exact page multiple sends no reverting extra read', async () => {
    // 50 raw slots exactly: the old loop followed a full window with a second
    // read at start=50, which the contract REVERTS (InvalidOffset).
    const row = (i: number) => ({
      uid: uid(0xa000 + i),
      transportDefinition: IPFS_TRANSPORT,
      uri: `ipfs://m${i}`,
      attester: ATTESTER,
      timestamp: 1n,
    })
    const reads: { fn: string; args: readonly unknown[] }[] = []
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn, args) => {
        reads.push({ fn, args })
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 50n
        if (fn === 'getDataMirrors') {
          if ((args[2] as bigint) !== 0n) throw new Error('InvalidOffset')
          return Array.from({ length: 50 }, (_, i) => row(i))
        }
        return uid(0)
      }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const out = await mirrors.list(DATA)
    expect(out).toHaveLength(50)
    expect(reads.filter((r) => r.fn === 'getDataMirrors')).toHaveLength(1)
  })

  it('list reads getDataMirrors lens-scoped and maps the rows', async () => {
    const reads: { fn: string; args: readonly unknown[] }[] = []
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn, args) => {
        reads.push({ fn, args })
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 1n
        if (fn === 'getDataMirrors') {
          // first window returns one row, second (start>=50) returns empty → stops
          if ((args[2] as bigint) === 0n) {
            return [
              {
                uid: uid(0xa10),
                transportDefinition: IPFS_TRANSPORT,
                uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
                attester: ATTESTER,
                timestamp: 1n,
              },
            ]
          }
          return []
        }
        return uid(0)
      }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const out = await mirrors.list(DATA)
    expect(out).toEqual([
      {
        uid: uid(0xa10),
        transportDefinition: IPFS_TRANSPORT,
        uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
        attester: ATTESTER,
      },
    ])
    // lens-scoped: the connected attester is passed as the second arg
    const first = reads.find((r) => r.fn === 'getDataMirrors')
    expect(first?.args[0]).toBe(DATA)
    expect(first?.args[1]).toBe(ATTESTER)
  })

  it('list fans across multiple lens attesters', async () => {
    const A = addr(0x1)
    const B = addr(0x2)
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn, args) => {
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 1n
        if (fn === 'getDataMirrors') {
          if ((args[2] as bigint) !== 0n) return []
          const who = args[1] as Address
          return [
            {
              uid: who === A ? uid(0xa1) : uid(0xb1),
              transportDefinition: IPFS_TRANSPORT,
              uri: who === A ? 'ipfs://A' : 'ipfs://B',
              attester: who,
              timestamp: 1n,
            },
          ]
        }
        return uid(0)
      }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const out = await mirrors.list(DATA, { lens: [A, B] })
    expect(out.map((m) => m.uri)).toEqual(['ipfs://A', 'ipfs://B'])
  })

  // The v1→v2 migration prototype passed a Lens here, as fs.* take, and got
  // "TypeError: attesters.map is not a function".
  function mirrorsReading(scans: Address[]) {
    return makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient((fn, args) => {
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 1n
        if (fn === 'getDataMirrors') {
          if ((args[2] as bigint) !== 0n) return []
          const who = args[1] as Address
          scans.push(who)
          return [
            {
              uid: uid(0xa1),
              transportDefinition: IPFS_TRANSPORT,
              uri: `ipfs://${who}`,
              attester: who,
              timestamp: 1n,
            },
          ]
        }
        return uid(0)
      }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
  }

  it('list accepts a Lens (lens(), identity()), as fs.* do, and keeps its order', async () => {
    const A = addr(0x1)
    const B = addr(0x2)
    const scans: Address[] = []
    const mirrors = mirrorsReading(scans)
    const out = await mirrors.list(DATA, { lens: lens([B, A]) })
    expect(out.map((m) => m.attester)).toEqual([B, A])
    expect(scans).toEqual([B, A])
    expect((await mirrors.list(DATA, { lens: identity(A) })).map((m) => m.attester)).toEqual([A])
  })

  it('list refuses a non-Lens object with InvalidArgument before any read', async () => {
    const scans: Address[] = []
    const err = await mirrorsReading(scans)
      .list(DATA, { lens: { resolve: 1 } as never })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EfsError)
    expect((err as EfsError).code).toBe('InvalidArgument')
    expect(scans).toEqual([])
  })

  it('list surfaces a failed ENS lookup in identity() typed, as fs.* do (ADR-0007)', async () => {
    const ens = async () => {
      throw new TypeError('ens resolver exploded')
    }
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: { ...makeReadClient(() => uid(0)), getEnsAddress: ens } as never,
      guardReadClient: () => ({ ...makeReadClient(() => uid(0)), getEnsAddress: ens }) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    const err = await mirrors.list(DATA, { lens: identity('alice.eth') }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EfsError)
    expect(String((err as Error).message)).toMatch(/ens resolver exploded/)
  })

  it('list resolves an identity() lens through the chain-guarded client, never the raw one', async () => {
    const OTHER = addr(0xb0b)
    const scans: Address[] = []
    const guarded = {
      ...makeReadClient((fn, args) => {
        if (fn === 'getReferencingBySchemaAndAttesterCount') return 1n
        if (fn === 'getDataMirrors') {
          if ((args[2] as bigint) !== 0n) return []
          scans.push(args[1] as Address)
          return []
        }
        return uid(0)
      }),
      getEnsAddress: async () => OTHER,
    }
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: {
        ...makeReadClient(() => uid(0)),
        getEnsAddress: async () => {
          throw new Error('raw client used for ENS')
        },
      } as never,
      guardReadClient: () => guarded as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => ATTESTER,
      revoke: async () => uid(0),
    })
    await mirrors.list(DATA, { lens: identity('alice.eth') })
    expect(scans).toEqual([OTHER])
  })

  it('list is LensRequired for an empty lens, not an empty result', async () => {
    const scans: Address[] = []
    await expect(mirrorsReading(scans).list(DATA, { lens: [] })).rejects.toBeInstanceOf(
      LensRequired,
    )
    expect(scans).toEqual([])
  })

  it('list with no lens and no connected attester is LensRequired', async () => {
    const mirrors = makeMirrorsNs({
      getDeployment: () => deployment,
      publicClient: makeReadClient(() => uid(0)) as never,
      submitContext: () => makeSubmitCtx().ctx,
      attester: () => undefined,
      revoke: async () => uid(0),
    })
    const err = await mirrors.list(DATA).catch((e: unknown) => e)
    // The exported class, as fs.* throw it, so `instanceof LensRequired` catches both.
    expect(err).toBeInstanceOf(LensRequired)
  })
})
