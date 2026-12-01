# ADR-0021: Opt-in Swarm (`bzz://`) reads through caller-chosen gateways

**Status:** Accepted
**Date:** 2026-12-01
**Related:** PR #10, ADR-0010 (fetch engine), ADR-0016 (contentHash), ADR-0020 (fail over past a mismatch), planning `Reviews/2026-12-01-swarm-as-an-efs-carrier.md`, planning `Decisions.md` 2026-12-01 (Swarm as a first-class carrier)

## Context

The owner wants Swarm, an Ethereum-aligned storage network, to be a first-class place to keep EFS file bytes. A public Swarm file has a 64-hex reference served by any Bee node at `/bzz/<ref>/`. An encrypted file has a 128-hex reference whose second half is the decryption key. Most readers will use someone else's Bee gateway; the public ones are run by sponsors with their own policies.

## Decision

1. **Opt-in, no default gateway.** `bzz://` mirrors resolve only through `swarmGateways` passed by the caller. Without one, the mirror is skipped as a failed attempt. The SDK never contacts a Bee node the caller didn't name. (IPFS and Arweave keep their built-in defaults; Swarm has no long-standing neutral public gateway to default to.)
2. **Gateways are trusted for availability, never for content.** Bytes are verified against the winning lens's `contentHash`, and a mismatch moves to the next gateway (ADR-0020). Gateway redirects are refused rather than followed, and a malformed gateway entry is rejected up front as `InvalidArgument`.
3. **One `bzz://` grammar for reading and writing:** a lowercase 64-hex reference plus an optional member path (`parseBzzLocator`). The SDK refuses to write a locator it cannot read back (uppercase, `0x`, wrong length, ENS names, feeds, queries, fragments). That way every `bzz://` mirror the SDK confirms is one it can read.
4. **A decryption key never enters a mirror or a log, in any form.** Any token of a mirror URI (host label, path segment, query value, Swarm reference) holding 128 or more hex digits is refused on write. The scan deletes tab/LF/CR first (URL parsers do), also scans the parsed URL (IDNA maps full-width digits), and decodes each run of escapes as UTF-8: text counts exactly as `decodeURIComponent` would, and bytes that aren't text (a key escaped byte by byte) count as two hex digits each, so one malformed escape elsewhere changes nothing. It is also redacted from errors; `data:` is exempt. Broad on purpose: a key leaks as easily through an HTTPS or subdomain gateway link as through `bzz://`, and a published key can never be withdrawn, so an unrelated 128-hex token is refused too. A key re-encoded as a base32 CID is not detected. Member-path segments that decode to a separator or control character are refused, so a gateway can't be steered outside the reference.
5. **Transport key `bzz`, anchor `/transports/swarm`.** The `transports` filter and a deployment's `transports` map share the key `bzz` (`transportKeyForScheme`); `transports` also accepts `swarm`. The on-chain anchor is named after the network, `/transports/swarm` (`transportAnchorSegment`, as `web3` → `onchain`), matching the existing network-named rows (`arweave` for `ar://`). Set by the PM on 2026-12-01 for the v1 Swarm work (the PM's recommendation to James; the anchor itself is created only on forks until a live run is approved).

## Consequences

- Swarm reads work with any Bee gateway, including a local node (`http://localhost:1633` with `allowInsecureHttp` + `allowPrivateHosts`), and a lying gateway costs one attempt, not the read.
- Writing a `bzz://` mirror needs a `/transports/swarm` anchor on the target deployment. Sepolia has none yet; until it does, an HTTPS gateway link under `/transports/https` works today.
- Not in scope: uploading to Swarm, postage, feeds, ENS resolution and encrypted content. A client-level default for `swarmGateways` (instead of per call) is a follow-up.

## Alternatives considered

- **Default to a public Bee gateway.** Rejected: it would make one sponsor the silent dependency of every read and leak every reader's requests to it.
- **Keep the first cut's opaque write seam** (any public `bzz://` name or path writable, root-only reads). Rejected: it let uppercase, `0x` and ENS forms confirm on-chain and then fail every SDK read.
- **Guard only `bzz://` against keys.** Rejected: the HTTPS gateway form is how a key would actually leak.
