---
"@efs/sdk": patch
---

A bad gateway entry now costs only that gateway. Before, a gateway whose base path started with `//` (or `\`) failed the whole mirror before any gateway was tried, even a good one listed first, with an error blaming the mirror. Now a `swarmGateways` entry like that is refused up front, and a bad `ipfsGateways`/`arweaveGateways` entry is one recorded attempt (`ipfsGateways[1]: the entry …`) while the other gateways are still tried. Trailing slashes on a gateway build the same URLs as before. Attempt records and `AllMirrorsFailedError` messages show a gateway as its origin, `/…` in place of any base path, and the content part (`https://bee.example/…/bzz/<ref>/`), so a secret in a gateway base path never appears in attempt records or error messages (`urlUsed` on a successful read is still the full URL you configured).
