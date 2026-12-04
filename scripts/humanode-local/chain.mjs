// A dependency-free port of contracts 758e3e4 packages/hardhat/scripts/humanodeLocalChain.ts:
// anvil (Shanghai, chain 14853, no auto-mining) on a private port, a filter on the public port
// that refuses evm_/anvil_/hardhat_*, eth_simulateV1 and getLogs over 10,000 blocks, and a
// miner that mines only when a pending tx bids the fixed base fee, pinning it before each block.
// Differences from the original: loads a state dump (the v1 Dev's deployed chain), optionally
// places Multicall3 (real Humanode has it), and drops instead of mining under-priced txs only
// when asked. LOCAL ONLY.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'

const args = process.argv.slice(2)
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`)
  return i === -1 ? d : args[i + 1]
}
const PORT = Number(opt('port', 8591))
const ANVIL_PORT = Number(opt('anvil-port', PORT + 10000))
const STATE = opt('load-state', undefined)
const MULTICALL = args.includes('--multicall3') // runtime code from --multicall3-code <file> (eth_getCode of 0xcA11…CA11 on any chain)
const CHAIN_ID = 14853
const BASE_FEE = 715_000n * 1_000_000_000n
const BASE_FEE_HEX = `0x${BASE_FEE.toString(16)}`
const TX_GAS_CAP = 52_000_000n
const MAX_LOG_RANGE = 10_000
const log = (s) => console.log(`[humanode-local ${PORT}] ${s}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const anvil = spawn(
  'anvil',
  [
    ...['--hardfork', 'shanghai'],
    ...['--chain-id', String(CHAIN_ID)],
    ...['--port', String(ANVIL_PORT)],
    ...['--block-base-fee-per-gas', BASE_FEE.toString()],
    ...['--gas-limit', '60000000'],
    ...['--balance', '1000000'],
    '--disable-default-create2-deployer',
    '--disable-min-priority-fee',
    '--no-mining',
    ...(STATE ? ['--load-state', STATE] : []),
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
)
process.on('exit', () => anvil.kill())
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
anvil.on('exit', (c) => {
  log(`anvil exited (${c})`)
  process.exit(c ?? 1)
})

function post(body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ANVIL_PORT,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}
let id = 0
async function rpc(method, params = []) {
  const r = JSON.parse(await post(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params })))
  if (r.error) throw new Error(`${method}: ${r.error.message}`)
  return r.result
}

async function refusal(req) {
  if (/^(evm|anvil|hardhat)_/.test(req.method) || req.method === 'eth_simulateV1') {
    return `the method ${req.method} does not exist/is not available`
  }
  if (req.method === 'eth_getLogs') {
    const f = req.params?.[0] ?? {}
    if (f.blockHash) return undefined
    const latest = Number(await rpc('eth_blockNumber'))
    const h = (t) => (t === 'earliest' ? 0 : t?.startsWith('0x') ? Number(t) : latest)
    if (h(f.toBlock) - h(f.fromBlock) > MAX_LOG_RANGE) {
      return `eth_getLogs over more than ${MAX_LOG_RANGE} blocks is refused (Humanode times out)`
    }
  }
  return undefined
}
const counts = new Map()
async function answer(req) {
  counts.set(req.method, (counts.get(req.method) ?? 0) + 1)
  const reason = await refusal(req)
  if (reason) {
    log(`REFUSED ${req.method}`)
    return { jsonrpc: '2.0', id: req.id ?? null, error: { code: -32601, message: reason } }
  }
  return JSON.parse(await post(JSON.stringify(req)))
}

for (let i = 0; ; i++) {
  try {
    if (Number(await rpc('eth_chainId')) === CHAIN_ID) break
  } catch (e) {
    if (i === 200) throw e
  }
  await sleep(100)
}
if (MULTICALL) {
  await rpc('anvil_setCode', [
    '0xcA11bde05977b3631167028862bE2a173976CA11',
    readFileSync(opt('multicall3-code', 'multicall3.hex'), 'utf8').trim(),
  ])
}
http
  .createServer((req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
    }
    if (req.method !== 'POST')
      return res.writeHead(req.method === 'OPTIONS' ? 204 : 405, cors).end()
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      try {
        if (Buffer.concat(chunks).toString() === '"__counts__"') {
          return res.writeHead(200).end(JSON.stringify(Object.fromEntries(counts)))
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const out = Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body)
        res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(out))
      } catch (e) {
        res.writeHead(400, cors).end(String(e))
      }
    })
  })
  .listen(PORT, '127.0.0.1')
log(
  `chain ${CHAIN_ID} on http://127.0.0.1:${PORT} (anvil ${ANVIL_PORT}); block ${Number(await rpc('eth_blockNumber'))}; multicall3 ${MULTICALL}`,
)

const reported = new Set()
for (;;) {
  const pool = await rpc('txpool_content')
  let includable = 0
  for (const tx of Object.values(pool.pending).flatMap((b) => Object.values(b))) {
    if (BigInt(tx.gas) > TX_GAS_CAP) {
      await rpc('anvil_dropTransaction', [tx.hash])
      log(`DROPPED ${tx.hash}: gas ${BigInt(tx.gas)} > ${TX_GAS_CAP}`)
      continue
    }
    const bid = BigInt(tx.maxFeePerGas ?? tx.gasPrice ?? '0x0')
    if (bid >= BASE_FEE) includable++
    else if (!reported.has(tx.hash)) {
      reported.add(tx.hash)
      log(`STUCK ${tx.hash}: bids ${bid} < base fee ${BASE_FEE}; never mined`)
    }
  }
  if (includable === 0) {
    await sleep(100)
    continue
  }
  await rpc('anvil_setNextBlockBaseFeePerGas', [BASE_FEE_HEX])
  await rpc('evm_mine')
  const b = await rpc('eth_getBlockByNumber', ['latest', false])
  if (BigInt(b.baseFeePerGas) !== BASE_FEE)
    throw new Error(`block ${Number(b.number)} base fee ${BigInt(b.baseFeePerGas)}`)
  log(`block ${Number(b.number)}: ${b.transactions.length} tx, gas ${Number(b.gasUsed)}`)
}
