// SDK write/read run against a Humanode-like LOCAL chain (chain.mjs, chain 14853, fixed
// base fee 715,000 gwei, Shanghai).
// Usage: node run.mjs --sdk <sdk checkout, built> --record <deployment-record.json> [--rpc http://127.0.0.1:8591] [--no-multicall]
// Two signers: a LOCAL account (viem signs, sendRawTransaction) and a node-signed JSON-RPC
// account. Every tx the run sends is checked for maxFeePerGas == base fee, tip 0, gas <= 48M.
// Refuses any non-loopback RPC. The keys are anvil's public dev keys; never use them elsewhere.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const argv = process.argv.slice(2)
const val = (n, d) => (argv.indexOf(`--${n}`) === -1 ? d : argv[argv.indexOf(`--${n}`) + 1])
const SDK = val('sdk')
const RPC = val('rpc', 'http://127.0.0.1:8591')
const MULTICALL = !argv.includes('--no-multicall')
if (!['127.0.0.1', 'localhost'].includes(new URL(RPC).hostname)) throw new Error('local RPC only')
const { createEfsClient } = await import(`${SDK}/packages/sdk/dist/index.js`)
const req = createRequire(`${SDK}/packages/sdk/package.json`)
const { http, createPublicClient, createWalletClient, encodeAbiParameters, parseAbi } =
  await import(req.resolve('viem'))
const { privateKeyToAccount } = await import(req.resolve('viem/accounts'))

const RECORD = val('record')
if (!RECORD)
  throw new Error(
    '--record <deployment-record.json> is required (the contracts readback:humanode-local output)',
  )
const rec = JSON.parse(readFileSync(RECORD, 'utf8'))
const P = rec.proxies
const S = rec.schemaUIDs
const deployment = {
  chainId: 14853,
  contracts: {
    eas: rec.prerequisites.EAS,
    schemaRegistry: rec.prerequisites.SchemaRegistry,
    indexer: P.EFSIndexer.proxy,
    router: rec.views.EFSRouter.address,
    fileView: rec.views.EFSFileView.address,
    edgeResolver: P.EdgeResolver.proxy,
    mirrorResolver: P.MirrorResolver.proxy,
    listResolver: P.ListResolver.proxy,
    listEntryResolver: P.ListEntryResolver.proxy,
    listReader: rec.views.ListReader.address,
    aliasResolver: P.AliasResolver.proxy,
    systemAccount: P.SystemAccount.proxy,
  },
  schemas: {
    anchor: S.ANCHOR,
    property: S.PROPERTY,
    data: S.DATA,
    pin: S.PIN,
    tag: S.TAG,
    mirror: S.MIRROR,
    list: S.LIST,
    listEntry: S.LIST_ENTRY,
    redirect: S.REDIRECT,
  },
}
const BASE_FEE = 715_000n * 10n ** 9n
const chain = {
  id: 14853,
  name: 'Humanode-local',
  nativeCurrency: { name: 'HMND', symbol: 'HMND', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
  ...(MULTICALL
    ? { contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } }
    : {}),
}
const transport = http(RPC, { timeout: 120_000 })
const publicClient = createPublicClient({ chain, transport })
const startBlock = await publicClient.getBlockNumber()

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
async function step(name, fn) {
  try {
    return await fn()
  } catch (e) {
    check(
      name,
      false,
      `${e?.code ?? e?.name}: ${String(e?.shortMessage ?? e?.message).slice(0, 300)}`,
    )
    return undefined
  }
}

const RUN = `sdk-humanode-${Date.now().toString(36)}`
// anvil dev accounts #1 (local, viem signs) and #2 (node-signed JSON-RPC). Public test keys.
const local = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
)
const rpcAccount = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
// /tags/system: no bootstrap seeds it (Sepolia's was made by hand). First the SDK must
// refuse setOverview cleanly; then create the anchor once, as on Sepolia, and continue.
{
  const ZERO = `0x${'0'.repeat(64)}`
  const idx = parseAbi(['function resolvePath(bytes32 parent, string name) view returns (bytes32)'])
  const tags = rec.anchors['/tags']
  const sys = await publicClient.readContract({
    address: deployment.contracts.indexer,
    abi: idx,
    functionName: 'resolvePath',
    args: [tags, 'system'],
  })
  if (sys === ZERO) {
    const wc = createWalletClient({ account: local, chain, transport })
    const efs0 = createEfsClient({
      publicClient,
      walletClient: wc,
      deployments: { 14853: deployment },
    })
    const e = await efs0.fs.setOverview(`/${RUN}-pre`, '# pre').catch((x) => x)
    check(
      'setOverview without /tags/system → InvalidArgument refusal',
      e?.code === 'InvalidArgument' && /tags\/system/.test(e?.message),
      `${e?.code}`,
    )
    const r = await efs0.eas.attest({
      schema: deployment.schemas.anchor,
      data: {
        recipient: '0x0000000000000000000000000000000000000000',
        expirationTime: 0n,
        revocable: false,
        refUID: tags,
        data: encodeAbiParameters([{ type: 'string' }, { type: 'bytes32' }], ['system', ZERO]),
      },
    })
    const h = typeof r === 'string' ? r : (r?.txHash ?? r?.hash)
    if (h) await publicClient.waitForTransactionReceipt({ hash: h })
    const now = await publicClient.readContract({
      address: deployment.contracts.indexer,
      abi: idx,
      functionName: 'resolvePath',
      args: [tags, 'system'],
    })
    check('created /tags/system (one-time post-deploy step)', now !== ZERO, now)
  }
}
for (const [label, account] of [
  ['local', local],
  ['json-rpc', rpcAccount],
]) {
  const walletClient = createWalletClient({ account, chain, transport })
  const efs = createEfsClient({ publicClient, walletClient, deployments: { 14853: deployment } })
  const who = typeof account === 'string' ? account : account.address
  const root = `/${RUN}-${label}`
  const text = `hello from the EFS v1 SDK on a Humanode-like chain (${label})`
  const w1 = await step(`${label}: fs.write small text (on-chain)`, () =>
    efs.fs.write(`${root}/hello.txt`, new TextEncoder().encode(text), {
      contentType: 'text/plain',
    }),
  )
  if (w1) {
    const back = await step(`${label}: readText`, () =>
      efs.fs.readText(`${root}/hello.txt`, { lens: who }),
    )
    check(`${label}: write → readText round-trip`, back === text)
  }
  const big = new Uint8Array(10_000).map((_, i) => (i * 7 + 3) & 0xff)
  const w2 = await step(`${label}: fs.write 10,000 B into 3 new nested folders`, () =>
    efs.fs.write(`${root}/a/b/c/big.bin`, big, { contentType: 'application/octet-stream' }),
  )
  if (w2) {
    const bytes = await step(`${label}: readBytes`, () =>
      efs.fs.readBytes(`${root}/a/b/c/big.bin`, { lens: who }),
    )
    check(
      `${label}: 10,000 B round-trip`,
      bytes !== undefined && bytes.length === big.length && bytes.every((b, i) => b === big[i]),
    )
  }
  const entries = await step(`${label}: fs.list`, () =>
    efs.fs.list(root, { lens: who }).toArray({ limit: 50 }),
  )
  if (entries) {
    const names = entries.map((e) => e.name).sort()
    check(
      `${label}: fs.list names`,
      JSON.stringify(names) === JSON.stringify(['a', 'hello.txt']),
      JSON.stringify(names),
    )
    const file = entries.find((e) => e.name === 'hello.txt')
    check(
      `${label}: list entry carries anchorUID + dataUID`,
      Boolean(file?.anchorUID && file?.dataUID),
    )
    if (file?.dataUID) {
      await step(`${label}: props.set + mirrors.add + tags`, async () => {
        await efs.props.set(file.dataUID, 'description', 'written on Humanode-local')
        await efs.mirrors.add(file.dataUID, { uri: 'https://example.org/efs-humanode/hello.txt' })
        check(`${label}: standalone verbs landed`, true)
      })
    }
  }
  await step(`${label}: setOverview`, async () => {
    await efs.fs.setOverview(root, `# ${label}\n\nWritten by the SDK on Humanode-local.\n`)
    check(`${label}: setOverview landed`, true)
  })
}

// Every tx this run sent: fixed fee, no tip, under the per-tx cap.
const end = await publicClient.getBlockNumber()
const mine = new Set([local.address.toLowerCase(), rpcAccount.toLowerCase()])
const txs = []
for (let n = startBlock + 1n; n <= end; n++) {
  const b = await publicClient.getBlock({ blockNumber: n, includeTransactions: true })
  check(`block ${n} base fee is fixed`, b.baseFeePerGas === BASE_FEE)
  for (const tx of b.transactions) {
    if (!mine.has(tx.from.toLowerCase())) continue
    const r = await publicClient.getTransactionReceipt({ hash: tx.hash })
    txs.push({
      from: tx.from === local.address ? 'local' : 'json-rpc',
      type: tx.type,
      maxFee: tx.maxFeePerGas,
      tip: tx.maxPriorityFeePerGas,
      gas: tx.gas,
      gasUsed: r.gasUsed,
      status: r.status,
      effectivePrice: r.effectiveGasPrice,
    })
  }
}
const pending = await publicClient
  .request({ method: 'txpool_content', params: [] })
  .catch(() => undefined)
check(
  'every tx: eip1559, maxFee == base fee, tip 0',
  txs.length > 0 && txs.every((t) => t.type === 'eip1559' && t.maxFee === BASE_FEE && t.tip === 0n),
  `${txs.length} txs`,
)
check(
  'every tx succeeded',
  txs.every((t) => t.status === 'success'),
)
check(
  'every gas limit <= 48,000,000',
  txs.every((t) => t.gas <= 48_000_000n),
  `max ${txs.reduce((m, t) => (t.gas > m ? t.gas : m), 0n)}`,
)
check(
  'paid exactly the base fee',
  txs.every((t) => t.effectivePrice === BASE_FEE),
)
const gasUsed = txs.reduce((a, t) => a + t.gasUsed, 0n)
console.log(
  `\n${txs.length} txs, ${gasUsed} gas, ${Number((gasUsed * BASE_FEE) / 10n ** 14n) / 10_000} HMND at 715,000 gwei; largest gasUsed ${txs.reduce((m, t) => (t.gasUsed > m ? t.gasUsed : m), 0n)}`,
)
writeFileSync(
  `run-${MULTICALL ? 'mc' : 'nomc'}.json`,
  JSON.stringify(
    {
      rpc: new URL(RPC).host,
      multicall3: MULTICALL,
      results,
      txs,
      pending: pending ? Object.keys(pending.pending ?? {}).length : 'n/a',
    },
    (_, v) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  ),
)
const failed = results.filter((r) => !r.ok)
console.log(failed.length === 0 ? 'ALL PASS' : `${failed.length} FAILED`)
process.exit(failed.length === 0 ? 0 : 1)
