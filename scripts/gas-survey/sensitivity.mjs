#!/usr/bin/env node
/**
 * Gas survey, step 3 (READ-ONLY): how close is the file-write's 7-record multiAttest
 * (MIRROR + 3 key ANCHORs + 3 PROPERTYs) to 2^24, and how does it grow with the
 * mirror URI / contentType length? Takes one captured tx, lengthens its MIRROR URI or
 * its contentType PROPERTY value, and simulates it on live Sepolia (eth_simulateV1,
 * after the same captured prefix), once with a roomy gas limit and once at 2^24.
 *
 *   node scripts/gas-survey/sensitivity.mjs --survey survey.json --tx <i> --rpc <sepolia-rpc>
 */

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const fromSdk = createRequire(new URL('../../packages/sdk/package.json', import.meta.url))
const {
  decodeFunctionData,
  encodeFunctionData,
  decodeAbiParameters,
  encodeAbiParameters,
  parseAbi,
} = await import(fromSdk.resolve('viem'))

const argv = process.argv.slice(2)
const value = (name) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? undefined : argv[i + 1]
}
const survey = JSON.parse(readFileSync(value('survey') ?? 'survey.json', 'utf8'))
// --rpc, else SEPOLIA_RPC_URL, else a keyless public endpoint. Never hardcode a keyed URL,
// and only ever print or record the host.
const RPC =
  value('rpc') ?? process.env.SEPOLIA_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com'
const RPC_HOST = new URL(RPC).host
const K = Number(value('tx'))
const CAP = 2 ** 24
const txs = survey.txs
const S = survey.deployment.schemas
const hex = (n) => `0x${BigInt(n).toString(16)}`
const easAbi = parseAbi([
  'function multiAttest((bytes32 schema, (address recipient, uint64 expirationTime, bool revocable, bytes32 refUID, bytes data, uint256 value)[] data)[] multiRequests) payable returns (bytes32[])',
])

let id = 0
async function rpc(method, params) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    const body = await res.json()
    if (!body.error) return body.result
    if (attempt >= 5) throw new Error(`${method}: ${JSON.stringify(body.error).slice(0, 300)}`)
    await new Promise((r) => setTimeout(r, 3000 * attempt))
  }
}

function blocksWith(lastInput, lastGas) {
  const out = []
  for (let k = 0; k <= K; k++) {
    const t = txs[k]
    const call = {
      from: survey.signer,
      ...(t.to ? { to: t.to } : {}),
      data: k === K ? lastInput : t.input,
      gas: hex(k === K ? lastGas : Math.min(Math.max(2 * t.gasLimit, 30_000_000), 190_000_000)),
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

async function price(input) {
  const out = []
  for (const gas of [60_000_000, CAP]) {
    const res = (
      await rpc('eth_simulateV1', [
        { blockStateCalls: blocksWith(input, gas), validation: true },
        'latest',
      ])
    ).flatMap((b) => b.calls)
    if (!res.slice(0, K).every((c) => c.status === '0x1')) throw new Error('prefix failed')
    out.push(res[K])
    await new Promise((r) => setTimeout(r, 1000))
  }
  return { gasUsed: Number(out[0].gasUsed), ok: out[0].status, fits: out[1].status === '0x1' }
}

const t = txs[K]
const { args } = decodeFunctionData({ abi: easAbi, data: t.input })
const groups = args[0]
const lc = (x) => x.toLowerCase()

function variant({ uriPad = 0, typePad = 0 }) {
  const g2 = groups.map((g) => ({
    schema: g.schema,
    data: g.data.map((d, j) => {
      if (lc(g.schema) === lc(S.mirror) && uriPad > 0) {
        const [transport, uri] = decodeAbiParameters(
          [{ type: 'bytes32' }, { type: 'string' }],
          d.data,
        )
        const data = encodeAbiParameters(
          [{ type: 'bytes32' }, { type: 'string' }],
          [transport, `${uri}${uri.includes('?') ? '&' : '?'}p=${'x'.repeat(uriPad - 3)}`],
        )
        return { ...d, data }
      }
      // The first PROPERTY is contentType in the planner's order; pad it as a MIME parameter.
      if (lc(g.schema) === lc(S.property) && j === 0 && typePad > 0) {
        const [v] = decodeAbiParameters([{ type: 'string' }], d.data)
        return {
          ...d,
          data: encodeAbiParameters([{ type: 'string' }], [`${v}; x=${'y'.repeat(typePad - 5)}`]),
        }
      }
      return d
    }),
  }))
  return encodeFunctionData({ abi: easAbi, functionName: 'multiAttest', args: [g2] })
}

const firstProp = groups.find((g) => lc(g.schema) === lc(S.property))?.data[0]
const firstValue = firstProp ? decodeAbiParameters([{ type: 'string' }], firstProp.data)[0] : '?'
console.log(
  `${RPC_HOST}: tx #${K}: ${t.kind} [${t.groups}] (${t.case}); first PROPERTY value "${firstValue}"`,
)
for (const [label, v] of [
  ['as captured', {}],
  ['URI +32 B', { uriPad: 32 }],
  ['URI +64 B', { uriPad: 64 }],
  ['URI +128 B', { uriPad: 128 }],
  ['URI +512 B', { uriPad: 512 }],
  ['contentType +32 B', { typePad: 32 }],
  ['contentType +64 B', { typePad: 64 }],
]) {
  const r = await price(v.uriPad || v.typePad ? variant(v) : t.input)
  console.log(
    `${label.padEnd(18)} ${String(r.gasUsed).padStart(10)} gas  ${r.ok}  fits at 2^24: ${r.fits ? 'yes' : 'no'}  (headroom ${CAP - r.gasUsed})`,
  )
}
