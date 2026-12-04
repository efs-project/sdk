#!/usr/bin/env node
/**
 * Swarm trial for EFS v1: record Swarm-hosted files as EFS files and read them back
 * verified. See RUNBOOK.md for the commands and what each step writes.
 *
 *   Tier (a): HTTPS gateway mirrors (`https://<gateway>/bzz/<ref>/`) under the existing
 *             `/transports/https` anchor. No catalog change.
 *   Tier (b): native `bzz://<ref>/` mirrors under `/transports/swarm` (created with
 *             `--create-swarm-anchor` when missing), read through `swarmGateways`.
 *
 * SAFETY: by default it writes ONLY to a local node (anvil or hardhat, detected over
 * RPC). A live chain needs `--live`, a key in SIGNER_PK matching `--expect-signer`,
 * and real Swarm references in `--refs` (the mock Bee is refused there).
 *
 * Needs the built SDK: `pnpm --filter @efs/sdk build`.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createEfsClient, fetchVerified, hashContent } from '../../packages/sdk/dist/index.js'
import { startMockBee } from './mock-bee.mjs'
import { redactRpc, rpcLabel } from './redact-rpc.mjs'

// viem is the SDK's peer dependency, installed under packages/sdk (pnpm keeps the repo
// root clean). Resolve it from there, so this script uses the SDK's own copy.
const fromSdk = createRequire(new URL('../../packages/sdk/package.json', import.meta.url))
const { http, createPublicClient, createWalletClient, encodeAbiParameters, parseAbi } =
  await import(fromSdk.resolve('viem'))
const { privateKeyToAccount } = await import(fromSdk.resolve('viem/accounts'))

// ── Options ───────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? undefined : argv[i + 1]
}
const RPC = value('rpc')
if (!RPC) usage('--rpc is required')
// An RPC URL can carry an API key (path, query or userinfo): only its host is ever
// printed or saved. viem errors print the whole URL, so a crash is redacted too.
const RPC_HOST = rpcLabel(RPC)
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (error) => {
    console.error(redactRpc(error?.stack ?? error, RPC))
    process.exit(1)
  })
}
const TIERS = (value('tier') ?? 'ab').split('')
const LIVE = flag('live')
const MOCK_BEE = flag('mock-bee')
const CREATE_ANCHOR = flag('create-swarm-anchor')
const VERIFY_ONLY = flag('verify-only')
const ROOT = value('root') ?? '/swarm-trial'
const OUT = value('out')
const PUBLIC_GATEWAYS = (value('gateways') ?? 'https://api.gateway.ethswarm.org,https://bzz.limo')
  .split(',')
  .filter(Boolean)

function usage(problem) {
  console.error(`trial.mjs: ${problem}
  --rpc <url>                 chain RPC (required)
  --deployment <file.json>    EfsDeployment for a chain the SDK has no built-in record of (local 31337)
  --signer <address>          unlocked / impersonated account (local nodes); default: the curator
                              on Sepolia forks, hardhat account 0 on 31337
  --tier a|b|ab               which tiers to run (default ab)
  --mock-bee                  serve the EIP files from a local mock Bee (local nodes only)
  --refs <file.json>          real Swarm references { "eip-155.md": "<64 hex>", ... } (live)
  --gateways <a,b>            public Bee gateways (default api.gateway.ethswarm.org,bzz.limo)
  --create-swarm-anchor       create /transports/swarm if missing (tier b)
  --verify-only               write nothing; re-run the read-back checks on an earlier run
  --root <path>               EFS folder (default /swarm-trial)
  --out <file.json>           write a summary (paths, UIDs, refs, gas)
  --live --expect-signer <a>  write to a non-local chain with SIGNER_PK (see RUNBOOK.md)`)
  process.exit(2)
}

// ── Chain, signer, safety gates ───────────────────────────────────────────────────
const CURATOR = '0x11CbE1b619bb9fe79e2F4C22c9A62412b3E79912'
const HARDHAT_0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const transport = http(RPC, { timeout: 120_000 })
const probe = createPublicClient({ transport })
const chainId = await probe.getChainId()
const chain = {
  id: chainId,
  name: `chain ${chainId}`,
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
}
const publicClient = createPublicClient({ chain, transport })

async function isLocalNode() {
  for (const method of ['anvil_nodeInfo', 'hardhat_metadata']) {
    try {
      await publicClient.request({ method, params: [] })
      return true
    } catch {}
  }
  return false
}
const local = await isLocalNode()
if (!local && !LIVE && !VERIFY_ONLY) {
  usage(`${RPC_HOST} is not a local anvil/hardhat node; pass --live to write to it`)
}
if (LIVE && local) usage('--live targets a real chain, but this RPC is a local node')
if (LIVE && MOCK_BEE)
  usage('--mock-bee serves mock references; a live run needs real ones in --refs')

let account
if (process.env.SIGNER_PK) {
  account = privateKeyToAccount(process.env.SIGNER_PK)
} else if (LIVE && !VERIFY_ONLY) {
  usage('--live needs the signing key in SIGNER_PK')
} else {
  account = value('signer') ?? (chainId === 11155111 ? CURATOR : HARDHAT_0)
}
const signer = typeof account === 'string' ? account : account.address
if (LIVE && !VERIFY_ONLY && value('expect-signer')?.toLowerCase() !== signer.toLowerCase()) {
  usage(`SIGNER_PK is ${signer}, not --expect-signer; refusing`)
}
const walletClient = createWalletClient({ account, chain, transport })
const deploymentFile = value('deployment')
const deployments = deploymentFile
  ? { [chainId]: JSON.parse(readFileSync(deploymentFile, 'utf8')) }
  : undefined
const efs = createEfsClient({ publicClient, walletClient, ...(deployments ? { deployments } : {}) })
await efs.raw.verifyDeployment()

// ── Files and Swarm references ────────────────────────────────────────────────────
const file = (name, type) => ({
  name,
  type,
  bytes: new Uint8Array(readFileSync(new URL(`./files/${name}`, import.meta.url))),
})
const KITE = {
  ...file('kite.txt', 'text/plain; charset=utf-8'),
  ref: 'b09360f92e680471745d7e399f514c590b07609d741203f78ac021f03b4cdc9a',
}
const NEW_FILES = [
  file('eip-155.md', 'text/markdown; charset=utf-8'),
  file('erc-20.md', 'text/markdown; charset=utf-8'),
]

const beeHonest = MOCK_BEE ? await startMockBee(NEW_FILES) : undefined
const realRefs = value('refs') ? JSON.parse(readFileSync(value('refs'), 'utf8')) : {}
for (const f of NEW_FILES) {
  f.ref = beeHonest?.refs[f.name] ?? realRefs[f.name]
  if (TIERS.includes('b') && !/^[0-9a-f]{64}$/.test(f.ref ?? '')) {
    usage(`no Swarm reference for ${f.name}: pass --mock-bee (local) or --refs (live)`)
  }
}
// A local gateway that serves every file with one byte flipped, under its (mock or
// real) reference: the wrong-bytes checks. Read-only, so it runs on live runs too.
const beeLiar = TIERS.includes('b') ? await startMockBee(NEW_FILES, { liar: true }) : undefined
// Gateways that serve each file: the public ones for kite (a real, public upload),
// the mock Bee for the EIP files on local runs, the public ones for real refs.
const gatewaysFor = (f) => (f === KITE || !beeHonest ? PUBLIC_GATEWAYS : [beeHonest.url])
const localGatewayOpts = beeHonest ? { allowInsecureHttp: true, allowPrivateHosts: true } : {}

// Pre-write gate: every gateway must serve bytes matching the local file.
async function gate(f) {
  for (const g of gatewaysFor(f)) {
    const r = await fetchVerified([`bzz://${f.ref}/`], hashContent(f.bytes), {
      swarmGateways: [g],
      ...localGatewayOpts,
    })
    if (r.verification !== 'matches-author')
      throw new Error(`${g} does not serve ${f.name}; refusing to write`)
  }
  console.log(`gate   ${f.name}: ${gatewaysFor(f).length} gateway(s) serve the exact bytes`)
}

// ── Writes ────────────────────────────────────────────────────────────────────────
async function gasSince(fromBlock) {
  const to = await publicClient.getBlockNumber({ cacheTime: 0 })
  let gas = 0n
  let txs = 0
  for (let b = fromBlock + 1n; b <= to; b++) {
    const block = await publicClient.getBlock({ blockNumber: b, includeTransactions: true })
    for (const tx of block.transactions) {
      if (tx.from.toLowerCase() !== signer.toLowerCase()) continue
      const r = await publicClient.getTransactionReceipt({ hash: tx.hash })
      if (r.status !== 'success') throw new Error(`transaction reverted: ${tx.hash}`)
      gas += r.gasUsed
      txs++
    }
  }
  return { gas, txs }
}

const summary = {
  chainId,
  rpc: local ? 'local' : RPC_HOST,
  signer,
  root: ROOT,
  files: [],
  gas: '0',
  txs: 0,
}
let totalGas = 0n

async function record(path, f, mirrors) {
  const before = await publicClient.getBlockNumber({ cacheTime: 0 })
  const receipt = await efs.fs.write(path, f.bytes, { mirrors, contentType: f.type })
  const { gas, txs } = await gasSince(before)
  totalGas += gas
  summary.txs += txs
  const entry = {
    path,
    dataUID: receipt.data?.uid,
    contentHash: hashContent(f.bytes),
    size: f.bytes.byteLength,
    contentType: f.type,
    ref: f.ref,
    mirrors,
    txs,
    gas: gas.toString(),
  }
  summary.files.push(entry)
  console.log(`write  ${path}  ${txs} tx  ${gas} gas\n       ${mirrors.join('\n       ')}`)
}

const indexerAbi = parseAbi([
  'function rootAnchorUID() view returns (bytes32)',
  'function resolvePath(bytes32 parent, string name) view returns (bytes32)',
])
const ZERO = `0x${'0'.repeat(64)}`
async function swarmAnchor() {
  const deployment = efs.raw.deployment()
  const indexer = deployment.contracts.indexer
  const read = (functionName, args = []) =>
    publicClient.readContract({ address: indexer, abi: indexerAbi, functionName, args })
  const root = await read('rootAnchorUID')
  const transports = await read('resolvePath', [root, 'transports'])
  return { transports, swarm: await read('resolvePath', [transports, 'swarm']), deployment }
}

async function ensureSwarmAnchor() {
  const found = await swarmAnchor()
  if (found.swarm !== ZERO) {
    console.log(`anchor /transports/swarm exists: ${found.swarm}`)
    return
  }
  if (!CREATE_ANCHOR) usage('/transports/swarm is missing; pass --create-swarm-anchor to create it')
  const before = await publicClient.getBlockNumber({ cacheTime: 0 })
  const hash = await walletClient.writeContract({
    address: found.deployment.contracts.eas,
    abi: efs.eas.abi.eas,
    functionName: 'attest',
    args: [
      {
        schema: found.deployment.schemas.anchor,
        data: {
          recipient: '0x0000000000000000000000000000000000000000',
          expirationTime: 0n,
          revocable: false,
          refUID: found.transports,
          data: encodeAbiParameters([{ type: 'string' }, { type: 'bytes32' }], ['swarm', ZERO]),
          value: 0n,
        },
      },
    ],
  })
  await publicClient.waitForTransactionReceipt({ hash })
  const { gas, txs } = await gasSince(before)
  totalGas += gas
  summary.txs += txs
  summary.swarmAnchor = { uid: (await swarmAnchor()).swarm, gas: gas.toString() }
  console.log(`anchor /transports/swarm created: ${summary.swarmAnchor.uid}  ${gas} gas`)
}

console.log(
  `\n${VERIFY_ONLY ? 'VERIFY-ONLY' : LIVE ? 'LIVE' : 'LOCAL'} run on chain ${chainId} as ${signer}; tiers ${TIERS.join('+')}\n`,
)
await gate(KITE)
if (TIERS.includes('b')) for (const f of NEW_FILES) await gate(f)

if (TIERS.includes('a') && !VERIFY_ONLY) {
  await record(
    `${ROOT}/https/kite.txt`,
    KITE,
    PUBLIC_GATEWAYS.map((g) => `${g}/bzz/${KITE.ref}/`),
  )
}
if (TIERS.includes('b') && !VERIFY_ONLY) {
  await ensureSwarmAnchor()
  // kite: an HTTPS mirror first, the bzz mirror LAST, so the router (newest tier-4
  // mirror wins) opens it as Swarm. The EIP files: bzz only.
  await record(`${ROOT}/bzz/kite.txt`, KITE, [
    `${PUBLIC_GATEWAYS[0]}/bzz/${KITE.ref}/`,
    `bzz://${KITE.ref}/`,
  ])
  for (const f of NEW_FILES) await record(`${ROOT}/bzz/${f.name}`, f, [`bzz://${f.ref}/`])
}
summary.gas = totalGas.toString()
console.log(`\ntotal  ${summary.txs} tx  ${totalGas} gas`)

// ── Read-back ─────────────────────────────────────────────────────────────────────
const failures = []
const check = (ok, label) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}   ${label}`)
  if (!ok) failures.push(label)
}
const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b))
const lens = signer

if (TIERS.includes('a')) {
  const got = await efs.fs.read(`${ROOT}/https/kite.txt`, { lens })
  check(
    got.verification === 'matches-author' && sameBytes(got.bytes, KITE.bytes),
    `tier a  kite.txt via ${got.mirrorUsed}`,
  )
}
if (TIERS.includes('b')) {
  for (const f of [KITE, ...NEW_FILES]) {
    const bytes = await efs.fs.readBytes(`${ROOT}/bzz/${f.name}`, {
      lens,
      transports: ['swarm'],
      swarmGateways: gatewaysFor(f),
      ...(f === KITE ? {} : localGatewayOpts),
    })
    check(sameBytes(bytes, f.bytes), `tier b  ${f.name} native bzz:// read, verified`)
  }
}

// Wrong bytes (local only: the liar is a mock). A lying gateway first is skipped to
// the honest one (ADR-0020); with only the liar, strict reads refuse.
if (TIERS.includes('b') && beeLiar) {
  const f = NEW_FILES[0]
  const path = `${ROOT}/bzz/${f.name}`
  const liarOpts = { allowInsecureHttp: true, allowPrivateHosts: true }
  const viaLiarFirst = await fetchVerified([`bzz://${f.ref}/`], hashContent(f.bytes), {
    swarmGateways: [beeLiar.url, ...gatewaysFor(f)],
    ...liarOpts,
  })
  check(
    viaLiarFirst.verification === 'matches-author' &&
      viaLiarFirst.attempts.some((a) => a.reason.includes('mismatch')),
    'wrong bytes  liar gateway first: mismatch logged, honest gateway wins',
  )
  const strict = await efs.fs
    .readBytes(path, { lens, transports: ['swarm'], swarmGateways: [beeLiar.url], ...liarOpts })
    .then(() => 'no error')
    .catch((e) => e?.name ?? String(e))
  check(
    strict === 'ContentHashMismatch',
    `wrong bytes  only the liar: readBytes refuses (${strict})`,
  )
  const forensic = await efs.fs.read(path, {
    lens,
    transports: ['swarm'],
    swarmGateways: [beeLiar.url],
    ...liarOpts,
  })
  check(
    forensic.verification === 'mismatch',
    `wrong bytes  only the liar: read reports ${forensic.verification}`,
  )
}

await beeHonest?.close()
await beeLiar?.close()
if (OUT) writeFileSync(OUT, `${JSON.stringify(summary, null, 2)}\n`)
console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) FAILED`)
process.exit(failures.length === 0 ? 0 : 1)
