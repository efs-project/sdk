import {
  http,
  type Address,
  type BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type Log,
  RpcRequestError,
  type TransactionReceipt,
  createPublicClient,
  encodeAbiParameters,
  encodeEventTopics,
  fallback,
  toFunctionSelector,
} from 'viem'
import { sepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import type { EfsSchemaUIDs } from '../src/chain/deployments.js'
import { hashContent } from '../src/content/hash.js'
import { attestedEventAbi } from '../src/eas/abi.js'
import { SchemaEncoder } from '../src/eas/schema-encoder.js'
import { EFS_SCHEMA_FIELDS } from '../src/eas/schemas.js'
import { REF, buildFileWriteGraph } from '../src/writes/graph.js'
import {
  GasCeilingExceeded,
  GasEstimateFailed,
  type LayerResult,
  type SubmitContext,
  type SubmitPublicClient,
  type SubmitWalletClient,
  WriteNotSentError,
  WriteRevertedError,
  WriteSendUnknownError,
  WriteUidsUnknownError,
  submitWriteTier1,
} from '../src/writes/submit.js'
import {
  AMBIGUOUS_SEND_ERRORS,
  MASKED_SEND_ERRORS,
  REVERT_SEND_ERRORS,
  viemSendError,
} from './helpers/wallet-send-errors.js'

// ── Fixtures ──────────────────────────────────────────────────────────────────

const uid = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}` as Hex
const ZERO_UID = uid(0)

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

const EAS: Address = '0x000000000000000000000000000000000000eA51'
const PARENT = uid(0x100)
const TRANSPORT = uid(0x200)
const ROOT_ANCHOR = uid(0x1) // the transport gate's root lookup
const TRANSPORTS_ROOT = uid(0x2b) // /transports — every TRANSPORT hangs under it
const CONTENT_HASH = hashContent(new Uint8Array([1, 2, 3])) // must MATCH the bytes
const EXISTING_DATA = uid(0x400)
const EXISTING_ANCHOR = uid(0xea00)
const HASH_KEY = uid(0x4a51) // the contentHash key-anchor under EXISTING_DATA
const HASH_PROP = uid(0x4a52) // the submitter's contentHash PROPERTY on EXISTING_DATA
const ACCOUNT: Address = '0x00000000000000000000000000000000000acc01'
/** A node that ANSWERED the estimate with an error (viem's real class for a JSON-RPC error
 * reply): halving may help. A code-less error means no node answered, which stops at once. */
const nodeInternalError = () =>
  new RpcRequestError({
    body: { method: 'eth_estimateGas' },
    url: 'http://node.invalid',
    error: { code: -32603, message: 'internal error' },
  })

const baseInput = {
  path: '/docs/readme.md',
  mirrors: [
    {
      uri: 'ipfs://QmZ1NBGCY8gyX929hs2JWv1QTUjV4wLK4eS77ddhBVoy3d',
      transportDefinition: TRANSPORT,
    },
  ] as const,
  contentType: 'text/markdown',
  contentHash: CONTENT_HASH,
  size: 3n,
  schemas: SCHEMAS,
  parentAnchorUID: PARENT,
  fileName: 'readme.md',
} as const

const bytesInput = {
  ...baseInput,
  content: { kind: 'bytes' as const, bytes: new Uint8Array([1, 2, 3]) },
}

/** baseInput minus the byte-write metadata — HARDLINK inputs carry none (the
 * builder now REJECTS stray metadata instead of discarding it, r3741086780). */
const {
  mirrors: _hlM,
  contentHash: _hlH,
  size: _hlS,
  contentType: _hlT,
  ...hardlinkBase
} = baseInput
void [_hlM, _hlH, _hlS, _hlT]

const pinEnc = new SchemaEncoder(EFS_SCHEMA_FIELDS.pin)

// ── Mock chain ──────────────────────────────────────────────────────────────

type MultiAttestArgs = SubmitWalletClient extends {
  writeContract(args: infer A): unknown
}
  ? A
  : never

interface SentLayer {
  args: MultiAttestArgs
  /** Flattened (schema-grouped) entries in EAS emission order. */
  entries: { schema: Hex; refUID: Hex; data: Hex; revocable: boolean }[]
}

/**
 * Build a fabricated `Attested` log for the EAS contract, carrying `mintedUID` in
 * the non-indexed `uid` field. The three indexed params are filled with the
 * fixed EFS recipient (0x0), the attester, and the schema — viem decodes them
 * back, but the submitter only reads `uid`.
 */
function attestedLog(
  address: Address,
  attester: Address,
  schema: Hex,
  mintedUID: Hex,
  logIndex: number,
): Log {
  const topics = encodeEventTopics({
    abi: attestedEventAbi,
    eventName: 'Attested',
    args: { recipient: '0x0000000000000000000000000000000000000000', attester, schemaUID: schema },
  })
  const data = encodeAbiParameters([{ name: 'uid', type: 'bytes32' }], [mintedUID])
  return {
    address,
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

interface MockChainOptions {
  /** Deterministic minted UID for the i-th attestation across the whole write
   * (global counter). Defaults to `0xD000 + i`. */
  mintUID?: (globalIndex: number) => Hex
  /** Override the DATA author the mock EAS reports (the hardlink gate read). */
  hardlinkAuthor?: Address
  /** Override the schema the mock EAS reports for the hardlink target. */
  hardlinkSchema?: Hex
  /** Override the submitter's mirror count on the hardlink target (default 1n). */
  hardlinkMirrorCount?: bigint
  /** The submitter's `contentHash` value on the hardlink target (default the
   * canonical hash; `null` = no binding at all). */
  hardlinkContentHash?: string | null
  /** Override the schema the mock reports for EXISTING_ANCHOR (default ANCHOR). */
  anchorSchema?: Hex
  /** Override EXISTING_ANCHOR's slot parent (default PARENT). */
  anchorParent?: Hex
  /** Override EXISTING_ANCHOR's slot name (default 'readme.md'). */
  anchorName?: string
  /** Layer (1-based call index) at which `writeContract` throws a CODED refusal. */
  revertOnCall?: number
  /** Layer at which `writeContract` fails with a CODE-LESS transport error. */
  transportErrorOnCall?: number
  /** Layer at which `writeContract` fails with an AMBIGUOUS JSON-RPC error. */
  rpcErrorOnCall?: number
  /** Layer at which `writeContract` throws exactly `error` (e.g. a real viem-wrapped send error). */
  sendErrorOnCall?: { call: number; error: unknown }
  /** Layer (1-based call index) whose receipt reports `status: 'reverted'`. */
  receiptRevertOnCall?: number
  /** Layer (1-based call index) whose `waitForTransactionReceipt` THROWS (the tx was
   * sent — a hash exists — but the receipt wait failed; outcome unknown). */
  receiptThrowOnCall?: number
  /** Address the fabricated `Attested` logs are emitted from (defaults to EAS). */
  emitFrom?: Address
  /** Extra non-EAS Attested logs to splice into every receipt (noise filter test). */
  extraNoiseLog?: boolean
  /** Force a wrong UID count in the receipt (drop the last log). */
  dropLastLog?: boolean
  /** The same, on one 1-based `writeContract` call only. */
  dropLastLogOnCall?: number
  /** Anchor slots that ALREADY exist before the write, matched on (name, forSchema). */
  claimedAnchors?: readonly ClaimedSlot[]
  /** A front-run: when `writeContract` call `call` arrives, `slot` gets claimed just
   * ahead of it, and this attempt fails the way a real race does — a simulation
   * revert (`refusal`, nothing sent) or a same-block revert (`reverted`, mined). */
  slotRace?: { call: number; slot: ClaimedSlot; as: 'refusal' | 'reverted' | 'userRejected' }
  /** Gas the mock `estimateContractGas` charges per entry (summed per batch). */
  gasOf?: (entry: SentLayer['entries'][number]) => bigint
  /** 1-based estimate call that throws a code-less RPC failure. */
  estimateThrowOnCall?: number
  /** At estimate call `call`, `slot` gets claimed and the estimate reverts. */
  estimateRace?: { call: number; slot: ClaimedSlot }
  /** Leave `estimateContractGas` off the public client entirely. */
  omitEstimate?: boolean
  /** Runs on every estimate call (1-based `n`) before the mock prices it: may throw
   * (a node refusing the estimate) or act (abort a signal mid-estimate). */
  estimateHook?: (entries: SentLayer['entries'], n: number) => void
}

/** An existing anchor slot the get-or-create probe should find. */
type ClaimedSlot = { name: string; forSchema: Hex; uid: Hex }

function makeMockChain(opts: MockChainOptions = {}) {
  const sent: SentLayer[] = []
  let globalIndex = 0
  let callIndex = 0
  const mint = opts.mintUID ?? ((i) => uid(0xd000 + i))
  const claimed: ClaimedSlot[] = [...(opts.claimedAnchors ?? [])]
  const emitFrom = opts.emitFrom ?? EAS

  // Map a sent tx hash to the receipt the public client should return.
  const receipts = new Map<Hex, TransactionReceipt>()

  const walletClient: SubmitWalletClient = {
    async writeContract(args) {
      callIndex += 1
      const thisCall = callIndex
      const race = opts.slotRace?.call === thisCall ? opts.slotRace : undefined
      if (race !== undefined) {
        claimed.push(race.slot)
        if (race.as === 'userRejected') {
          // A slot WAS claimed — but the user also declined this prompt.
          throw Object.assign(new Error('mock: user rejected'), { code: 4001 })
        }
        if (race.as === 'refusal') {
          // The node simulated the multiAttest against the now-claimed slot.
          throw new ContractFunctionRevertedError({
            abi: [],
            functionName: 'multiAttest',
            message: 'DuplicateFileName()',
          })
        }
      }
      if (opts.revertOnCall === thisCall) {
        // A DEFINITE refusal: the wallet declined (EIP-1193 4001), so nothing
        // was broadcast (→ WriteNotSentError, mode (a)). Code-less transport
        // loss is `transportErrorOnCall`; an AMBIGUOUS JSON-RPC send error
        // (-32000 'already known') is `rpcErrorOnCall` — both mode (a′).
        throw Object.assign(new Error(`mock: user rejected at call ${thisCall}`), { code: 4001 })
      }
      if (opts.transportErrorOnCall === thisCall) {
        throw new Error('fetch failed: socket hang up') // NO code anywhere — pure transport loss
      }
      if (opts.sendErrorOnCall?.call === thisCall) throw opts.sendErrorOnCall.error
      if (opts.rpcErrorOnCall === thisCall) {
        // The node ANSWERED — but 'already known' means the tx is already in
        // the mempool and may mine (r3741791441): NOT a never-sent proof.
        throw Object.assign(new Error('already known'), { code: -32000 })
      }

      // Flatten the schema-grouped requests in EAS emission order.
      const requests = args.args[0]
      const entries: SentLayer['entries'] = []
      for (const r of requests) {
        for (const d of r.data) {
          entries.push({ schema: r.schema, refUID: d.refUID, data: d.data, revocable: d.revocable })
        }
      }
      sent.push({ args, entries })

      const txHash = `0x${thisCall.toString(16).padStart(64, '0')}` as Hex

      // Fabricate one Attested log per entry, in submission order.
      const logs: Log[] = entries.map((e, i) =>
        attestedLog(emitFrom, ACCOUNT, e.schema, mint(globalIndex + i), i),
      )
      globalIndex += entries.length

      if (opts.extraNoiseLog) {
        // A foreign contract emitting an identical-shaped Attested event — must be
        // filtered out by address.
        logs.push(
          attestedLog(
            '0x00000000000000000000000000000000000bad01',
            ACCOUNT,
            SCHEMAS.pin,
            uid(0xdead),
            logs.length,
          ),
        )
      }
      if (opts.dropLastLog || opts.dropLastLogOnCall === thisCall) logs.pop()

      const status: 'success' | 'reverted' =
        opts.receiptRevertOnCall === thisCall || race?.as === 'reverted' ? 'reverted' : 'success'

      receipts.set(txHash, {
        transactionHash: txHash,
        status,
        logs,
        blockNumber: 1n,
      } as TransactionReceipt)

      return txHash
    },
  }

  const estimates: SentLayer['entries'][] = []
  const estimateAccounts: unknown[] = []
  const gasOf = opts.gasOf ?? (() => 1_000_000n)
  const estimateContractGas: NonNullable<SubmitPublicClient['estimateContractGas']> = async (
    args,
  ) => {
    const entries: SentLayer['entries'] = []
    for (const r of args.args[0]) {
      for (const d of r.data) {
        entries.push({ schema: r.schema, refUID: d.refUID, data: d.data, revocable: d.revocable })
      }
    }
    estimates.push(entries)
    estimateAccounts.push(args.account)
    const n = estimates.length
    if (opts.estimateThrowOnCall === n) throw nodeInternalError()
    opts.estimateHook?.(entries, n)
    if (opts.estimateRace?.call === n) {
      claimed.push(opts.estimateRace.slot)
      throw new ContractFunctionRevertedError({
        abi: [],
        functionName: 'multiAttest',
        message: 'DuplicateFileName()',
      })
    }
    return entries.reduce((sum, e) => sum + gasOf(e), 0n)
  }

  const publicClient: SubmitPublicClient = {
    ...(opts.omitEstimate ? {} : { estimateContractGas }),
    // The hardlink self-authorship gate's EAS read (r3741157003): by default the
    // mock reports the submitting ACCOUNT as the DATA author (self-authored);
    // `hardlinkAuthor` overrides it to simulate a foreign DATA.
    async readContract(args: { functionName: string; args?: readonly unknown[] }) {
      // The transport gate's ancestry lookup: /transports resolves to a fixed
      // root and every transport anchor in this harness hangs directly under it.
      if (args.functionName === 'rootAnchorUID') return ROOT_ANCHOR
      if (args.functionName === 'resolvePath') return TRANSPORTS_ROOT
      if (args.functionName === 'getAttestation') {
        // Per-UID dispatch: the gates read BOTH the hardlink target and any
        // reused concrete file-ANCHOR.
        const [queried] = (args.args ?? []) as [Hex]
        if (queried === TRANSPORT) {
          return {
            uid: queried,
            schema: SCHEMAS.anchor,
            refUID: TRANSPORTS_ROOT,
            data: encodeAbiParameters(
              [{ type: 'string' }, { type: 'bytes32' }],
              ['ipfs', ZERO_UID],
            ),
          }
        }
        if (queried === HASH_PROP) {
          // The submitter's contentHash PROPERTY on the hardlink target.
          return {
            uid: queried,
            schema: SCHEMAS.property,
            data: encodeAbiParameters(
              [{ type: 'string' }],
              [opts.hardlinkContentHash ?? CONTENT_HASH],
            ),
          }
        }
        if (queried === EXISTING_ANCHOR) {
          return {
            uid: queried,
            schema: opts.anchorSchema ?? SCHEMAS.anchor,
            refUID: opts.anchorParent ?? PARENT, // the slot's parent
            data: encodeAbiParameters(
              [{ type: 'string' }, { type: 'bytes32' }],
              [opts.anchorName ?? 'readme.md', SCHEMAS.data],
            ),
          }
        }
        return {
          attester: opts.hardlinkAuthor ?? ACCOUNT,
          schema: opts.hardlinkSchema ?? SCHEMAS.data,
        }
      }
      // The hardlink gate's readability proof (active-mirror scan).
      if (args.functionName === 'getReferencingBySchemaAndAttesterCount') {
        return opts.hardlinkMirrorCount ?? 1n
      }
      if (args.functionName === 'getReferencingBySchemaAndAttester') {
        return (opts.hardlinkMirrorCount ?? 1n) > 0n ? [uid(0x3141)] : []
      }
      // The readability proof's contentHash lookup on the hardlink target:
      // key-anchor → the submitter's active binding → the PROPERTY.
      if (args.functionName === 'getActivePinTarget') {
        const [keyAnchor, attester] = (args.args ?? []) as [Hex, Address]
        return keyAnchor === HASH_KEY && attester.toLowerCase() === ACCOUNT.toLowerCase()
          ? HASH_PROP
          : ZERO_UID
      }
      if (args.functionName === 'resolveAnchor') {
        const [target, name, forSchema] = (args.args ?? []) as [Hex, string, Hex]
        if (
          target === EXISTING_DATA &&
          name === 'contentHash' &&
          forSchema === SCHEMAS.property &&
          opts.hardlinkContentHash !== null
        ) {
          return HASH_KEY
        }
        return claimed.find((c) => c.name === name && c.forSchema === forSchema)?.uid ?? ZERO_UID
      }
      throw new Error(`mock: unexpected readContract ${args.functionName}`)
    },
    async waitForTransactionReceipt({ hash }) {
      // The tx hash encodes its 1-based call index (`0x..0N`); honor a configured
      // receipt-wait throw for that layer (the tx WAS sent — a hash exists).
      if (opts.receiptThrowOnCall !== undefined) {
        const callOfHash = Number.parseInt(hash, 16)
        if (callOfHash === opts.receiptThrowOnCall) {
          throw new Error(`mock: receipt wait failed for ${hash} (timeout/RPC)`)
        }
      }
      const r = receipts.get(hash)
      if (!r) throw new Error(`mock: no receipt for ${hash}`)
      return r
    },
  }

  const ctx: SubmitContext = {
    walletClient,
    publicClient,
    easAddress: EAS,
    indexerAddress: '0x0000000000000000000000000000000000001dc5' as Address,
    edgeResolverAddress: '0x000000000000000000000000000000000000ed6e' as Address,
    account: ACCOUNT,
  }
  return {
    ctx,
    sent,
    estimates,
    estimateAccounts,
    get callCount() {
      return callIndex
    },
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('submitWriteTier1 — get-or-create anchor slots (front-running, r3743049284)', () => {
  // A key-ANCHOR slot is (DATA, key, PROPERTY) with NO attester, and minting an
  // existing slot reverts. The DATA UID is public between layer 1 and layer 2, so
  // anyone can claim a slot first. The write must bind to the claimed slot — a slot
  // holds only a name; values are the signer's own PROPERTY + binding-PIN.
  const MALLORY_SLOT = uid(0x6a11)
  const contentTypeSlot = { name: 'contentType', forSchema: SCHEMAS.property, uid: MALLORY_SLOT }

  /** The PIN whose `definition` (decoded) is `def`, across every sent entry. */
  const pinsDefinedBy = (sent: { entries: { schema: Hex; data: Hex }[] }[], def: Hex) =>
    sent
      .flatMap((l) => l.entries)
      .filter((e) => e.schema === SCHEMAS.pin)
      .filter((e) => (pinEnc.decodeData(e.data)[0] as string).toLowerCase() === def.toLowerCase())

  const keyAnchorMints = (sent: { entries: { schema: Hex; data: Hex }[] }[], name: string) =>
    sent
      .flatMap((l) => l.entries)
      .filter((e) => e.schema === SCHEMAS.anchor)
      .filter((e) => e.data.includes(Buffer.from(name).toString('hex')))

  it('binds to a slot claimed BEFORE the key layer instead of reverting', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ claimedAnchors: [contentTypeSlot] })
    const result = await submitWriteTier1(plan, ctx)

    expect(keyAnchorMints(sent, 'contentType')).toHaveLength(0) // not re-minted
    expect(keyAnchorMints(sent, 'contentHash')).toHaveLength(1) // untouched slots still minted
    // The signer's own binding-PIN hangs off Mallory's slot — lens-scoped to the signer.
    expect(pinsDefinedBy(sent, MALLORY_SLOT)).toHaveLength(1)
    // Reported as reused, never as something this write created.
    expect(result.reused.get(REF.keyAnchor('contentType'))).toBe(MALLORY_SLOT)
    expect([...result.uids.values()]).not.toContain(MALLORY_SLOT)
    expect(result.revertedAttemptTxHashes).toEqual([])
    expect(result.layerTxHashes).toHaveLength(3)
  })

  it('retries ONLY the layer when the slot is claimed in the same block (mined revert)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({
      slotRace: { call: 2, slot: contentTypeSlot, as: 'reverted' },
    })
    const result = await submitWriteTier1(plan, ctx)

    // Layer 2 went out twice: first WITH the contentType anchor (reverted), then
    // without it. DATA was minted once — the write did NOT start over.
    expect(sent).toHaveLength(4)
    expect(keyAnchorMints([sent[1]], 'contentType')).toHaveLength(1)
    expect(keyAnchorMints([sent[2]], 'contentType')).toHaveLength(0)
    expect(sent.flatMap((l) => l.entries).filter((e) => e.schema === SCHEMAS.data)).toHaveLength(1)
    expect(pinsDefinedBy(sent, MALLORY_SLOT)).toHaveLength(1)
    // The failed attempt cost a confirmation, so it is reported.
    expect(result.revertedAttemptTxHashes).toHaveLength(1)
    expect(result.layerTxHashes).toHaveLength(3)
  })

  it('retries when the node simulation rejects the layer against a just-claimed slot', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({
      slotRace: { call: 2, slot: contentTypeSlot, as: 'refusal' },
    })
    const result = await submitWriteTier1(plan, ctx)
    expect(result.revertedAttemptTxHashes).toEqual([]) // never broadcast, no signature
    expect(pinsDefinedBy(sent, MALLORY_SLOT)).toHaveLength(1)
    expect(result.reused.get(REF.keyAnchor('contentType'))).toBe(MALLORY_SLOT)
  })

  it('does NOT retry a revert that no claimed slot explains — the error surfaces as before', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ receiptRevertOnCall: 2 })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteRevertedError)
    expect(sent).toHaveLength(2) // no silent resend
  })

  it('never re-prompts a user who declined', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    // A slot IS newly claimed at this attempt, AND the user declines it. The
    // re-check would find the claimed slot, so only the rejection guard stops a
    // retry — which would put a second signing prompt in front of someone who
    // just said no.
    const chain = makeMockChain({
      slotRace: { call: 2, slot: contentTypeSlot, as: 'userRejected' },
    })
    const err = await submitWriteTier1(plan, chain.ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(chain.callCount).toBe(2) // layer 1, then the declined layer 2 — no third prompt
  })

  it('a byte write cannot run WITHOUT the probe: no indexer address fails closed up front', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ slotRace: { call: 2, slot: contentTypeSlot, as: 'reverted' } })
    const bare = { ...ctx, indexerAddress: undefined } as SubmitContext
    // The transport gate needs an indexer on a byte write, so this fails closed
    // up front — i.e. no SDK byte-write path can ever run WITHOUT the probe.
    await expect(submitWriteTier1(plan, bare)).rejects.toThrowError(/indexerAddress/)
  })
})

describe('submitWriteTier1 — full fresh-file graph', () => {
  it('sends exactly one multiAttest per DAG layer, in layer order (1 → 2 → 3)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    const result = await submitWriteTier1(plan, ctx)

    // 3 layers present in the full graph.
    expect(sent).toHaveLength(3)
    expect(result.layerTxHashes).toHaveLength(3)
    expect(result.layers.map((l) => l.layer)).toEqual([1, 2, 3])

    // L1 = DATA + file-ANCHOR (atomic slot mint, r3741399511), L3 = 4 PINs
    // (placement + 3 binding), L2 = the rest.
    expect(sent[0].entries).toHaveLength(2) // DATA + file-ANCHOR
    expect(sent[2].entries).toHaveLength(4) // PINs
    const total = sent.reduce((n, s) => n + s.entries.length, 0)
    expect(total).toBe(13)
  })

  it('forwards account + EAS address + zeroed recipient/value/expiry on every entry', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    await submitWriteTier1(plan, ctx)

    for (const layer of sent) {
      expect(layer.args.address).toBe(EAS)
      expect((layer.args as { account?: unknown }).account).toBe(ACCOUNT)
      expect(layer.args.value).toBe(0n)
      for (const r of layer.args.args[0]) {
        for (const d of r.data) {
          expect(d.recipient).toBe('0x0000000000000000000000000000000000000000')
          expect(d.expirationTime).toBe(0n)
          expect(d.value).toBe(0n)
        }
      }
    }
  })

  it('resolves symbolic refUIDs from prior-layer mined UIDs (L2 MIRROR/anchors → DATA)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    // DATA is the single L1 entry → global index 0 → 0xD000.
    const { ctx, sent } = makeMockChain()
    const result = await submitWriteTier1(plan, ctx)

    const dataUID = result.dataUID
    expect(dataUID).toBe(uid(0xd000))

    // Every L2 entry whose graph refUID was symbolic-DATA must now carry the real
    // DATA UID. PROPERTYs ref 0x0. The file-ANCHOR rides in L1 with DATA now
    // (r3741399511) and points at the concrete PARENT.
    const l1refs = sent[0].entries.map((e) => e.refUID)
    expect(l1refs).toContain(PARENT) // the file-ANCHOR, atomically with DATA
    const l2 = sent[1].entries
    const refUIDs = l2.map((e) => e.refUID)
    // MIRROR + 3 key-anchors point at DATA.
    expect(refUIDs.filter((r) => r === dataUID).length).toBe(4)
    // PROPERTYs point at 0x0.
    expect(refUIDs.filter((r) => r === ZERO_UID).length).toBe(3)
    expect(refUIDs).not.toContain(PARENT) // no anchor left in L2
  })

  it('re-encodes PIN `definition` between layers with the mined anchor UID', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    const result = await submitWriteTier1(plan, ctx)

    // The placement PIN's definition must equal the mined file-ANCHOR UID, and its
    // refUID must equal the mined DATA UID.
    const fileAnchorUID = result.uids.get('fileAnchor')!
    const dataUID = result.dataUID!
    expect(fileAnchorUID).toBeDefined()

    const l3 = sent[2].entries
    // Find the placement PIN: refUID === DATA.
    const placement = l3.find((e) => e.refUID === dataUID)
    expect(placement).toBeDefined()
    const [decodedDefinition] = pinEnc.decodeData(placement!.data) as [Hex]
    expect(decodedDefinition).toBe(fileAnchorUID)
    // And it is NOT the placeholder zero anymore.
    expect(decodedDefinition).not.toBe(ZERO_UID)

    // Each binding PIN's definition === its mined key-anchor UID.
    for (const key of ['contentType', 'contentHash', 'size'] as const) {
      const propUID = result.uids.get(`prop:${key}`)!
      const anchorUID = result.uids.get(`anchor:${key}`)!
      const bindingPin = l3.find((e) => e.refUID === propUID)
      expect(bindingPin).toBeDefined()
      const [def] = pinEnc.decodeData(bindingPin!.data) as [Hex]
      expect(def).toBe(anchorUID)
    }
  })

  it('returns all created UIDs keyed by ref, plus DATA + placement-PIN UIDs', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain()
    const result = await submitWriteTier1(plan, ctx)

    // 13 distinct refs minted.
    expect(result.uids.size).toBe(13)
    expect(result.dataUID).toBe(result.uids.get('DATA'))
    expect(result.placementPinUID).toBe(result.uids.get('placementPin'))
    // Deterministic global order: DATA first (0xD000), placement PIN is last entry
    // of the last layer (global index 12).
    expect(result.dataUID).toBe(uid(0xd000))
    expect(result.placementPinUID).toBe(uid(0xd000 + 12))
  })

  it('groups each layer multiAttest by schema (one request per distinct schema)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    await submitWriteTier1(plan, ctx)

    // L2 has anchors (4: file + 3 keys), property (3), mirror (1) → 3 distinct
    // schemas → 3 requests.
    const l2Requests = sent[1].args.args[0]
    const schemas = new Set(l2Requests.map((r) => r.schema))
    expect(schemas.size).toBe(l2Requests.length) // no duplicate schema across requests
    expect(schemas).toContain(SCHEMAS.anchor)
    expect(schemas).toContain(SCHEMAS.property)
    expect(schemas).toContain(SCHEMAS.mirror)

    // L3 is all PINs → a single request under the pin schema.
    const l3Requests = sent[2].args.args[0]
    expect(l3Requests).toHaveLength(1)
    expect(l3Requests[0].schema).toBe(SCHEMAS.pin)
    expect(l3Requests[0].data).toHaveLength(4)
  })

  it('fires onLayer once per layer with the minted refs', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const events: number[] = []
    const { ctx } = makeMockChain()
    await submitWriteTier1(plan, { ...ctx, onLayer: (e) => events.push(e.minted.length) })
    expect(events).toEqual([2, 7, 4]) // L1=2 (DATA + fileAnchor), L2=7, L3=4
  })
})

describe('submitWriteTier1 — receipt UID extraction', () => {
  it('filters Attested events to the EAS contract (ignores foreign emitters)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ extraNoiseLog: true })
    // Should not throw despite an extra foreign Attested log per receipt.
    const result = await submitWriteTier1(plan, ctx)
    expect(result.uids.size).toBe(13)
  })

  it('a receipt whose Attested logs cannot be extracted surfaces WriteUidsUnknownError, never "unsent" or "reverted" (r3740563979/r3740820584)', async () => {
    // The layer MINED (receipt status success) — only log extraction failed
    // (incomplete RPC logs / drift). A bare throw read as "unsent"; encoding it
    // as WriteRevertedError{mined:true} claimed the refs did NOT mint (that
    // class's contract) when every one of them DID — recovery reading the
    // top-level fields would resend and duplicate the layer. The DISTINCT
    // class carries the mined txHash + mintedRefs + the prior landed map; the
    // extraction failure (count mismatch here) is the cause.
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ dropLastLog: true })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteUidsUnknownError)
    expect(err).not.toBeInstanceOf(WriteRevertedError)
    const w = err as WriteUidsUnknownError
    expect(w.txHash).toMatch(/^0x/)
    expect(w.mintedRefs.length).toBeGreaterThan(0)
    expect(String(w.message)).toMatch(/EXIST on-chain with unknown UIDs/)
    expect(String(w.message)).toMatch(/Do NOT resend/)
    expect(String(w.cause)).toMatch(/does not match the submitted multiAttest/)
  })
})

describe('submitWriteTier1 — hardlink plan', () => {
  it('REFUSES a foreign-authored hardlink BEFORE any layer broadcasts (r3741157003)', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain({
      hardlinkAuthor: '0x000000000000000000000000000000000000beef' as Address,
    })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/authored by 0x0+beef/i)
    expect(String((err as Error).message)).toMatch(/ForeignDataUID/) // Solidity parity pointer
    expect(sent).toHaveLength(0) // nothing broadcast — the gate runs first
  })

  it('REFUSES a self-authored NON-DATA target — schema gate (r3741189815)', async () => {
    // EdgeResolver indexes the PIN under the TARGET's schema; file resolution
    // reads the DATA slot — a confirmed receipt for an invisible file.
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain({ hardlinkSchema: SCHEMAS.anchor })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/not a DATA attestation/)
    expect(String((err as Error).message)).toMatch(/NotDataUID/) // Solidity parity pointer
    expect(sent).toHaveLength(0)
  })

  it('FAILS CLOSED on a hardlink plan without the dataSchemaUID stamp', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const stripped = { ...plan, dataSchemaUID: undefined } as typeof plan
    const { ctx, sent } = makeMockChain()
    const err = await submitWriteTier1(stripped, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/dataSchemaUID stamp/)
    expect(sent).toHaveLength(0)
  })

  it('FAILS CLOSED on a hand-built hardlink plan with a SYMBOLIC placement target (r3741235140)', async () => {
    // A crafted plan could mint a non-DATA in an earlier layer, resolve the PIN
    // to it symbolically, and skip every check — the old defensive return was
    // fail-OPEN.
    const crafted = { ...buildFileWriteGraph(bytesInput), hardlink: true }
    const { ctx, sent } = makeMockChain()
    const err = await submitWriteTier1(crafted, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/CONCRETE placement-PIN refUID/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a self-authored DATA with NO active mirror — unreadable placement (r3741235144)', async () => {
    // A bare DATA minted via the raw EAS verbs passes authorship + schema, but
    // the hardlink builder emits no retrieval metadata — the placement would
    // confirm and every read() would fail AllMirrorsFailed.
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain({ hardlinkMirrorCount: 0n })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/NO active mirror/)
    expect(String((err as Error).message)).toMatch(/efs\.mirrors\.add/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a mirrored DATA with NO contentHash by the submitter — default reads would throw MissingContentHash', async () => {
    // A mirror alone is not enough: reads scope the contentHash to the placement
    // attester, and readText/readBytes/readJson (verify on by default) throw
    // MissingContentHash without one.
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain({ hardlinkContentHash: null })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/no `contentHash` attested by/)
    expect(String((err as Error).message)).toMatch(/MissingContentHash/)
    // The fix names BOTH steps.
    expect(String((err as Error).message)).toMatch(/efs\.mirrors\.add/)
    expect(String((err as Error).message)).toMatch(/efs\.props\.set\(.*'contentHash'/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a DATA whose submitter contentHash is MALFORMED — default reads would throw MalformedClaim', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain({ hardlinkContentHash: 'not-a-hash' })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/MALFORMED `contentHash`/)
    expect(sent).toHaveLength(0)
  })

  it('FAILS CLOSED on a hardlink submission without ctx.edgeResolverAddress (the contentHash read)', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain()
    const bare = { ...ctx, edgeResolverAddress: undefined } as SubmitContext
    const err = await submitWriteTier1(plan, bare).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/edgeResolverAddress/)
    expect(sent).toHaveLength(0)
  })

  it('FAILS CLOSED on a hardlink plan without the propertySchemaUID stamp', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const stripped = { ...plan, propertySchemaUID: undefined } as typeof plan
    const { ctx, sent } = makeMockChain()
    const err = await submitWriteTier1(stripped, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/propertySchemaUID stamp/)
    expect(sent).toHaveLength(0)
  })

  it('FAILS CLOSED on a hardlink submission without ctx.indexerAddress', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain()
    const bare = { ...ctx, indexerAddress: undefined } as SubmitContext
    const err = await submitWriteTier1(plan, bare).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/indexerAddress/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a reused concrete anchor that is NOT an ANCHOR (r3741288472)', async () => {
    // An arbitrary existingFileAnchorUID skips the anchor mint — if it is a
    // PROPERTY/DATA/nonexistent UID, the placement confirms but path
    // resolution can never discover it.
    const plan = buildFileWriteGraph({
      ...bytesInput,
      existingFileAnchorUID: EXISTING_ANCHOR,
    })
    const { ctx, sent } = makeMockChain({ anchorSchema: SCHEMAS.property })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/not an ANCHOR attestation/)
    expect(sent).toHaveLength(0)
  })

  it('a GENUINE reused anchor passes the concrete-anchor gate and submits', async () => {
    const plan = buildFileWriteGraph({
      ...bytesInput,
      existingFileAnchorUID: EXISTING_ANCHOR,
    })
    const { ctx, sent } = makeMockChain()
    await submitWriteTier1(plan, ctx)
    expect(sent.length).toBeGreaterThan(0) // the overwrite write went through
  })

  it('REFUSES a reused anchor from a DIFFERENT slot — wrong parent (r3741335345)', async () => {
    const plan = buildFileWriteGraph({ ...bytesInput, existingFileAnchorUID: EXISTING_ANCHOR })
    const { ctx, sent } = makeMockChain({ anchorParent: uid(0x999) })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/DIFFERENT slot/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a reused anchor with a DIFFERENT name', async () => {
    const plan = buildFileWriteGraph({ ...bytesInput, existingFileAnchorUID: EXISTING_ANCHOR })
    const { ctx, sent } = makeMockChain({ anchorName: 'other.md' })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/DIFFERENT slot/)
    expect(sent).toHaveLength(0)
  })

  it('asserts the LIVE chain BEFORE any gate read (r3741637985)', async () => {
    // A drifted provider must not serve the gates another chain's state — the
    // assertion fires first, and no validation read ever happens.
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain()
    let gateReads = 0
    const drifted = {
      ...ctx,
      publicClient: {
        ...ctx.publicClient,
        async readContract(a: unknown) {
          gateReads += 1
          return (
            ctx.publicClient as unknown as { readContract: (x: unknown) => Promise<unknown> }
          ).readContract(a)
        },
      },
      assertChain: async () => {
        throw Object.assign(new Error('wrong chain'), { code: 'WrongChain' })
      },
    } as SubmitContext
    const err = await submitWriteTier1(plan, drifted).catch((e) => e)
    expect((err as { code?: string }).code).toBe('WrongChain')
    expect(gateReads).toBe(0) // no validation read against the drifted provider
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a plan with a FORWARD/intra-layer symbolic ref before layer 1 (r3742105026)', async () => {
    // A malformed LATER layer used to broadcast (and pay for) the earlier ones
    // before buildLayerRequests threw — and the generic error carried none of
    // the partial-write recovery state.
    const base = buildFileWriteGraph(bytesInput)
    const forward = {
      ...base,
      attestations: [
        ...base.attestations,
        {
          ref: 'bogus',
          layer: 1, // same layer as DATA — an intra-layer reference
          kind: 'PIN' as const,
          schema: SCHEMAS.pin,
          data: '0x' as Hex,
          revocable: true,
          refUID: { ref: 'DATA' },
          dataRefs: [],
        },
      ],
    } as typeof base
    const { ctx, sent } = makeMockChain()
    const err = await submitWriteTier1(forward, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/STRICTLY earlier layer/)
    expect(sent).toHaveLength(0) // nothing paid for
  })

  it('REFUSES a plan with a MISSING symbolic ref, and duplicate ref ids', async () => {
    const base = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain()
    const missing = {
      ...base,
      attestations: base.attestations.map((a) =>
        a.ref === 'placementPin' ? { ...a, refUID: { ref: 'nope' } } : a,
      ),
    } as typeof base
    await expect(submitWriteTier1(missing, ctx)).rejects.toThrowError(
      /no attestation in the plan mints it/,
    )
    const dup = {
      ...base,
      attestations: [...base.attestations, base.attestations[0] as never],
    } as typeof base
    await expect(submitWriteTier1(dup, ctx)).rejects.toThrowError(/more than once/)
  })

  it('REFUSES a non-ANCHOR ancestor tag target BEFORE layer 1 (r3742072004)', async () => {
    // Visibility TAGs for pre-existing ancestors sit in the LAST layer — a bad
    // target reverts only after the file has already been written and paid for.
    const ancestor = uid(0xa17)
    const plan = buildFileWriteGraph({ ...bytesInput, existingAncestorTagUIDs: [ancestor] })
    const { ctx, sent } = makeMockChain()
    const bad = {
      ...ctx,
      publicClient: {
        ...ctx.publicClient,
        async readContract(a: { functionName: string; args?: readonly unknown[] }) {
          if (a.functionName === 'getAttestation' && (a.args as [Hex])[0] === ancestor) {
            return { schema: SCHEMAS.data } // a DATA, not a folder ANCHOR
          }
          return (
            ctx.publicClient as unknown as { readContract: (x: unknown) => Promise<unknown> }
          ).readContract(a)
        },
      },
    } as SubmitContext
    const err = await submitWriteTier1(plan, bad).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/ancestor tag target .* is not an ANCHOR/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a non-ANCHOR Overview system TAG definition BEFORE layer 1 (r3742750213)', async () => {
    // The Overview TAG sits at m+3 — after DATA, the file anchor, mirrors and
    // metadata. writes/overview.ts resolves this definition from the path, but
    // buildFileWriteGraph is EXPORTED, so a direct caller can hand it any
    // well-shaped UID and only find out once the write is paid for.
    const tagDef = uid(0x5a5)
    const plan = buildFileWriteGraph({ ...bytesInput, overviewSystemTagDef: tagDef })
    const { ctx, sent } = makeMockChain()
    const bad = {
      ...ctx,
      publicClient: {
        ...ctx.publicClient,
        async readContract(a: { functionName: string; args?: readonly unknown[] }) {
          if (a.functionName === 'getAttestation' && (a.args as [Hex])[0] === tagDef) {
            return { schema: SCHEMAS.data } // a DATA, not the /tags/system ANCHOR
          }
          return (
            ctx.publicClient as unknown as { readContract: (x: unknown) => Promise<unknown> }
          ).readContract(a)
        },
      },
    } as SubmitContext
    const err = await submitWriteTier1(plan, bad).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(
      /Overview system TAG definition .* is not an ANCHOR/,
    )
    expect(sent).toHaveLength(0) // nothing broadcast
  })

  it('REFUSES an Overview TAG definition that is a VALID anchor but not /tags/system (r3742782644)', async () => {
    // The dangerous case is not a malformed UID — it is a perfectly good tag
    // definition like /tags/nsfw. The TAG mines happily under it, but directory
    // reads resolve the `system` exclusion to the canonical /tags/system anchor,
    // so the README stays visible in filtered listings: the Overview contract
    // quietly unfulfilled rather than loudly broken. "Some ANCHOR" is too weak.
    const otherTagDef = TRANSPORT // a real ANCHOR in this harness, but not /tags/system
    const plan = buildFileWriteGraph({ ...bytesInput, overviewSystemTagDef: otherTagDef })
    const { ctx, sent } = makeMockChain()
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/is not this deployment's \/tags\/system anchor/)
    expect(sent).toHaveLength(0) // nothing broadcast
  })

  it('REFUSES a non-ANCHOR mirror transportDefinition BEFORE layer 1 (r3741671356)', async () => {
    // MirrorResolver only rejects at the layer-2 MIRROR — by then DATA +
    // file-ANCHOR have mined (a paid partial graph).
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    const bad = {
      ...ctx,
      publicClient: {
        ...ctx.publicClient,
        async readContract(a: { functionName: string }) {
          if (a.functionName === 'getAttestation') return { schema: SCHEMAS.data } // not an ANCHOR
          return (
            ctx.publicClient as unknown as { readContract: (x: unknown) => Promise<unknown> }
          ).readContract(a)
        },
      },
    } as SubmitContext
    const err = await submitWriteTier1(plan, bad).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/is not an ANCHOR attestation/)
    expect(sent).toHaveLength(0)
  })

  it('REFUSES a transport anchor outside /transports/', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    const orphan = {
      ...ctx,
      publicClient: {
        ...ctx.publicClient,
        async readContract(a: { functionName: string }) {
          // A real ANCHOR whose parent chain never reaches /transports.
          if (a.functionName === 'getAttestation') {
            return { schema: SCHEMAS.anchor, refUID: ZERO_UID }
          }
          return (
            ctx.publicClient as unknown as { readContract: (x: unknown) => Promise<unknown> }
          ).readContract(a)
        },
      },
    } as SubmitContext
    const err = await submitWriteTier1(plan, orphan).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/not a descendant of \/transports\//)
    expect(sent).toHaveLength(0)
  })

  it('FAILS CLOSED when the context cannot run the authorship read', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    const { ctx, sent } = makeMockChain()
    const bare = {
      ...ctx,
      publicClient: { waitForTransactionReceipt: ctx.publicClient.waitForTransactionReceipt },
    } as SubmitContext
    const err = await submitWriteTier1(plan, bare).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/readContract/)
    expect(sent).toHaveLength(0)
  })

  it('threads the file-ANCHOR symbol and points the PIN at the pre-existing DATA', async () => {
    const plan = buildFileWriteGraph({
      ...hardlinkBase,
      content: { kind: 'hardlink', dataUID: EXISTING_DATA },
    })
    expect(plan.hardlink).toBe(true)

    const { ctx, sent } = makeMockChain()
    const result = await submitWriteTier1(plan, ctx)

    // file-ANCHOR (L2) and placement PIN (L3) → two layer txs.
    expect(sent).toHaveLength(2)
    // No fresh DATA minted (reused pre-existing).
    expect(result.dataUID).toBeUndefined()

    // The PIN refUID is the PRE-EXISTING DATA, and its definition is the mined
    // file-ANCHOR.
    const fileAnchorUID = result.uids.get('fileAnchor')!
    const pinEntry = sent[1].entries[0]
    expect(pinEntry.refUID).toBe(EXISTING_DATA)
    const [def] = pinEnc.decodeData(pinEntry.data) as [Hex]
    expect(def).toBe(fileAnchorUID)
    expect(result.placementPinUID).toBe(result.uids.get('placementPin'))
  })
})

describe('submitWriteTier1 — single-layer plan is one tx (one signature)', () => {
  it('collapses to a single multiAttest when all attestations share a layer', async () => {
    // Construct a synthetic single-layer plan: two independent L2 attestations with
    // no symbolic refs (concrete refUIDs only).
    const plan = {
      hardlink: false,
      attestations: [
        {
          ref: 'a',
          layer: 2 as const,
          kind: 'ANCHOR' as const,
          schema: SCHEMAS.anchor,
          data: new SchemaEncoder(EFS_SCHEMA_FIELDS.anchor).encodeData(['x', ZERO_UID]),
          revocable: false,
          refUID: PARENT,
          dataRefs: [],
        },
        {
          ref: 'b',
          layer: 2 as const,
          kind: 'PIN' as const,
          schema: SCHEMAS.pin,
          data: pinEnc.encodeData([EXISTING_DATA]),
          revocable: true,
          refUID: EXISTING_DATA,
          dataRefs: [],
        },
      ],
    }

    const { ctx, sent } = makeMockChain()
    // No placement PIN in this synthetic plan → submitter throws on the final check,
    // but only AFTER sending the single layer. Assert the single-tx property first.
    await expect(submitWriteTier1(plan, ctx)).rejects.toThrow(/no placement PIN/)
    expect(sent).toHaveLength(1)
    expect(sent[0].entries).toHaveLength(2)
  })
})

describe('submitWriteTier1 — per-layer wrong-chain guard', () => {
  it('re-runs assertChain before EACH layer send; a mid-write switch folds into the no-tx partial error', async () => {
    const plan = buildFileWriteGraph(bytesInput) // 3 dependency layers
    const { ctx, sent } = makeMockChain()
    let checks = 0
    // Two checks run per layer (before the send, before the receipt wait). Layer 1 completes
    // (send-check 1, wait-check 2); the wallet then switches networks, so layer 2's PRE-SEND
    // check (3) fails closed — the dependent layer never broadcasts to the new chain.
    const assertChain = async () => {
      checks += 1
      // +1 vs. the old counts: the PRE-GATE assertion (r3741637985) fires first
      // on any gate-stamped plan (this one carries mirrorTransportUIDs).
      if (checks >= 4) throw Object.assign(new Error('wrong chain'), { code: 'WrongChain' })
    }
    const err = await submitWriteTier1(plan, { ...ctx, assertChain }).catch((e) => e)
    // The pre-send wrong-chain drift is a NO-TX failure for layer 2: it folds into
    // WriteNotSentError (PartialBatchFailure) carrying the landed-UID map + the WrongChain
    // CAUSE — not a bare WrongChain that strips the partial-write recovery context.
    expect(err).toBeInstanceOf(WriteNotSentError)
    const we = err as WriteNotSentError
    expect(we.layer).toBe(2)
    expect(we.code).toBe('PartialBatchFailure')
    expect(we.landed.get('DATA')).toBe(uid(0xd000)) // layer 1 already landed, preserved for recovery
    expect((we.cause as { code?: string })?.code).toBe('WrongChain')
    expect(checks).toBe(4)
    expect(sent).toHaveLength(1) // only layer 1 broadcast; the dependent layer 2 did NOT
  })

  it('re-checks the chain before the receipt wait; a post-send switch is outcome-unknown (mined:false) with the txHash', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    let checks = 0
    // Layer 1's send-check (1) passes and the tx broadcasts; the provider then drifts, so the
    // PRE-WAIT check (2) fails closed. Inside the receipt-wait try, the drift surfaces as the
    // honest "may still mine" outcome carrying the in-flight txHash — never a false revert —
    // so recovery can re-bind and check the hash.
    const assertChain = async () => {
      checks += 1
      if (checks >= 3) throw Object.assign(new Error('wrong chain'), { code: 'WrongChain' })
    }
    const err = await submitWriteTier1(plan, { ...ctx, assertChain }).catch((e) => e)
    expect(err).toBeInstanceOf(WriteRevertedError)
    const we = err as WriteRevertedError
    expect(we.mined).toBe(false) // outcome unknown — the tx may still mine on the deployment chain
    expect(we.txHash).toBe(uid(1)) // layer 1's in-flight hash preserved for recovery
    expect(sent).toHaveLength(1) // layer 1 WAS broadcast
  })

  it('runs assertChain before each layer send AND each receipt wait (2 per layer)', async () => {
    const plan = buildFileWriteGraph(bytesInput) // 3 layers
    const { ctx, sent } = makeMockChain()
    let checks = 0
    await submitWriteTier1(plan, {
      ...ctx,
      assertChain: async () => {
        checks += 1
      },
    })
    expect(sent).toHaveLength(3)
    expect(checks).toBe(7) // 1 pre-gate + (send + receipt wait) per layer
  })
})

describe('submitWriteTier1 — progress-hook isolation', () => {
  it('a throwing onLayer callback does NOT abort the write (all layers still sent)', async () => {
    const plan = buildFileWriteGraph(bytesInput) // 3 layers
    const { ctx, sent } = makeMockChain()
    let fired = 0
    // A reporting-callback bug throwing AFTER a layer mined must not interrupt the remaining
    // irreversible layers — that would manufacture a partial write from UI code.
    const onLayer = () => {
      fired += 1
      throw new Error('progress callback blew up')
    }
    // Resolves (does not reject) and sends every layer despite the throwing hook.
    await expect(submitWriteTier1(plan, { ...ctx, onLayer })).resolves.toBeDefined()
    expect(sent).toHaveLength(3) // all layers broadcast
    expect(fired).toBe(3) // the hook fired (and threw) on each layer, swallowed each time
  })
})

describe('submitWriteTier1 — mid-write cancellation', () => {
  it('a mid-write abort (after a layer landed) folds into the no-tx partial error', async () => {
    const plan = buildFileWriteGraph(bytesInput) // 3 layers
    const controller = new AbortController()
    const { ctx, sent } = makeMockChain()
    // Abort right after layer 1's multiAttest mines — the next layer's pre-send check bails.
    let n = 0
    const origWrite = ctx.walletClient.writeContract
    const walletClient = {
      ...ctx.walletClient,
      writeContract: async (a: Parameters<typeof origWrite>[0]) => {
        const h = await origWrite(a)
        if (++n === 1)
          controller.abort(Object.assign(new Error('user cancelled'), { name: 'AbortError' }))
        return h
      },
    }
    const err = await submitWriteTier1(plan, {
      ...ctx,
      walletClient,
      signal: controller.signal,
    }).catch((e) => e)
    // Already partial (layer 1 landed) → WriteNotSentError carrying the landed map + the
    // AbortError cause, NOT a bare AbortError that strips recovery context.
    expect(err).toBeInstanceOf(WriteNotSentError)
    const we = err as WriteNotSentError
    expect(we.layer).toBe(2)
    expect(we.landed.get('DATA')).toBe(uid(0xd000)) // layer 1 preserved
    expect((we.cause as { name?: string })?.name).toBe('AbortError')
    expect(sent).toHaveLength(1)
  })

  it('an abort before the FIRST layer escapes as a raw AbortError (nothing landed)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain()
    const err = await submitWriteTier1(plan, {
      ...ctx,
      signal: AbortSignal.abort(),
    }).catch((e) => e)
    expect(err).not.toBeInstanceOf(WriteNotSentError) // no partial write to describe
    expect((err as Error).name).toBe('AbortError')
    expect(sent).toHaveLength(0)
  })
})

describe('submitWriteTier1 — partial-write boundary: three distinct failure modes', () => {
  it('writeContract throw → WriteNotSentError (no tx sent, safe retry), prior layers preserved', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    // writeContract THROWS on the SECOND call (layer 2). Layer 1 (DATA) already mined.
    const { ctx, sent } = makeMockChain({ revertOnCall: 2 })

    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    // (a) NO-TX-SENT: the no-tx error, never WriteRevertedError.
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(err).not.toBeInstanceOf(WriteRevertedError)
    const we = err as WriteNotSentError
    expect(we.layer).toBe(2)
    expect(we.code).toBe('PartialBatchFailure')
    // No txHash field — nothing is in flight.
    expect((we as unknown as { txHash?: unknown }).txHash).toBeUndefined()
    // Layer-1 DATA + file-ANCHOR landed before the failure (r3741399511: the
    // anchor shares DATA's layer now — prior-layer refs preserved).
    expect(we.landed.size).toBe(2)
    expect(we.landed.get('DATA')).toBe(uid(0xd000))
    expect(we.landed.has('fileAnchor')).toBe(true)
    // The failed refs are the layer-2 refs (7 of them — the anchor moved to L1).
    expect(we.failedRefs).toHaveLength(7)
    expect(we.failedRefs).toContain('mirror:0')
    // Only one layer tx was sent successfully before the failure.
    expect(sent).toHaveLength(1)
    // r3740820587: layer 1 ALREADY LANDED, so the message must NOT bless a
    // whole-write retry (fs.write does not resume — a retry re-mints layer 1).
    expect(String(we.message)).not.toMatch(/retry is safe/)
    expect(String(we.message)).toMatch(/ALREADY LANDED and fs.write does not resume/)
  })

  it('code-less transport loss at send → WriteSendUnknownError (may still mine), never "not sent" (r3740924421)', async () => {
    // The RPC may have accepted the tx before the connection dropped — no
    // response, no hash. WriteNotSentError's "nothing was broadcast" contract
    // must not be asserted: a retry could duplicate the layer.
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ transportErrorOnCall: 2 })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteSendUnknownError)
    expect(err).not.toBeInstanceOf(WriteNotSentError)
    const we = err as WriteSendUnknownError
    expect(we.layer).toBe(2)
    expect(we.landed.get('DATA')).toBe(uid(0xd000)) // prior layer preserved
    expect(we.refs).toContain('mirror:0') // a layer-2 ref (the anchor now lands in L1)
    expect(String(we.message)).toMatch(/UNKNOWN and it MAY still mine/)
  })

  it("an AMBIGUOUS RPC send error ('already known') is UNKNOWN, never 'not sent' (r3741791441)", async () => {
    // The node answered — but the transaction is already in the mempool and may
    // mine. Claiming it was never broadcast invites a duplicating retry.
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ rpcErrorOnCall: 2 })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteSendUnknownError)
    expect(err).not.toBeInstanceOf(WriteNotSentError)
    expect(String((err as Error).message)).toMatch(/UNKNOWN and it MAY still mine/)
  })

  it('receipt-wait throw after a hash → WriteRevertedError(mined:false) carrying the in-flight txHash', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    // The tx for layer 2 WAS sent (a hash exists), but the receipt wait throws.
    const { ctx, sent } = makeMockChain({ receiptThrowOnCall: 2 })

    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    // (b) TX-SENT / RECEIPT-UNKNOWN.
    expect(err).toBeInstanceOf(WriteRevertedError)
    const we = err as WriteRevertedError
    expect(we.layer).toBe(2)
    // The tx may still mine — outcome unknown.
    expect(we.mined).toBe(false)
    // Carries the in-flight tx hash (call 2 → 0x..02).
    expect(we.txHash).toBe(uid(2))
    // Prior-layer (DATA + file-ANCHOR) refs preserved.
    expect(we.landed.size).toBe(2)
    expect(we.landed.get('DATA')).toBe(uid(0xd000))
    expect(we.failedRefs).toContain('mirror:0')
    // The layer-2 tx WAS broadcast before the receipt wait failed.
    expect(sent).toHaveLength(2)
    expect(String(we.message)).toMatch(/may still mine/)
  })

  it('receipt status:reverted → WriteRevertedError(mined:true) carrying the txHash', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ receiptRevertOnCall: 3 })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    // (c) MINED-REVERTED.
    expect(err).toBeInstanceOf(WriteRevertedError)
    const we = err as WriteRevertedError
    expect(we.layer).toBe(3)
    expect(we.mined).toBe(true)
    // Carries the mined tx hash (call 3 → 0x..03).
    expect(we.txHash).toBe(uid(3))
    // Layers 1 + 2 landed (2 + 7 = 9 refs) — prior-layer refs preserved.
    expect(we.landed.size).toBe(9)
    expect(String(we.message)).toMatch(/mined and reverted/)
  })
})

describe('wallet -32603 "Internal JSON-RPC error" is not a revert (duplicate-send risk)', () => {
  // The submitter half of the matrix in errors.test.ts: each wallet shape goes
  // through viem's real writeContract wrapping, then into the layered submitter.
  const contentTypeSlot = { name: 'contentType', forSchema: SCHEMAS.property, uid: uid(0x6a11) }
  for (const [label, shape] of AMBIGUOUS_SEND_ERRORS) {
    it(`${label} → WriteSendUnknownError, never WriteNotSentError, no resend`, async () => {
      const plan = buildFileWriteGraph(bytesInput)
      const error = await viemSendError(shape)
      // A rival also claims a planned slot as call 2 arrives, so `slotRaceExplains`
      // WOULD explain a refusal: the resend branch must still not fire for an
      // ambiguous send (the first tx may be in the mempool and mine).
      const { ctx, sent } = makeMockChain({
        slotRace: { call: 2, slot: contentTypeSlot, as: 'reverted' },
        sendErrorOnCall: { call: 2, error },
      })
      const err = await submitWriteTier1(plan, ctx).catch((e) => e)
      expect(err).toBeInstanceOf(WriteSendUnknownError)
      expect(err).not.toBeInstanceOf(WriteNotSentError)
      expect((err as WriteSendUnknownError).layer).toBe(2)
      expect(sent).toHaveLength(1) // layer 1 only; layer 2 never re-sent
    })
  }

  for (const [label, shape] of REVERT_SEND_ERRORS) {
    it(`control: ${label} → WriteNotSentError (a definite refusal)`, async () => {
      const plan = buildFileWriteGraph(bytesInput)
      const { ctx } = makeMockChain({
        sendErrorOnCall: { call: 2, error: await viemSendError(shape) },
      })
      const err = await submitWriteTier1(plan, ctx).catch((e) => e)
      expect(err).toBeInstanceOf(WriteNotSentError)
    })
  }

  for (const [label, sendErr, retryErr] of MASKED_SEND_ERRORS) {
    it(`${label} → WriteSendUnknownError, never WriteNotSentError`, async () => {
      const plan = buildFileWriteGraph(bytesInput)
      const error = await viemSendError(sendErr, retryErr)
      const { ctx, sent } = makeMockChain({ sendErrorOnCall: { call: 2, error } })
      const err = await submitWriteTier1(plan, ctx).catch((e) => e)
      expect(err).toBeInstanceOf(WriteSendUnknownError)
      expect(err).not.toBeInstanceOf(WriteNotSentError)
      expect(sent).toHaveLength(1)
    })
  }

  it('control: a user rejection (4001) → WriteNotSentError', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const error = await viemSendError({ code: 4001, message: 'User rejected the request.' })
    const { ctx } = makeMockChain({ sendErrorOnCall: { call: 2, error } })
    const err = await submitWriteTier1(plan, ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
  })
})

// ── Gas ceiling (ADR-0024): split a layer's multiAttest under maxBatchGas ─────

describe('submitWriteTier1 — per-chain gas ceiling (maxBatchGas, ADR-0024)', () => {
  // Rough live-Sepolia record prices (scripts/gas-survey RESULTS.md, rounded).
  const sepoliaLike = (e: { schema: Hex }): bigint => {
    switch (e.schema) {
      case SCHEMAS.data:
        return 900_000n
      case SCHEMAS.anchor:
        return 3_000_000n
      case SCHEMAS.mirror:
        return 2_400_000n
      case SCHEMAS.property:
        return 1_300_000n
      case SCHEMAS.pin:
        return 4_000_000n
      default:
        return 3_900_000n
    }
  }
  const CEILING = 15_000_000n
  const withCeiling = (ctx: SubmitContext, maxBatchGas = CEILING): SubmitContext => ({
    ...ctx,
    maxBatchGas,
  })
  const minted = (i: number) => uid(0xd000 + i)
  const definitionOf = (data: Hex) => (pinEnc.decodeData(data)[0] as string).toLowerCase()
  const L2_REFS = [
    'mirror:0',
    'anchor:contentType',
    'prop:contentType',
    'anchor:contentHash',
    'prop:contentHash',
    'anchor:size',
    'prop:size',
  ]

  it('no policy ⇒ zero estimate calls and the exact same sends as a client without the method', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const a = makeMockChain()
    const b = makeMockChain({ omitEstimate: true })
    await submitWriteTier1(plan, a.ctx)
    await submitWriteTier1(plan, b.ctx)
    expect(a.estimates).toHaveLength(0)
    expect(a.sent).toHaveLength(3)
    expect(
      JSON.stringify(
        a.sent.map((l) => l.args),
        (_k, v) => (typeof v === 'bigint' ? `${v}n` : v),
      ),
    ).toBe(
      JSON.stringify(
        b.sent.map((l) => l.args),
        (_k, v) => (typeof v === 'bigint' ? `${v}n` : v),
      ),
    )
  })

  it('the graph already emits the placement PIN LAST in its layer (no-policy path unchanged)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const pinLayer = plan.attestations.find((a) => a.ref === REF.PLACEMENT_PIN)?.layer
    const layerRefs = plan.attestations.filter((a) => a.layer === pinLayer).map((a) => a.ref)
    expect(layerRefs.at(-1)).toBe(REF.PLACEMENT_PIN)
    const { ctx, sent } = makeMockChain()
    await submitWriteTier1(plan, ctx)
    const last = sent[2]?.entries.at(-1)
    expect(last?.refUID).toBe(minted(0)) // the DATA
    expect(definitionOf(last?.data as Hex)).toBe(minted(1).toLowerCase()) // the file ANCHOR
  })

  it('splits over-ceiling layers in emission order and threads part UIDs into the next layer', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent, estimates, estimateAccounts } = makeMockChain({ gasOf: sepoliaLike })
    const result = await submitWriteTier1(plan, withCeiling(ctx))

    // L1 whole; L2 (15.3M) as MIRROR + 3 key ANCHORs, then 3 PROPERTYs; L3 (16M) as 2 + 2.
    expect(sent.map((l) => l.entries.length)).toEqual([2, 4, 3, 2, 2])
    expect(sent[1]?.entries.map((e) => e.schema)).toEqual([
      SCHEMAS.mirror,
      SCHEMAS.anchor,
      SCHEMAS.anchor,
      SCHEMAS.anchor,
    ])
    expect(sent[2]?.entries.every((e) => e.schema === SCHEMAS.property)).toBe(true)
    // Estimates: L1 once; L2 7 → 4, then the remaining 3 (all sized before any is
    // sent), then the 3 again right before they go; L3 4 → 2, the remaining 2, and
    // those 2 again before they go.
    expect(estimates.map((e) => e.length)).toEqual([2, 7, 4, 3, 3, 4, 2, 2, 2])
    // Estimated as the signing account.
    expect(new Set(estimateAccounts)).toEqual(new Set([ACCOUNT]))

    // Mint order: DATA d000, fileAnchor d001 | mirror d002, anchors d003–d005 |
    // props d006–d008 | pin:contentType d009, pin:contentHash d00a | pin:size d00b, placement d00c.
    expect(result.uids.get(REF.keyAnchor('contentType'))).toBe(minted(3))
    expect(result.uids.get(REF.property('contentType'))).toBe(minted(6))
    // The binding PIN in L3 part 1 threads BOTH L2 parts: definition from part 1, refUID from part 2.
    const ctPin = sent[3]?.entries[0]
    expect(ctPin?.refUID).toBe(minted(6))
    expect(definitionOf(ctPin?.data as Hex)).toBe(minted(3).toLowerCase())
    expect(result.placementPinUID).toBe(minted(12))
    expect(result.layerTxHashes).toHaveLength(5)
  })

  it('keeps the placement PIN in the LAST part of its layer', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike })
    await submitWriteTier1(plan, withCeiling(ctx))
    const pinParts = sent.filter((l) => l.entries.every((e) => e.schema === SCHEMAS.pin))
    expect(pinParts).toHaveLength(2)
    // Part 1 holds only binding PINs (refUID = a PROPERTY, never the DATA).
    expect(pinParts[0]?.entries.some((e) => e.refUID === minted(0))).toBe(false)
    const last = pinParts[1]?.entries.at(-1)
    expect(last?.refUID).toBe(minted(0))
    expect(definitionOf(last?.data as Hex)).toBe(minted(1).toLowerCase())
  })

  it("moves a hand-built plan's placement PIN to the last part — only under a ceiling", async () => {
    const built = buildFileWriteGraph(bytesInput)
    const pin = built.attestations.find((a) => a.ref === REF.PLACEMENT_PIN)
    if (pin === undefined) throw new Error('fixture: no placement PIN')
    // Put the placement PIN FIRST in its layer (a valid plan: same layer, same refs).
    const firstPinAt = built.attestations.findIndex((a) => a.layer === pin.layer)
    const rest = built.attestations.filter((a) => a !== pin)
    const plan = {
      ...built,
      attestations: [...rest.slice(0, firstPinAt), pin, ...rest.slice(firstPinAt)],
    }

    const plain = makeMockChain({ gasOf: sepoliaLike })
    await submitWriteTier1(plan, plain.ctx)
    expect(plain.sent[2]?.entries[0]?.refUID).toBe(minted(0)) // no policy: plan order kept

    const split = makeMockChain({ gasOf: sepoliaLike })
    await submitWriteTier1(plan, withCeiling(split.ctx))
    expect(split.sent.map((l) => l.entries.length)).toEqual([2, 4, 3, 2, 2])
    expect(split.sent[3]?.entries.some((e) => e.refUID === minted(0))).toBe(false)
    expect(split.sent[4]?.entries.at(-1)?.refUID).toBe(minted(0))
  })

  it('halves repeatedly, down to single attestations, re-estimating each remainder', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike })
    const result = await submitWriteTier1(plan, withCeiling(ctx, 6_000_000n))
    // L2: 7 → 4 → 2 (MIRROR + ANCHOR, 5.4M); rest 5 → 3 → 2 (2 ANCHORs, 6.0M); rest 3 PROPERTYs.
    // L3: each 4M PIN alone.
    expect(sent.map((l) => l.entries.length)).toEqual([2, 2, 2, 3, 1, 1, 1, 1])
    expect(sent.at(-1)?.entries[0]?.refUID).toBe(minted(0)) // placement PIN last
    expect(result.layers.map((l) => l.layer)).toEqual([1, 2, 2, 2, 3, 3, 3, 3])
  })

  it('one attestation over the ceiling ⇒ WriteNotSentError(GasCeilingExceeded), nothing sent in its layer', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({
      gasOf: (e) => (e.schema === SCHEMAS.mirror ? 20_000_000n : sepoliaLike(e)),
    })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1) // only L1; nothing of L2
    const w = err as WriteNotSentError
    expect(w.layer).toBe(2)
    expect([...w.failedRefs].sort()).toEqual([...L2_REFS].sort())
    expect([...w.landed.keys()]).toEqual([REF.DATA, REF.FILE_ANCHOR])
    const cause = w.cause as GasCeilingExceeded
    expect(cause).toBeInstanceOf(GasCeilingExceeded)
    expect(cause.code).toBe('GasCeilingExceeded')
    expect(cause.ref).toBe('mirror:0')
    expect(cause.estimate).toBe(20_000_000n)
    expect(cause.ceiling).toBe(15_978_300n)
  })

  it('a lone attestation over the split target but inside 5% headroom is sent; one gas over is not', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const mirrorAt = (gas: bigint) =>
      makeMockChain({ gasOf: (e) => (e.schema === SCHEMAS.mirror ? gas : sepoliaLike(e)) })
    const at = mirrorAt(15_978_300n)
    await submitWriteTier1(plan, withCeiling(at.ctx))
    const mirrorPart = at.sent.find((l) => l.entries.some((e) => e.schema === SCHEMAS.mirror))
    expect(mirrorPart?.entries).toHaveLength(1)
    expect(mirrorPart?.args.gas).toBe(16_777_216n)

    const over = mirrorAt(15_978_301n)
    const err = await submitWriteTier1(plan, withCeiling(over.ctx)).catch((e) => e)
    expect((err as WriteNotSentError).cause).toBeInstanceOf(GasCeilingExceeded)
    expect(((err as WriteNotSentError).cause as GasCeilingExceeded).ref).toBe('mirror:0')
    expect(over.sent).toHaveLength(1) // only L1; nothing of L2
  })

  it('a split target above the headroom limit still never sends a part over 15,978,300', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: () => 9_000_000n })
    await submitWriteTier1(plan, withCeiling(ctx, 30_000_000n))
    for (const l of sent) expect(BigInt(l.entries.length) * 9_000_000n <= 15_978_300n).toBe(true)
    expect(sent.every((l) => l.entries.length === 1)).toBe(true)
  })

  it('a failed estimate of several records halves instead of stopping (S1)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike, estimateThrowOnCall: 2 })
    await submitWriteTier1(plan, withCeiling(ctx))
    // L2's 7-record estimate failed; its first half (4) estimated and went first.
    expect(sent.map((l) => l.entries.length)).toEqual([2, 4, 3, 2, 2])
  })

  it('a node that refuses to estimate over its own gas cap still gets split', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const NODE_CAP = 12_000_000n
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (entries) => {
        const gas = entries.reduce((sum, e) => sum + sepoliaLike(e), 0n)
        if (gas > NODE_CAP) {
          throw Object.assign(new Error(`gas required exceeds allowance (${NODE_CAP})`), {
            code: -32000,
          })
        }
      },
    })
    await submitWriteTier1(plan, withCeiling(ctx))
    expect(sent.map((l) => l.entries.length)).toEqual([2, 4, 3, 2, 2])
  })

  it('a single record that cannot be estimated ⇒ WriteNotSentError(GasEstimateFailed)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent, estimates } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (entries) => {
        if (entries.some((e) => e.schema === SCHEMAS.mirror)) throw nodeInternalError()
      },
    })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    // 7 → 4 → 2 → 1 (the MIRROR alone), every one refused.
    expect(estimates.slice(1).map((e) => e.length)).toEqual([7, 4, 2, 1])
    const w = err as WriteNotSentError
    expect(w.layer).toBe(2)
    expect([...w.failedRefs].sort()).toEqual([...L2_REFS].sort())
    expect(w.notSentRefs).toEqual([])
    expect(w.landed.size).toBe(2)
    expect(w.cause).toBeInstanceOf(GasEstimateFailed)
    expect((w.cause as GasEstimateFailed).code).toBe('GasEstimateFailed')
    expect((w.cause as GasEstimateFailed).refs).toEqual(['mirror:0'])
    expect(String(((w.cause as Error).cause as Error).message)).toMatch(/internal error/)
  })

  it('a node that cannot estimate at all fails the FIRST layer with nothing sent', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: () => {
        throw new Error('fetch failed: estimate socket hang up')
      },
    })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect((err as WriteNotSentError).landed.size).toBe(0)
    expect((err as WriteNotSentError).cause).toBeInstanceOf(GasEstimateFailed)
    expect(sent).toHaveLength(0)
  })

  it('an estimate revert the slot race does not explain is reported as the revert itself', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const revert = new ContractFunctionRevertedError({
      abi: [],
      functionName: 'multiAttest',
      message: 'InvalidTransport()',
    })
    const { ctx, sent, estimates } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (_entries, n) => {
        if (n === 2) throw revert
      },
    })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    expect(estimates).toHaveLength(2) // a revert is not halved
    expect((err as WriteNotSentError).cause).toBe(revert)
  })

  it('a missing estimateContractGas fails CLOSED before anything is sent', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ omitEstimate: true })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(0)
    expect((err as WriteNotSentError).cause).toBeInstanceOf(GasEstimateFailed)
    expect(String(((err as WriteNotSentError).cause as Error).message)).toMatch(
      /no estimateContractGas/,
    )
  })

  it('refuses a non-positive maxBatchGas before layer 1', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent, estimates } = makeMockChain()
    const err = await submitWriteTier1(plan, withCeiling(ctx, 0n)).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(sent).toHaveLength(0)
    expect(estimates).toHaveLength(0)
  })

  it('a refused send in part 2 ⇒ landed includes part 1, failedRefs are part 2 only', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ gasOf: sepoliaLike, revertOnCall: 3 })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    const w = err as WriteNotSentError
    expect(w.layer).toBe(2)
    expect(w.failedRefs).toEqual(['prop:contentType', 'prop:contentHash', 'prop:size'])
    expect(w.notSentRefs).toEqual([]) // the last part: nothing of the layer after it
    expect([...w.landed.keys()]).toEqual([
      REF.DATA,
      REF.FILE_ANCHOR,
      'mirror:0',
      'anchor:contentType',
      'anchor:contentHash',
      'anchor:size',
    ])
  })

  it('a mined revert in the last PIN part leaves the file unplaced, carrying the earlier part', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ gasOf: sepoliaLike, receiptRevertOnCall: 5 })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteRevertedError)
    const w = err as WriteRevertedError
    expect(w.mined).toBe(true)
    expect(w.layer).toBe(3)
    expect(w.failedRefs).toEqual(['pin:size', REF.PLACEMENT_PIN])
    expect(w.notSentRefs).toEqual([])
    expect(w.landed.has('pin:contentType')).toBe(true)
    expect(w.landed.has(REF.PLACEMENT_PIN)).toBe(false)
  })

  it('a refused FIRST PIN part names the rest of the layer, placement PIN included, as not sent (M1)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike, revertOnCall: 4 })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(3)
    const w = err as WriteNotSentError
    expect(w.layer).toBe(3)
    expect(w.failedRefs).toEqual(['pin:contentType', 'pin:contentHash'])
    expect(w.notSentRefs).toEqual(['pin:size', REF.PLACEMENT_PIN])
    expect(w.message).toMatch(/rest of this layer was NOT sent \(2 attestation\(s\): pin:size, /)
  })

  it('every failure after the split carries notSentRefs: reverted, send-unknown (M1)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const props = ['prop:contentType', 'prop:contentHash', 'prop:size']
    const reverted = await submitWriteTier1(
      plan,
      withCeiling(makeMockChain({ gasOf: sepoliaLike, receiptRevertOnCall: 2 }).ctx),
    ).catch((e) => e)
    expect(reverted).toBeInstanceOf(WriteRevertedError)
    expect((reverted as WriteRevertedError).failedRefs).toHaveLength(4)
    expect((reverted as WriteRevertedError).notSentRefs).toEqual(props)

    const unknown = await submitWriteTier1(
      plan,
      withCeiling(makeMockChain({ gasOf: sepoliaLike, transportErrorOnCall: 2 }).ctx),
    ).catch((e) => e)
    expect(unknown).toBeInstanceOf(WriteSendUnknownError)
    expect((unknown as WriteSendUnknownError).refs).toHaveLength(4)
    expect((unknown as WriteSendUnknownError).notSentRefs).toEqual(props)
  })

  it('notSentRefs on the remaining post-split paths: receipt unknown, UIDs unknown (M1)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const props = ['prop:contentType', 'prop:contentHash', 'prop:size']
    const unconfirmed = await submitWriteTier1(
      plan,
      withCeiling(makeMockChain({ gasOf: sepoliaLike, receiptThrowOnCall: 2 }).ctx),
    ).catch((e) => e)
    expect(unconfirmed).toBeInstanceOf(WriteRevertedError)
    expect((unconfirmed as WriteRevertedError).mined).toBe(false)
    expect((unconfirmed as WriteRevertedError).notSentRefs).toEqual(props)

    const uidsUnknown = await submitWriteTier1(
      plan,
      withCeiling(makeMockChain({ gasOf: sepoliaLike, dropLastLogOnCall: 2 }).ctx),
    ).catch((e) => e)
    expect(uidsUnknown).toBeInstanceOf(WriteUidsUnknownError)
    expect((uidsUnknown as WriteUidsUnknownError).mintedRefs).toHaveLength(4)
    expect((uidsUnknown as WriteUidsUnknownError).notSentRefs).toEqual(props)
  })

  it('sends every part with an explicit gas limit: its estimate + 20%, at most 2^24', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike })
    await submitWriteTier1(plan, withCeiling(ctx))
    expect(sent.map((l) => l.entries.length)).toEqual([2, 4, 3, 2, 2])
    for (const l of sent) {
      const estimate = l.entries.reduce((sum, e) => sum + sepoliaLike(e), 0n)
      const expected = (estimate * 6n) / 5n < 2n ** 24n ? (estimate * 6n) / 5n : 2n ** 24n
      expect(l.args.gas).toBe(expected)
      expect((l.args.gas ?? 0n) <= 2n ** 24n).toBe(true)
    }
  })

  it('a part estimated at the full 15M ceiling is sent with exactly 2^24', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({ gasOf: () => 7_500_000n })
    await submitWriteTier1(plan, withCeiling(ctx))
    expect(sent[0]?.entries).toHaveLength(2) // 2 × 7.5M = 15M: fits, sent whole
    expect(sent[0]?.args.gas).toBe(16_777_216n)
  })

  // ── Real error shapes (viem's own http/fallback transports, not made-up errors) ──
  // The MIRROR's layer (L2) is estimated through a real viem client whose node answers
  // with each shape; every other layer estimates normally. Each case asserts whether the
  // batch was halved (the estimate sizes), what was sent, the error class and its text.
  type NodeAnswer =
    | { error: { code: number; message: string; data?: Hex } }
    | { status: number; error?: { code: number; message: string } }
    | 'hang'
  const httpNode = (a: NodeAnswer, i: number) =>
    http(`http://127.0.0.${i + 1}:1`, {
      retryCount: 0,
      timeout: 100,
      fetchFn: async (_url, init) => {
        const { id } = JSON.parse(String(init?.body)) as { id: number }
        if (a === 'hang') {
          return new Promise<Response>((_res, rej) =>
            init?.signal?.addEventListener('abort', () => rej(init.signal?.reason)),
          )
        }
        if ('status' in a) {
          // A provider answers a rate limit either as plain text or as a JSON-RPC body.
          if (a.error === undefined) return new Response('rate limited', { status: a.status })
          return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: a.error }), {
            status: a.status,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: a.error }), {
          headers: { 'content-type': 'application/json' },
        })
      },
    })
  const realNode = (answers: NodeAnswer[]) =>
    createPublicClient({
      chain: sepolia,
      transport:
        answers.length === 1
          ? httpNode(answers[0] as NodeAnswer, 0)
          : fallback(answers.map(httpNode), { retryCount: 0 }),
    })
  /** The mock chain, with every estimate of a batch holding the MIRROR sent to a real node. */
  const answeringL2 = (
    answers: NodeAnswer[],
    failWhen = (e: { schema: Hex }[]) => e.some((x) => x.schema === SCHEMAS.mirror),
    via: 'contract' | 'raw' = 'contract',
  ) => {
    const chain = makeMockChain({ gasOf: sepoliaLike })
    const base = chain.ctx.publicClient.estimateContractGas
    if (base === undefined) throw new Error('mock has no estimate')
    const node = realNode(answers)
    const estimateContractGas: typeof base = async (args) => {
      const gas = await base(args) // records the batch in chain.estimates
      const entries = args.args[0].flatMap((r) => r.data.map(() => ({ schema: r.schema })))
      if (!failWhen(entries)) return gas
      if (via === 'raw') {
        // A wrapper that estimates the encoded call itself: viem leaves the revert
        // undecoded (ExecutionRevertedError); the selector is only on the inner RpcRequestError.
        return node.estimateGas({
          account: '0x0000000000000000000000000000000000000001',
          to: '0x0000000000000000000000000000000000000002',
          data: '0x',
        })
      }
      return node.estimateContractGas(args as Parameters<typeof node.estimateContractGas>[0])
    }
    return {
      ...chain,
      ctx: withCeiling({
        ...chain.ctx,
        publicClient: { ...chain.ctx.publicClient, estimateContractGas },
      }),
    }
  }
  const REASON_DATA =
    `0x08c379a0${encodeAbiParameters([{ type: 'string' }], ['Nope']).slice(2)}` as Hex
  const NAMED_REVERT = {
    error: { code: 3, message: 'execution reverted: Nope', data: REASON_DATA },
  }
  const l2Sizes = (estimates: readonly unknown[][]) => estimates.slice(1).map((e) => e.length)
  const notSent = async (answers: NodeAnswer[]) => {
    const { ctx, sent, estimates } = answeringL2(answers)
    const err = await submitWriteTier1(buildFileWriteGraph(bytesInput), ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    const w = err as WriteNotSentError
    expect(w.layer).toBe(2)
    expect(w.message).toMatch(/never broadcast/)
    expect(sent).toHaveLength(1) // L1 only: nothing of the MIRROR's layer
    return { w, sizes: l2Sizes(estimates) }
  }
  const revertReason = (e: unknown) =>
    (
      (e as BaseError).walk(
        (x) => x instanceof ContractFunctionRevertedError,
      ) as ContractFunctionRevertedError | null
    )?.reason

  it('real shape — code 3 with a reason: stops at once, reported as the revert; the reason stays on .cause', async () => {
    const { w, sizes } = await notSent([NAMED_REVERT])
    expect(sizes).toEqual([7])
    expect(w.message).toMatch(/Contract reverted with Error\(<string, 4 chars>\)\./)
    // Deliberately not echoed into SDK text (#24 security review); the full reason is on .cause.
    expect(w.message).not.toMatch(/Nope/)
    expect(revertReason(w.cause)).toBe('Nope')
  })

  it('real shape — code 3 with a custom-error selector: stops at once, named in the text', async () => {
    const { w, sizes } = await notSent([
      {
        error: {
          code: 3,
          message: 'execution reverted',
          data: toFunctionSelector('InvalidSchema()'),
        },
      },
    ])
    expect(sizes).toEqual([7])
    expect(w.message).toMatch(/revert: InvalidSchema/)
  })

  for (const [name, answer, detail] of [
    [
      '-32000 bare "execution reverted"',
      { error: { code: -32000, message: 'execution reverted' } },
      /Execution reverted for an unknown reason/,
    ],
    [
      // A wallet or proxy that puts a 32-byte tx hash in `data`: not ABI revert data.
      '-32603 carrying a tx hash in data',
      {
        error: {
          code: -32603,
          message: 'Internal error',
          data: `0x${'ab'.repeat(32)}`,
        },
      },
      /./,
    ],
    [
      "-32000 at the node's gas cap",
      { error: { code: -32000, message: 'gas required exceeds allowance (16777216)' } },
      /gas required exceeds allowance/,
    ],
    [
      '-32603 internal error',
      { error: { code: -32603, message: 'internal error' } },
      /internal error/,
    ],
  ] as const) {
    it(`real shape — ${name}: halved down to the MIRROR alone, then GasEstimateFailed`, async () => {
      const { w, sizes } = await notSent([answer])
      expect(sizes).toEqual([7, 4, 2, 1])
      expect(w.cause).toBeInstanceOf(GasEstimateFailed)
      expect((w.cause as GasEstimateFailed).refs).toEqual(['mirror:0'])
      expect((w.cause as GasEstimateFailed).message).toMatch(/the estimate call failed/)
      expect((w.cause as GasEstimateFailed).message).toMatch(detail)
    })
  }

  for (const [name, answers, text] of [
    [
      '-32000 insufficient funds',
      [
        {
          error: {
            code: -32000,
            message: 'insufficient funds for gas * price + value: balance 0, tx cost 1, overshot 1',
          },
        },
      ],
      /cannot pay for this gas/,
    ],
    ['HTTP 429', [{ status: 429 }], /no RPC endpoint answered/],
    // viem ≥ 2.52 returns a non-2xx JSON-RPC body as that RPC error, not HttpRequestError.
    [
      'HTTP 429 with a JSON-RPC body (Alchemy-style code 429)',
      [{ status: 429, error: { code: 429, message: 'Your app has exceeded its capacity' } }],
      /no RPC endpoint answered/,
    ],
    [
      '-32005 limit exceeded (Infura-style)',
      [{ error: { code: -32005, message: 'project ID request rate exceeded' } }],
      /no RPC endpoint answered/,
    ],
    ['a timeout', ['hang'], /no RPC endpoint answered/],
    // viem's fallback keeps only the LAST endpoint's error: a revert worded outside
    // /execution reverted/ (here a Nethermind-style -32015) then a 429 reads as unanswered.
    [
      'fallback: an odd-worded revert, then a 429',
      [
        { error: { code: -32015, message: 'VM execution error.', data: REASON_DATA } },
        { status: 429 },
      ],
      /no RPC endpoint answered/,
    ],
  ] as const) {
    it(`real shape — ${name}: stops at once (no halving), GasEstimateFailed, nothing in the layer sent`, async () => {
      const { w, sizes } = await notSent([...answers] as NodeAnswer[])
      expect(sizes).toEqual([7])
      expect(w.cause).toBeInstanceOf(GasEstimateFailed)
      expect((w.cause as GasEstimateFailed).refs).toHaveLength(7)
      expect((w.cause as GasEstimateFailed).message).toMatch(text)
    })
  }

  it('real shape — fallback: a standard revert, then a 429: viem stops at the revert, so it is reported as the revert', async () => {
    const { w, sizes } = await notSent([NAMED_REVERT, { status: 429 }])
    expect(sizes).toEqual([7])
    expect(revertReason(w.cause)).toBe('Nope')
  })

  it('a LATER part of a layer that cannot be sent stops the layer before ANY part of it is sent', async () => {
    // Ceiling 6M splits L3 into single PINs. The placement PIN (always last) alone is
    // 16M, over the 15,978,300 single-send limit. Every L3 part is estimated before the
    // first is sent, so not one PIN goes out; estimating part by part would have sent
    // three PINs and then refused the placement.
    const plan = buildFileWriteGraph(bytesInput)
    const isPlacement = (e: { schema: Hex; refUID: Hex }) =>
      e.schema === SCHEMAS.pin && e.refUID === minted(0)
    const { ctx, sent } = makeMockChain({
      gasOf: (e) => (isPlacement(e as { schema: Hex; refUID: Hex }) ? 16_000_000n : sepoliaLike(e)),
    })
    const err = await submitWriteTier1(plan, withCeiling(ctx, 6_000_000n)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect((err as WriteNotSentError).layer).toBe(3)
    expect((err as WriteNotSentError).cause).toBeInstanceOf(GasCeilingExceeded)
    // L1 and L2's three parts landed; NOT ONE of L3's four PINs was sent.
    expect(sent.map((l) => l.entries.length)).toEqual([2, 2, 2, 3])
  })

  it('a slot race on a sent part plans the rest of the layer again, in order', async () => {
    // L2 splits at 6M; its first part reverts on chain because a planned anchor slot was
    // claimed. The anchor is rebound and the WHOLE remainder is partitioned again, so
    // the raced part's records go next, not after parts queued for the old remainder.
    const plan = buildFileWriteGraph(bytesInput)
    const slot = { name: 'contentType', forSchema: SCHEMAS.property, uid: uid(0x6a13) }
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      slotRace: { call: 2, slot, as: 'reverted' },
    })
    const result = await submitWriteTier1(plan, withCeiling(ctx, 6_000_000n))
    expect(result.reused.get(REF.keyAnchor('contentType'))).toBe(slot.uid)
    expect(result.revertedAttemptTxHashes).toHaveLength(1)
    // The emission order of L2 after the race: the MIRROR first, in the first part again.
    const l2 = sent.slice(1, -4)
    expect(l2[0]?.entries.some((e) => e.schema === SCHEMAS.mirror)).toBe(true)
    expect(l2[1]?.entries.some((e) => e.schema === SCHEMAS.mirror)).toBe(true)
  })

  it('real shape — an undecoded custom error (raw estimateGas): the selector on the inner RpcRequestError stops at once', async () => {
    const { ctx, sent, estimates } = answeringL2([NAMED_REVERT], undefined, 'raw')
    const err = await submitWriteTier1(buildFileWriteGraph(bytesInput), ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    expect(l2Sizes(estimates)).toEqual([7])
    // viem did not decode it: no ContractFunctionRevertedError in the chain.
    expect(revertReason((err as WriteNotSentError).cause)).toBeUndefined()
  })

  it('a client outside viem: a code-less error (ethers puts a string code there) is halved, not called unanswered', async () => {
    const { ctx, sent, estimates } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (entries) => {
        if (entries.some((e) => e.schema === SCHEMAS.mirror)) {
          throw Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION' })
        }
      },
    })
    const err = await submitWriteTier1(buildFileWriteGraph(bytesInput), withCeiling(ctx)).catch(
      (e) => e,
    )
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    expect(estimates.slice(1).map((e) => e.length)).toEqual([7, 4, 2, 1])
    expect((err as WriteNotSentError).cause).toBeInstanceOf(GasEstimateFailed)
    expect(((err as WriteNotSentError).cause as GasEstimateFailed).message).toMatch(
      /the estimate call failed/,
    )
  })

  // bytesInput under sepoliaLike sizes L2 as 7 → 4 + 3: estimate 5 is the 3-record part
  // again, right before it is sent (the 4 have landed by then).
  it('a later part is estimated again right before it is sent: a revert then stops it unsent', async () => {
    const { ctx, sent, estimates } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (_entries, n) => {
        if (n === 5) {
          throw new ContractFunctionRevertedError({
            abi: [],
            functionName: 'multiAttest',
            message: 'InvalidTransport()',
          })
        }
      },
    })
    const err = await submitWriteTier1(buildFileWriteGraph(bytesInput), withCeiling(ctx)).catch(
      (e) => e,
    )
    expect(err).toBeInstanceOf(WriteNotSentError)
    const w = err as WriteNotSentError
    expect(w.layer).toBe(2)
    expect(estimates.map((e) => e.length)).toEqual([2, 7, 4, 3, 3])
    expect(sent.map((l) => l.entries.length)).toEqual([2, 4]) // the 3 never went
    expect(w.landed.size).toBe(2 + 4)
    expect(w.cause).toBeInstanceOf(ContractFunctionRevertedError)
  })

  it('a later part that no longer fits when estimated again plans the rest of the layer again', async () => {
    let call = 0
    const { ctx, sent, estimates } = makeMockChain({
      // The re-estimate of the 3-record part (call 5) comes back at 6M a record (18M).
      gasOf: (e) => (call === 5 ? 6_000_000n : sepoliaLike(e)),
      estimateHook: (_entries, n) => {
        call = n
      },
    })
    await submitWriteTier1(buildFileWriteGraph(bytesInput), withCeiling(ctx))
    // 3 (over) → 2: the part changed, so the remaining 3 are sized again (and fit).
    expect(estimates.slice(0, 7).map((e) => e.length)).toEqual([2, 7, 4, 3, 3, 2, 3])
    expect(sent.slice(0, 3).map((l) => l.entries.length)).toEqual([2, 4, 3])
  })

  it('a later part goes with the gas limit of its fresh estimate, not the stale one', async () => {
    let call = 0
    const { ctx, sent } = makeMockChain({
      // The 3 PROPERTYs were sized at 3.9M; right before sending they estimate 13.5M.
      gasOf: (e) => (call === 5 ? 4_500_000n : sepoliaLike(e)),
      estimateHook: (_entries, n) => {
        call = n
      },
    })
    await submitWriteTier1(buildFileWriteGraph(bytesInput), withCeiling(ctx))
    expect(sent[2]?.entries).toHaveLength(3)
    expect(sent[2]?.args.gas).toBe(16_200_000n) // 13.5M × 1.2, not 3.9M × 1.2
  })

  it('a client outside viem: an EIP-1193-shaped { code: 3, data } revert stops at once as the revert', async () => {
    // SubmitPublicClient is structural, so a non-viem client can throw the bare JSON-RPC
    // error object. It carries a code and revert data: a named revert, never halved.
    const { ctx, sent, estimates } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (entries) => {
        if (entries.some((e) => e.schema === SCHEMAS.mirror)) {
          throw Object.assign(new Error('execution reverted: Nope'), { code: 3, data: REASON_DATA })
        }
      },
    })
    const err = await submitWriteTier1(buildFileWriteGraph(bytesInput), withCeiling(ctx)).catch(
      (e) => e,
    )
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    expect(estimates.slice(1).map((e) => e.length)).toEqual([7])
    expect((err as WriteNotSentError).message).toMatch(/never broadcast/)
  })

  it('without a ceiling no gas field is sent (the wallet estimates, as before)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent, estimates } = makeMockChain({ gasOf: sepoliaLike })
    await submitWriteTier1(plan, ctx)
    expect(estimates).toHaveLength(0)
    expect(sent.every((l) => l.args.gas === undefined)).toBe(true)
  })

  it('a BARE revert (no reason) of several records halves: a capped node can look like that', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (entries) => {
        // A resolver running out of gas under the node's cap reverts EAS with empty data.
        if (entries.length > 4) {
          throw new ContractFunctionRevertedError({
            abi: [],
            functionName: 'multiAttest',
            data: '0x',
          })
        }
      },
    })
    await submitWriteTier1(plan, withCeiling(ctx))
    expect(sent.map((l) => l.entries.length)).toEqual([2, 4, 3, 2, 2])
  })

  it('a bare revert of ONE record is reported as the revert itself', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const revert = new ContractFunctionRevertedError({
      abi: [],
      functionName: 'multiAttest',
      data: '0x',
    })
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      estimateHook: (entries) => {
        if (entries.some((e) => e.schema === SCHEMAS.mirror)) throw revert
      },
    })
    const err = await submitWriteTier1(plan, withCeiling(ctx)).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    expect((err as WriteNotSentError).cause).toBe(revert)
  })

  it('counts the mirror URI cap in UTF-8 BYTES, not characters', async () => {
    // 20 ASCII + 1,491 two-byte characters = 3,002 bytes in 1,511 characters.
    const uri = `https://example.org/${'é'.repeat(1_491)}`
    const plan = buildFileWriteGraph({
      ...bytesInput,
      mirrors: [{ uri, transportDefinition: TRANSPORT }],
    })
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike })
    const err = await submitWriteTier1(plan, {
      ...withCeiling(ctx),
      maxMirrorUriBytes: 3_000,
    }).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(/3002-byte URI/)
    expect(sent).toHaveLength(0)
  })

  it('without a ceiling notSentRefs is always empty (the layer goes whole)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const err = await submitWriteTier1(plan, makeMockChain({ revertOnCall: 2 }).ctx).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect((err as WriteNotSentError).notSentRefs).toEqual([])
  })

  it('an abort DURING the estimates stops the part before it is sent (second abort check)', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const controller = new AbortController()
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      // Estimate 3 is layer 2's second (the 4-record half): abort while it runs.
      estimateHook: (_entries, n) => {
        if (n === 3) controller.abort(new Error('stop'))
      },
    })
    const err = await submitWriteTier1(plan, {
      ...withCeiling(ctx),
      signal: controller.signal,
    }).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(1)
    const w = err as WriteNotSentError
    expect(w.failedRefs).toHaveLength(4)
    expect(w.notSentRefs).toEqual(['prop:contentType', 'prop:contentHash', 'prop:size'])
    expect(String((w.cause as Error).message)).toBe('stop')
  })

  it('estimates as the bound wallet account when the context names none', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const m = makeMockChain({ gasOf: sepoliaLike })
    const { account: _drop, ...noAccount } = m.ctx
    void _drop
    await submitWriteTier1(plan, {
      ...withCeiling(noAccount as SubmitContext),
      walletClient: Object.assign(m.ctx.walletClient, { account: { address: ACCOUNT } }),
    })
    expect(m.estimateAccounts.length).toBeGreaterThan(0)
    expect(new Set(m.estimateAccounts)).toEqual(new Set([ACCOUNT]))
  })

  it('refuses a MIRROR URI over maxMirrorUriBytes before layer 1 (S2)', async () => {
    const long = `https://example.org/${'x'.repeat(3_000)}`
    const plan = buildFileWriteGraph({
      ...bytesInput,
      mirrors: [{ uri: long, transportDefinition: TRANSPORT }],
    })
    const { ctx, sent, estimates } = makeMockChain({ gasOf: sepoliaLike })
    const err = await submitWriteTier1(plan, {
      ...withCeiling(ctx),
      maxMirrorUriBytes: 3_000,
    }).catch((e) => e)
    expect((err as { code?: string }).code).toBe('InvalidArgument')
    expect(String((err as Error).message)).toMatch(
      /mirror:0.*3020-byte URI, over this chain's 3000-byte limit/,
    )
    expect(sent).toHaveLength(0)
    expect(estimates).toHaveLength(0)
    // At the cap it passes.
    const ok = buildFileWriteGraph({
      ...bytesInput,
      mirrors: [{ uri: long.slice(0, 3_000), transportDefinition: TRANSPORT }],
    })
    const m2 = makeMockChain({ gasOf: sepoliaLike })
    await submitWriteTier1(ok, { ...withCeiling(m2.ctx), maxMirrorUriBytes: 3_000 })
    expect(m2.sent.length).toBeGreaterThan(0)
  })

  it('an abort between parts of a layer ⇒ WriteNotSentError carrying part 1, the rest unsent', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const controller = new AbortController()
    const { ctx, sent } = makeMockChain({ gasOf: sepoliaLike })
    const err = await submitWriteTier1(plan, {
      ...withCeiling(ctx),
      signal: controller.signal,
      onLayer: (e) => {
        if (e.layer === 2) controller.abort(new Error('stop'))
      },
    }).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(sent).toHaveLength(2)
    const w = err as WriteNotSentError
    expect(w.layer).toBe(2)
    expect(w.failedRefs).toEqual(['prop:contentType', 'prop:contentHash', 'prop:size'])
    expect(w.landed.has('anchor:size')).toBe(true)
    expect(String((w.cause as Error).message)).toBe('stop')
  })

  it('re-runs the chain guard AFTER estimating, immediately before the part is sent', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const m = makeMockChain({ gasOf: sepoliaLike })
    const drift = Object.assign(new Error('wrong chain'), { code: 'WrongChain' })
    const err = await submitWriteTier1(plan, {
      ...withCeiling(m.ctx),
      // The chain drifts while layer 2's estimates (7, then 4) are in flight.
      assertChain: async () => {
        if (m.estimates.length >= 3) throw drift
      },
    }).catch((e) => e)
    expect(err).toBeInstanceOf(WriteNotSentError)
    expect(m.sent).toHaveLength(1)
    const w = err as WriteNotSentError
    expect(w.failedRefs).toEqual([
      'mirror:0',
      'anchor:contentType',
      'anchor:contentHash',
      'anchor:size',
    ])
    expect(w.notSentRefs).toEqual(['prop:contentType', 'prop:contentHash', 'prop:size'])
    expect(w.cause).toBe(drift)
  })

  it('fires onLayer once per part, with the layer number repeated', async () => {
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx } = makeMockChain({ gasOf: sepoliaLike })
    const events: LayerResult[] = []
    const result = await submitWriteTier1(plan, {
      ...withCeiling(ctx),
      onLayer: (e) => events.push(e),
    })
    expect(events.map((e) => e.layer)).toEqual([1, 2, 2, 3, 3])
    expect(new Set(events.map((e) => e.txHash)).size).toBe(5)
    expect(events.map((e) => e.minted.length)).toEqual([2, 4, 3, 2, 2])
    expect(result.layers).toEqual(events)
  })

  it('an estimate revert explained by a just-claimed anchor slot rebinds and retries', async () => {
    const SLOT = uid(0x6a12)
    const plan = buildFileWriteGraph(bytesInput)
    const { ctx, sent } = makeMockChain({
      gasOf: sepoliaLike,
      estimateRace: {
        call: 2,
        slot: { name: 'contentType', forSchema: SCHEMAS.property, uid: SLOT },
      },
    })
    const result = await submitWriteTier1(plan, withCeiling(ctx))
    expect(result.reused.get(REF.keyAnchor('contentType'))).toBe(SLOT)
    expect(result.revertedAttemptTxHashes).toEqual([]) // never broadcast
    // L2 without the claimed anchor: MIRROR + 2 ANCHORs + 3 PROPERTYs = 12.3M, one tx.
    expect(sent.map((l) => l.entries.length)).toEqual([2, 6, 2, 2])
  })
})
