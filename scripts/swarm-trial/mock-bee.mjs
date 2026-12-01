/**
 * A local stand-in for a Bee gateway, for the Swarm trial on forks and local chains
 * (no public Swarm upload). It serves files the way Bee serves a single-file upload:
 * `GET /bzz/<ref>/` returns the bytes, anything else is 404.
 *
 * A file's reference is its `ref` when given (a real Swarm reference, e.g. to serve
 * wrong bytes for it), else a MOCK one: `sha256(bytes)` in hex, not a Swarm BMT root,
 * so it resolves only here. A real upload (`POST /bzz?name=…` on a Bee node) returns a
 * different reference; the live runbook uses those.
 *
 * `liar: true` serves every file with one byte flipped, to show that the SDK refuses
 * wrong bytes and fails over to the next gateway (ADR-0020).
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

/** The mock reference for some bytes: 64 lowercase hex. */
export function mockRef(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Start a mock gateway on 127.0.0.1 (random port).
 * @param {{ name: string, bytes: Uint8Array, ref?: string }[]} files
 * @param {{ liar?: boolean }} [opts]
 * @returns {Promise<{ url: string, refs: Record<string, string>, close: () => Promise<void> }>}
 */
export async function startMockBee(files, opts = {}) {
  const byRef = new Map()
  const refs = {}
  for (const f of files) {
    const ref = f.ref ?? mockRef(f.bytes)
    refs[f.name] = ref
    let body = Buffer.from(f.bytes)
    if (opts.liar) {
      body = Buffer.from(body)
      body[0] ^= 0xff
    }
    byRef.set(ref, body)
  }
  // Like the public Bee gateways, let a browser app (the v1 Explorer) GET from any
  // origin. Only reads are served.
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET' }
  const server = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'access-control-allow-headers': '*' }).end()
      return
    }
    const match = /^\/bzz\/([0-9a-f]{64})\/$/.exec(req.url ?? '')
    const body = match ? byRef.get(match[1]) : undefined
    if (req.method !== 'GET' || !body) {
      res.writeHead(404, cors).end('not found')
      return
    }
    res.writeHead(200, {
      ...cors,
      'content-type': 'application/octet-stream',
      'content-length': body.length,
    })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    refs,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
