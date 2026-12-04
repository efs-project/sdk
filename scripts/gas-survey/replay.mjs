#!/usr/bin/env node
/**
 * Gas survey, step 2 (READ-ONLY): replay the exact transactions `survey.mjs` captured
 * on the anvil fork against LIVE Sepolia with ONE eth_simulateV1 request: the same
 * `from` (funded by a state-override balance), the same nonces, one blockStateCall
 * per transaction with `blockOverrides.time` = the fork block's timestamp. EAS UIDs
 * embed block.timestamp and the attester, so the replay reproduces the fork's UIDs
 * (and SSTORE2 addresses, which come from `from` + nonce), and every later layer's
 * calldata stays valid. Nothing is sent: eth_simulateV1 never broadcasts.
 *
 *   node scripts/gas-survey/replay.mjs --survey survey.json --rpc <sepolia-rpc> --out replay.json
 *
 * Then, for every tx near or over 2^24, it re-runs the prefix with THAT tx's gas limit
 * set to exactly 2^24 (16,777,216) and reports whether it still succeeds.
 */

import { readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const value = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? undefined : argv[i + 1]
}
const SURVEY = value('survey') ?? 'survey.json'
// --rpc, else SEPOLIA_RPC_URL, else a keyless public endpoint. Never hardcode a keyed URL,
// and only ever print or record the host.
const RPC =
  value('rpc') ?? process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'
const RPC_HOST = new URL(RPC).host
const OUT = value('out') ?? 'replay.json'
// Txs whose fork gasUsed is at least this get the 2^24 re-run.
const CAP_CHECK_FROM = Number(value('cap-check-from') ?? 12_000_000)
const CAP = 2 ** 24
const survey = JSON.parse(readFileSync(SURVEY, 'utf8'))
// --upto N replays only txs 0..N (a prefix): a Geth backend caps a whole simulate
// request at 50M gas (an RPC setting, not a chain rule), so cross-checks on Geth use
// a short prefix.
const UPTO = value('upto') === undefined ? undefined : Number(value('upto'))
const txs = UPTO === undefined ? survey.txs : survey.txs.slice(0, UPTO + 1)
const hex = (n) => `0x${BigInt(n).toString(16)}`

let id = 0
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  })
  const body = await res.json()
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 400)}`)
  return body.result
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const clientVersion = await rpc('web3_clientVersion', [])
const liveHead = await rpc('eth_getBlockByNumber', ['latest', false])
console.log(
  `live ${RPC_HOST} ${clientVersion}; head ${Number(liveHead.number)} time ${Number(liveHead.timestamp)} gasLimit ${Number(liveHead.gasLimit)}`,
)
if (Number(liveHead.timestamp) >= txs[0].timestamp) {
  console.error(
    'the fork timestamps are not in the future of the live head; re-run survey.mjs with a larger --shift-seconds',
  )
  process.exit(2)
}

// One simulated block per fork timestamp. anvil can mine two blocks with the same
// timestamp, and simulateV1 needs strictly increasing times, so txs that share a fork
// timestamp share one simulated block (same block.timestamp, so the same EAS UIDs).
function blocks(upTo, gasFor) {
  const out = []
  for (let k = 0; k <= upTo; k++) {
    const t = txs[k]
    const call = {
      from: survey.signer,
      ...(t.to ? { to: t.to } : {}),
      data: t.input,
      gas: hex(gasFor(k)),
      maxFeePerGas: hex(10n ** 12n),
      maxPriorityFeePerGas: '0x0',
      nonce: hex(t.nonce),
    }
    if (k > 0 && txs[k - 1].timestamp === t.timestamp) {
      out[out.length - 1].calls.push(call)
      continue
    }
    out.push({
      blockOverrides: { time: hex(t.timestamp) },
      ...(k === 0
        ? { stateOverrides: { [survey.signer]: { balance: hex(10n ** 24n), nonce: hex(t.nonce) } } }
        : {}),
      calls: [call],
    })
  }
  return out
}
const roomy = (k) => Math.min(Math.max(2 * txs[k].gasLimit, 30_000_000), 190_000_000)

async function simulate(upTo, gasFor) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await rpc('eth_simulateV1', [
        { blockStateCalls: blocks(upTo, gasFor), validation: true, traceTransfers: false },
        'latest',
      ])
      return res.flatMap((b) => b.calls)
    } catch (e) {
      if (attempt >= 6) throw e
      console.log(`  retry ${attempt}: ${String(e.message).slice(0, 160)}`)
      await sleep(3000 * attempt)
    }
  }
}

console.log(`\nfull replay: ${txs.length} txs in one eth_simulateV1 request`)
const full = await simulate(txs.length - 1, roomy)
const rows = txs.map((t, k) => {
  const c = full[k]
  const live = Number(c.gasUsed)
  return {
    i: t.i,
    case: t.case,
    verb: t.verb,
    step: t.step,
    kind: t.kind,
    records: t.records,
    groups: t.groups,
    calldataBytes: t.calldataBytes,
    forkGasLimit: t.gasLimit,
    forkGasUsed: t.gasUsed,
    forkStatus: t.status,
    liveStatus: c.status,
    liveGasUsed: live,
    liveError: c.error ? JSON.stringify(c.error).slice(0, 300) : undefined,
    deltaPct: Number((((live - t.gasUsed) / t.gasUsed) * 100).toFixed(3)),
  }
})
const firstBad = rows.findIndex((r) => r.liveStatus !== '0x1')
for (const r of rows) {
  console.log(
    `${String(r.i).padStart(3)} ${String(r.forkGasUsed).padStart(10)} fork ${String(r.liveGasUsed).padStart(10)} live ${String(r.deltaPct).padStart(7)}% ${r.liveStatus} ${r.kind}${r.groups ? ` [${r.groups}]` : ''}${r.liveError ? ` ${r.liveError}` : ''}`,
  )
}
if (firstBad !== -1) console.log(`\nFIRST FAILING CALL: #${firstBad} (calls before it all 0x1)`)

// 2^24 re-runs: the prefix as before, the candidate at exactly 2^24.
console.log(`\n2^24 re-runs (fork gasUsed >= ${CAP_CHECK_FROM})`)
for (const r of rows) {
  if (r.forkGasUsed < CAP_CHECK_FROM && r.liveGasUsed < CAP_CHECK_FROM) continue
  if (firstBad !== -1 && r.i >= firstBad) continue
  await sleep(1500)
  const res = await simulate(r.i, (k) => (k === r.i ? CAP : roomy(k)))
  const prefixOk = res.slice(0, r.i).every((c) => c.status === '0x1')
  const c = res[r.i]
  r.fitsAt2pow24 = !prefixOk ? 'prefix-failed' : c.status === '0x1' ? 'yes' : 'no'
  r.at2pow24 = { status: c.status, gasUsed: Number(c.gasUsed), error: c.error?.message }
  console.log(
    `${String(r.i).padStart(3)} ${String(r.liveGasUsed).padStart(10)} live  fits at 2^24: ${r.fitsAt2pow24.padEnd(3)} ${r.kind}${r.groups ? ` [${r.groups}]` : ''}${c.error ? ` (${c.error.message})` : ''}`,
  )
}

writeFileSync(
  OUT,
  `${JSON.stringify({ rpc: RPC_HOST, clientVersion, liveHead: Number(liveHead.number), rows }, null, 2)}\n`,
)
console.log(`\n→ ${OUT}`)
