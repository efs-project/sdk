/**
 * Keep an RPC URL's secrets out of logs and the `--out` summary. Providers put API
 * keys in the path (`/v2/<key>`), the query (`?apikey=`), the fragment or the
 * userinfo (`user:pass@`), so only the host is ever shown.
 */

/** The host of `rpc` (`eth-sepolia.g.alchemy.com`, `127.0.0.1:8565`), never its
 * path, query, fragment or credentials. An unparseable value is not echoed at all. */
export function rpcLabel(rpc) {
  try {
    const host = new URL(rpc).host
    return host === '' ? '<rpc>' : host
  } catch {
    return '<rpc>'
  }
}

/** Every piece of `rpc` that could be (or carry) a key: the whole URL, and each path
 * segment, query/fragment piece and credential of 6+ characters, as written and
 * percent-decoded. */
function secretsOf(rpc) {
  const urls = new Set([rpc])
  const parts = new Set()
  try {
    const url = new URL(rpc)
    urls.add(url.href)
    const pieces = [
      ...url.pathname.split('/'),
      url.username,
      url.password,
      // The raw query and fragment, and each `&`/`=` piece of them.
      ...[url.search.slice(1), url.hash.slice(1)].flatMap((raw) => [raw, ...raw.split(/[&=]/)]),
    ]
    for (const piece of pieces) {
      parts.add(piece)
      try {
        parts.add(decodeURIComponent(piece.replace(/\+/g, ' ')))
        parts.add(decodeURIComponent(piece))
      } catch {}
    }
  } catch {}
  for (const url of urls) parts.delete(url)
  return { urls: [...urls], parts: [...parts].filter((part) => part.length >= 6) }
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replace `rpc` in `text` with its host and every part that could be a key with
 * `<redacted>`, in ONE pass (longest match first), so a replacement is never
 * re-scanned: viem errors print `URL: <rpc>` and redact only the userinfo.
 * Over-redacts on purpose (a 6+ character path segment anywhere else in `text`). */
export function redactRpc(text, rpc) {
  const out = String(text)
  if (!rpc) return out
  const label = rpcLabel(rpc)
  const { urls, parts } = secretsOf(rpc)
  const all = [...urls, ...parts].sort((a, b) => b.length - a.length)
  const pattern = new RegExp(all.map(escapeRegExp).join('|'), 'g')
  return out.replace(pattern, (match) => (urls.includes(match) ? label : '<redacted>'))
}
