/**
 * Keep an RPC URL's secrets out of logs and the `--out` summary. Providers put API
 * keys in the path (`/v2/<key>`), the query (`?apikey=`) or the userinfo
 * (`user:pass@`), so only the host is ever shown.
 */

/** The host of `rpc` (`eth-sepolia.g.alchemy.com`, `127.0.0.1:8565`), never its
 * path, query or credentials. An unparseable value is not echoed at all. */
export function rpcLabel(rpc) {
  try {
    const host = new URL(rpc).host
    return host === '' ? '<rpc>' : host
  } catch {
    return '<rpc>'
  }
}

/** Replace every occurrence of `rpc` in `text` with its host, and every part that
 * could be a key with `<redacted>`: viem errors print `URL: <rpc>` and redact only the
 * userinfo. Over-redacts on purpose (a 6+ character path segment anywhere). */
export function redactRpc(text, rpc) {
  let out = String(text)
  if (!rpc) return out
  const label = rpcLabel(rpc)
  const secrets = [rpc]
  try {
    const url = new URL(rpc)
    secrets.push(url.href)
    if (url.pathname.length > 1) secrets.push(url.pathname)
    if (url.search) secrets.push(url.search.slice(1))
    // A key also shows up on its own (a viem body, a provider message): every path
    // segment, query value and credential long enough to be one.
    const parts = [...url.pathname.split('/'), ...url.searchParams.values()]
    parts.push(url.username, url.password)
    for (const part of parts) if (part.length >= 6) secrets.push(part)
  } catch {}
  // Longest first, so a whole URL is replaced before any part of it.
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join(secret === rpc || secret.includes('://') ? label : '<redacted>')
  }
  return out
}
