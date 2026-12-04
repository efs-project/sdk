#!/usr/bin/env node
/**
 * Gas survey, step 1: drive every EFS v1 SDK write verb on a LOCAL anvil fork of
 * Sepolia and record each transaction it sends (calldata, nonce, block time, the
 * gas limit viem estimated, gasUsed). Step 2 (`replay.mjs`) replays the exact same
 * transactions on live Sepolia with eth_simulateV1 (read-only) to price them there.
 *
 *   anvil --fork-url <sepolia-rpc> --hardfork amsterdam --port 8575 --auto-impersonate --silent
 *   node scripts/gas-survey/survey.mjs --rpc http://127.0.0.1:8575 --out survey.json
 *
 * SAFETY: refuses any RPC that is not a local anvil node. The signer is a fresh random
 * address, impersonated and funded on the fork only. Nothing is ever broadcast.
 *
 * Needs the built SDK: `pnpm --filter @efs/sdk build`.
 */

import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { MAX_SINGLE_CHUNK_BYTES, createEfsClient } from '../../packages/sdk/dist/index.js'

const fromSdk = createRequire(new URL('../../packages/sdk/package.json', import.meta.url))
const {
  http,
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeAbiParameters,
  parseAbi,
  toHex,
} = await import(fromSdk.resolve('viem'))

const argv = process.argv.slice(2)
const value = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? undefined : argv[i + 1]
}
const RPC = value('rpc') ?? 'http://127.0.0.1:8575'
const OUT = value('out') ?? 'survey.json'
// Time shift applied to the fork before the first write, so every fork block time is
// in the future of live Sepolia when replay.mjs runs (simulateV1 blocks must be newer
// than the live head). EAS UIDs embed block.timestamp, so replay reuses these times.
const SHIFT = Number(value('shift-seconds') ?? 6 * 3600)

const transport = http(RPC, { timeout: 300_000 })
const probe = createPublicClient({ transport })
const chainId = await probe.getChainId()
try {
  await probe.request({ method: 'anvil_nodeInfo', params: [] })
} catch {
  console.error(
    `${new URL(RPC).host} is not a local anvil node; refusing (this script only writes to a fork)`,
  )
  process.exit(2)
}
const chain = {
  id: chainId,
  name: `chain ${chainId}`,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
}
const publicClient = createPublicClient({ chain, transport })
const nodeInfo = await publicClient.request({ method: 'anvil_nodeInfo', params: [] })

// A fresh signer: no prior EFS state, nonce 0 — the live replay funds it with a
// state-override balance and needs no real key.
const signer = toHex(randomBytes(20))
await publicClient.request({ method: 'anvil_setBalance', params: [signer, toHex(10n ** 22n)] })
const head = await publicClient.getBlock()
await publicClient.request({
  method: 'evm_setNextBlockTimestamp',
  params: [toHex(Number(head.timestamp) + SHIFT)],
})

const walletClient = createWalletClient({ account: signer, chain, transport })
const efs = createEfsClient({ publicClient, walletClient })
await efs.raw.verifyDeployment()
const dep = efs.raw.deployment()
const schemaName = Object.fromEntries(
  Object.entries(dep.schemas).map(([k, v]) => [v.toLowerCase(), k]),
)

const easAbi = efs.eas.abi.eas
const indexerAbi = parseAbi([
  'function rootAnchorUID() view returns (bytes32)',
  'function resolvePath(bytes32 parent, string name) view returns (bytes32)',
  'function index(bytes32 uid)',
  'function indexRevocation(bytes32 uid)',
])
const ZERO = `0x${'0'.repeat(64)}`

// ── Transaction capture ───────────────────────────────────────────────────────────
const txs = []
const cases = []
let current

function classify(tx) {
  const input = tx.input
  if (tx.to === null || tx.to === undefined) {
    // SSTORE2 chunk init code starts with PUSH2 (0x61); the manager is solc output.
    const kind = input.startsWith('0x61') ? 'chunk deploy' : 'manager deploy'
    const codeBytes = kind === 'chunk deploy' ? Number.parseInt(input.slice(4, 8), 16) : undefined
    return { kind, codeBytes }
  }
  if (tx.to.toLowerCase() === dep.contracts.eas.toLowerCase()) {
    const { functionName, args } = decodeFunctionData({ abi: easAbi, data: input })
    if (functionName === 'multiAttest') {
      const groups = args[0].map((g) => ({
        schema: schemaName[g.schema.toLowerCase()] ?? g.schema,
        n: g.data.length,
      }))
      return {
        kind: 'multiAttest',
        records: groups.reduce((a, g) => a + g.n, 0),
        groups: groups.map((g) => `${g.n} ${g.schema}`).join(' + '),
      }
    }
    if (functionName === 'attest') {
      return {
        kind: 'attest',
        records: 1,
        groups: `1 ${schemaName[args[0].schema.toLowerCase()] ?? args[0].schema}`,
      }
    }
    if (functionName === 'revoke') {
      return {
        kind: 'revoke',
        records: 1,
        groups: `1 ${schemaName[args[0].schema.toLowerCase()] ?? args[0].schema}`,
      }
    }
    return { kind: `eas.${functionName}` }
  }
  if (tx.to.toLowerCase() === dep.contracts.indexer.toLowerCase()) {
    const { functionName } = decodeFunctionData({ abi: indexerAbi, data: input })
    return { kind: `indexer.${functionName}` }
  }
  return { kind: `call ${tx.to}` }
}

async function capture(label, step, fn) {
  const before = await publicClient.getBlockNumber({ cacheTime: 0 })
  let result
  let error
  try {
    result = await fn()
  } catch (e) {
    error = `${e?.name ?? 'Error'}: ${e?.shortMessage ?? e?.message ?? e}`.slice(0, 400)
  }
  const after = await publicClient.getBlockNumber({ cacheTime: 0 })
  const mine = []
  for (let b = before + 1n; b <= after; b++) {
    const block = await publicClient.getBlock({ blockNumber: b, includeTransactions: true })
    for (const tx of block.transactions) {
      if (tx.from.toLowerCase() !== signer.toLowerCase()) continue
      const r = await publicClient.getTransactionReceipt({ hash: tx.hash })
      const row = {
        i: txs.length,
        case: current,
        verb: label,
        step,
        nonce: tx.nonce,
        blockNumber: Number(b),
        timestamp: Number(block.timestamp),
        to: tx.to ?? null,
        input: tx.input,
        calldataBytes: (tx.input.length - 2) / 2,
        gasLimit: Number(tx.gas),
        gasUsed: Number(r.gasUsed),
        status: r.status,
        contractAddress: r.contractAddress ?? null,
        ...classify(tx),
      }
      txs.push(row)
      mine.push(row)
      console.log(
        `  ${String(row.gasUsed).padStart(10)} used  ${String(row.gasLimit).padStart(10)} limit  ${row.status.padEnd(8)} ${row.kind}${row.groups ? ` [${row.groups}]` : ''}`,
      )
    }
  }
  cases.push({ case: current, verb: label, step, txs: mine.map((t) => t.i), error })
  if (error) console.log(`  ERROR ${error}`)
  return result
}

function startCase(name) {
  current = name
  console.log(`\n== ${name}`)
}

const RUN = `gs${randomBytes(3).toString('hex')}`
const bytesOf = (n, seed) => {
  const b = randomBytes(n)
  b[0] = seed
  return new Uint8Array(b)
}
const read = (functionName, args = []) =>
  publicClient.readContract({ address: dep.contracts.indexer, abi: indexerAbi, functionName, args })
async function anchorAt(path) {
  let uid = await read('rootAnchorUID')
  for (const seg of path.split('/').filter(Boolean)) uid = await read('resolvePath', [uid, seg])
  return uid
}
const stepUid = (receipt, re) => receipt?.steps?.find((s) => re.test(s.id))?.uid

console.log(
  `anvil ${nodeInfo.hardFork} fork of chain ${chainId} at block ${nodeInfo.forkConfig?.forkBlockNumber}; signer ${signer}; run ${RUN}`,
)

// ── fs.write default (on-chain SSTORE2) at several sizes, each in a fresh root folder ──
const SIZES = [
  ['1 B', 1],
  ['1 KiB', 1024],
  ['4 KiB', 4096],
  ['16 KiB', 16384],
  [`max chunk (${MAX_SINGLE_CHUNK_BYTES} B)`, MAX_SINGLE_CHUNK_BYTES],
]
const written = {}
for (const [label, n] of SIZES) {
  startCase(`write ${label}, on-chain, new root folder`)
  const path = `/${RUN}-s${n}/f.bin`
  const r = await capture('fs.write', `${label} on-chain`, () =>
    efs.fs.write(path, bytesOf(n, 1), {
      contentType: 'application/octet-stream',
      ...(n > 16384 ? { storage: 'onchain' } : {}),
    }),
  )
  written[n] = { path, receipt: r }
}

startCase('write 4 KiB, https mirror, new root folder')
const httpsWrite = await capture('fs.write', '4 KiB https mirror', () =>
  efs.fs.write(`/${RUN}-https/f.bin`, bytesOf(4096, 2), {
    contentType: 'application/octet-stream',
    mirrors: ['https://example.org/efs-gas-survey/f.bin'],
  }),
)

startCase('write 4 KiB, https mirror, createParents depth 5')
await capture('fs.write', '4 KiB https, 5 new folders', () =>
  efs.fs.write(`/${RUN}-d5/a/b/c/d/f.bin`, bytesOf(4096, 3), {
    contentType: 'application/octet-stream',
    mirrors: ['https://example.org/efs-gas-survey/d5.bin'],
  }),
)

startCase('write 4 KiB, on-chain, createParents depth 5')
await capture('fs.write', '4 KiB on-chain, 5 new folders', () =>
  efs.fs.write(`/${RUN}-d5c/a/b/c/d/f.bin`, bytesOf(4096, 4), {
    contentType: 'application/octet-stream',
  }),
)

const folder4k = `/${RUN}-s4096`
startCase('write 4 KiB, on-chain, existing folder')
const second = await capture('fs.write', '4 KiB on-chain, existing folder', () =>
  efs.fs.write(`${folder4k}/g.bin`, bytesOf(4096, 5), { contentType: 'application/octet-stream' }),
)

startCase('write 4 KiB, https mirror, existing folder')
await capture('fs.write', '4 KiB https, existing folder', () =>
  efs.fs.write(`${folder4k}/h.bin`, bytesOf(4096, 6), {
    contentType: 'application/octet-stream',
    mirrors: ['https://example.org/efs-gas-survey/h.bin'],
  }),
)

startCase('overwrite existing file, 4 KiB on-chain')
await capture('fs.write', 'overwrite 4 KiB on-chain', () =>
  efs.fs.write(`${folder4k}/f.bin`, bytesOf(4096, 7), { contentType: 'application/octet-stream' }),
)

startCase('fs.setOverview')
await capture('fs.setOverview', 'README.md (~1 KiB markdown, on-chain)', () =>
  efs.fs.setOverview(folder4k, `# Gas survey\n\n${'Lorem ipsum dolor sit amet. '.repeat(36)}\n`),
)

// ── Hardlink: an existing DATA at a new path. No single SDK verb: mint the file ANCHOR
// (raw eas.attest), then place the DATA with graph.pins.place (the hardlink plan). ──
const dataA = written[4096].receipt?.data?.uid
const dataB = written[1].receipt?.data?.uid
const folderUid = await anchorAt(folder4k)
startCase('hardlink: existing DATA at a new path')
const linkTx = await capture('eas.attest', 'new file ANCHOR (non-revocable)', () =>
  efs.eas
    .attest({
      schema: dep.schemas.anchor,
      data: {
        recipient: '0x0000000000000000000000000000000000000000',
        expirationTime: 0n,
        revocable: false,
        refUID: folderUid,
        data: encodeAbiParameters(
          [{ type: 'string' }, { type: 'bytes32' }],
          ['link.bin', dep.schemas.data],
        ),
      },
    })
    .then((hash) => publicClient.waitForTransactionReceipt({ hash })),
)
// The new UID is the first word of EAS's Attested event data.
const linkAnchor = `0x${linkTx.logs
  .find((l) => l.address.toLowerCase() === dep.contracts.eas.toLowerCase())
  .data.slice(2, 66)}`
const pin = await capture('graph.pins.place', 'placement PIN', () =>
  efs.graph.pins.place(linkAnchor, dataA),
)
const pinUid = stepUid(pin, /./)

startCase('graph.tags')
const tagDef = (await anchorAt('/tags/system')) !== ZERO ? '/tags/system' : undefined
const tag = await capture('graph.tags.add', `TAG on a DATA (${tagDef})`, () =>
  efs.graph.tags.add(dataA, tagDef),
)
const tag2 = await capture('graph.tags.add', `TAG on a folder anchor (${tagDef})`, () =>
  efs.graph.tags.add(folderUid, tagDef),
)
await capture('graph.tags.remove', 'revoke TAG', () =>
  efs.graph.tags
    .remove(stepUid(tag, /./))
    .then((h) => publicClient.waitForTransactionReceipt({ hash: h })),
)
void tag2

startCase('props.set')
await capture('props.set', 'new key "description"', () =>
  efs.props.set(dataA, 'description', 'A file written by the EFS gas survey.'),
)
await capture('props.set', 'replace "description"', () =>
  efs.props.set(dataA, 'description', 'Replaced description.'),
)

startCase('mirrors')
const mir = await capture('mirrors.add', 'https MIRROR', () =>
  efs.mirrors.add(dataA, { uri: 'https://example.org/efs-gas-survey/extra.bin' }),
)
await capture('mirrors.remove', 'revoke MIRROR', () =>
  efs.mirrors
    .remove(stepUid(mir, /./))
    .then((h) => publicClient.waitForTransactionReceipt({ hash: h })),
)

startCase('redirects')
const red = await capture('redirects.set', 'sameAs + indexer.index', () =>
  efs.redirects.set(dataA, dataB, { kind: 'sameAs' }),
)
await capture('redirects.remove', 'revoke + indexer.indexRevocation', () =>
  efs.redirects.remove(stepUid(red, /./)),
)

startCase('lists')
const list = await capture('lists.create', 'LIST (any, revocable)', () =>
  efs.lists.create({ allowsDuplicates: false, appendOnly: false, targetType: 'any' }),
)
const entry = await capture('lists.add', 'LIST_ENTRY', () =>
  efs.lists.add(list.listUID, dataA, { targetType: 'any' }),
)
await capture('lists.add', 'second LIST_ENTRY', () =>
  efs.lists.add(list.listUID, dataB, { targetType: 'any' }),
)
await capture('lists.remove', 'revoke LIST_ENTRY', () =>
  efs.lists
    .remove(stepUid(entry, /./), { listUID: list.listUID })
    .then((h) => publicClient.waitForTransactionReceipt({ hash: h })),
)

startCase('eas revoke')
await capture('graph.pins.unplace', 'revoke placement PIN (eas.revoke)', () =>
  efs.graph.pins.unplace(pinUid).then((h) => publicClient.waitForTransactionReceipt({ hash: h })),
)

const out = {
  rpc: 'local anvil fork',
  // The fork URL can carry an RPC key: keep only its host.
  anvil: {
    ...nodeInfo,
    forkConfig: {
      ...nodeInfo.forkConfig,
      forkUrl: new URL(nodeInfo.forkConfig?.forkUrl ?? 'http://x').host,
    },
  },
  chainId,
  signer,
  run: RUN,
  shiftSeconds: SHIFT,
  deployment: { contracts: dep.contracts, schemas: dep.schemas },
  cases,
  txs,
}
writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`)
console.log(`\n${txs.length} txs, ${cases.filter((c) => c.error).length} errors → ${OUT}`)
void httpsWrite
void second
