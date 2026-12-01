---
"@efs/sdk": minor
---

Read Swarm `bzz://` mirrors through Bee gateways you pass as `swarmGateways` (opt-in; no default gateway). Public 64-hex references and member paths resolve to `/bzz/<ref>/<path>`; bytes are verified against the lens's `contentHash` like any mirror (ADR-0021). `transports` accepts `bzz` or `swarm`; writing a `bzz://` mirror resolves the `/transports/swarm` anchor.

Mirror reads no longer stop at the first copy whose bytes mismatch the claim: the engine logs the mismatch and tries the remaining gateways and mirrors, returning the first copy that verifies (ADR-0020). When none verifies, behaviour is unchanged (`mismatch` from `read`, `ContentHashMismatch` from the strict sugar).

Behaviour changes for writers: a mirror carrying an encrypted Swarm reference (its second half is a decryption key) is now refused in any form, including HTTPS gateway links, and a `bzz://` mirror must use the canonical form the SDK can read back. A malformed `swarmGateways` value is an `InvalidArgument` at the call. Attempt records now label an unparseable mirror's scheme with the transport key (`ar` → `arweave`), or `unknown`.
