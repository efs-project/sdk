---
"@efs/sdk": patch
---

Gateway lists are sturdier. A gateway URL is built by setting the path on the gateway's own origin, so a base path can never move a read to another host; a `swarmGateways` entry whose base path starts with `//` (or `\`) is refused up front, and a bad `ipfsGateways`/`arweaveGateways` entry is skipped as one recorded attempt (`ipfsGateways[1] skipped: …`) instead of failing the whole mirror before any gateway is tried. Adds `ResolvedTransport.candidates()` and the `GatewayCandidate` type. Attempt records and `AllMirrorsFailedError` messages now show a gateway as its origin, `/…` in place of any base path, and the content part (`https://bee.example/…/bzz/<ref>/`), so a secret in a gateway base path is never echoed.
