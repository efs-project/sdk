#!/usr/bin/env node
/**
 * Gas survey, step 4: print the markdown tables RESULTS.md quotes from a replay.json.
 *
 *   node scripts/gas-survey/report.mjs replay.json
 */

import { readFileSync } from 'node:fs'

const { rows } = JSON.parse(readFileSync(process.argv[2] ?? 'replay.json', 'utf8'))
const CAP = 2 ** 24
const fmt = (n) => n.toLocaleString('en-US')

console.log(
  '| # | Case | Verb / step | Tx | Records | Calldata B | Gas limit (viem, fork) | gasUsed (live) | > 2^24? | Runs at 2^24? |',
)
console.log('|---:|---|---|---|---:|---:|---:|---:|---|---|')
for (const r of rows) {
  const tx = r.kind + (r.groups ? ` [${r.groups}]` : '')
  console.log(
    `| ${r.i} | ${r.case} | ${r.verb} | ${tx} | ${r.records ?? '–'} | ${fmt(r.calldataBytes)} | ${fmt(r.forkGasLimit)} | ${fmt(r.liveGasUsed)} | ${r.liveGasUsed > CAP ? '**yes**' : 'no'} | ${r.fitsAt2pow24 ?? '(not re-run: < 12M)'} |`,
  )
}

console.log('\n| Case | Txs | Total gasUsed (live) | Largest tx | Txs over 2^24 |')
console.log('|---|---:|---:|---:|---:|')
const byCase = new Map()
for (const r of rows) {
  if (!byCase.has(r.case)) byCase.set(r.case, [])
  byCase.get(r.case).push(r)
}
for (const [c, rs] of byCase) {
  const total = rs.reduce((a, r) => a + r.liveGasUsed, 0)
  const max = Math.max(...rs.map((r) => r.liveGasUsed))
  console.log(
    `| ${c} | ${rs.length} | ${fmt(total)} | ${fmt(max)} | ${rs.filter((r) => r.liveGasUsed > CAP).length} |`,
  )
}
const worst = Math.max(...rows.map((r) => Math.abs(r.deltaPct)))
const bad = rows.filter((r) => r.liveStatus !== '0x1').length
console.log(`\nfork vs live: ${rows.length} txs, worst |delta| ${worst}%, ${bad} live failures`)
