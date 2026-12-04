// node --test scripts/swarm-trial/redact-rpc.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redactRpc, rpcLabel } from './redact-rpc.mjs'

const KEYED = [
  ['https://eth-sepolia.g.alchemy.com/v2/AlchemyKey123', 'AlchemyKey123'],
  ['https://sepolia.example.io/rpc?apikey=InfuraKey456', 'InfuraKey456'],
  ['https://user:Passw0rd789@rpc.example.com/', 'Passw0rd789'],
]

test('rpcLabel keeps only the host', () => {
  assert.equal(rpcLabel(KEYED[0][0]), 'eth-sepolia.g.alchemy.com')
  assert.equal(rpcLabel('http://127.0.0.1:8565'), '127.0.0.1:8565')
  for (const [rpc, secret] of KEYED) assert.ok(!rpcLabel(rpc).includes(secret))
  assert.equal(rpcLabel('not a url with SecretABC'), '<rpc>')
})

test('redactRpc removes the URL and its key-bearing parts from error text', () => {
  for (const [rpc, secret] of KEYED) {
    const text = `HTTP request failed.\n\nURL: ${rpc}\nURL: ${new URL(rpc).href}\nkey ${secret}`
    const out = redactRpc(text, rpc)
    assert.ok(!out.includes(secret), out)
    assert.ok(out.includes(new URL(rpc).host), out)
  }
  assert.equal(redactRpc('nothing here', undefined), 'nothing here')
})

test('one pass: a host that shares a path segment is never garbled', () => {
  const rpc = 'https://sepolia.example.io/sepolia/KEY123456'
  assert.equal(redactRpc(`URL: ${rpc}`, rpc), 'URL: sepolia.example.io')
  const out = redactRpc(`failed: ${rpc}\nkey KEY123456`, rpc)
  assert.ok(!out.includes('KEY123456'), out)
  assert.ok(out.includes('failed: sepolia.example.io\n'), out)
})

test('query and fragment keys are redacted as written and percent-decoded', () => {
  const query = 'https://rpc.example.com/rpc?key=abc%2Fdef123&x=1'
  const q = redactRpc(`URL: ${query}\nbody key=abc/def123 and abc%2Fdef123`, query)
  assert.ok(!q.includes('def123'), q)
  assert.ok(q.startsWith('URL: rpc.example.com\n'), q)
  const fragment = 'https://rpc.example.com/#FRAGKEY123'
  const f = redactRpc(`URL: ${fragment}\nhash FRAGKEY123`, fragment)
  assert.ok(!f.includes('FRAGKEY123'), f)
  assert.ok(f.startsWith('URL: rpc.example.com\n'), f)
  assert.equal(rpcLabel(fragment), 'rpc.example.com')
})
