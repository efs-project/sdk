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
4. **A decryption key never enters a mirror or a log, in any form.** 128-hex Swarm references are refused on write and redacted from errors. This covers every Swarm scheme and HTTPS gateway paths (`/bzz/`, `/bzz-raw/`, `/bytes/`, `/chunks/`); a gateway link is the likeliest accident.
5. **Transport key `bzz`.** The `transports` filter, a deployment's `transports` map and the `/transports/bzz` anchor lookup share the key `bzz` (`transportKeyForScheme`); `transports` also accepts `swarm`. If the Sepolia anchor is named `swarm` instead (decision pending with the owner), the anchor lookup gains a `bzz` → `swarm` alias, as `web3` → `onchain` already has.

## Consequences

- Swarm reads work with any Bee gateway, including a local node (`http://localhost:1633` with `allowInsecureHttp` + `allowPrivateHosts`), and a lying gateway costs one attempt, not the read.
- Writing a `bzz://` mirror needs a `/transports/<key>` anchor on the target deployment. Sepolia has none yet; until it does, an HTTPS gateway link under `/transports/https` works today.
- Not in scope: uploading to Swarm, postage, feeds, ENS resolution and encrypted content. A client-level default for `swarmGateways` (instead of per call) is a follow-up.

## Alternatives considered

- **Default to a public Bee gateway.** Rejected: it would make one sponsor the silent dependency of every read and leak every reader's requests to it.
- **Keep the first cut's opaque write seam** (any public `bzz://` name or path writable, root-only reads). Rejected: it let uppercase, `0x` and ENS forms confirm on-chain and then fail every SDK read.
- **Guard only `bzz://` against keys.** Rejected: the HTTPS gateway form is how a key would actually leak.
