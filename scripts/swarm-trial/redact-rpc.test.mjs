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
