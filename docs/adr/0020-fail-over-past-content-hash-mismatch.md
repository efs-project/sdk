# ADR-0020: Fail over past a content-hash mismatch

**Status:** Accepted
**Date:** 2026-12-01
**Related:** PR #10 (opt-in Swarm reads), ADR-0010 (fetch/verify/mirror engine; superseded in part), ADR-0016 (contentHash), `docs/specs/content-hash.md`, planning `Reviews/2026-12-01-swarm-as-an-efs-carrier.md`

## Context

ADR-0010's engine returned the **first** mirror or gateway that produced bytes, whatever their hash status. The strict sugar (`readBytes`/`readText`/`readJson`) then threw on `mismatch`, so one bad source ended the read even when a later source held the right bytes.

Mirrors are lens-scoped (the winning publisher's own mirrors only), so a stranger cannot plant one. The likeliest source of wrong bytes is therefore a **third-party gateway**: a public IPFS gateway, or a Bee gateway for Swarm (PR #10), where the caller lists several precisely so that one bad gateway is survivable. A stale mutable host (an `https://` URL whose file changed, or a Swarm feed that moved) is the other case. Under first-bytes-win, a single misbehaving gateway was a denial of service against strict reads.

## Decision

A content-hash **mismatch does not end the search.** `fetchVerified` records the mismatch as an attempt (`reason` names it) and keeps trying the remaining gateways and mirrors in order.

- The first source whose bytes **verify** (`matches-author`) is returned, with the earlier mismatches in `attempts`.
- If no source verifies but at least one produced bytes, the **first mismatching result** is returned with status `mismatch` (the forensic `read` sees those bytes; the strict sugar throws `ContentHashMismatch`, as before).
- If nothing produced bytes, `AllMirrorsFailedError` as before.
- `malformed-claim` and `no-claim` return at once: they are properties of the claim, not the bytes, so no other source can do better.

The declared-`size` consistency check stays post-fetch: hash-matching bytes are unique, so a size disagreement is a defect of the claim that no other mirror can fix.

## Consequences

- One lying gateway or stale mirror no longer blocks a strict read when a good copy exists. Each extra source tried after a mismatch costs up to one more `timeoutMs` and `maxBytes` — the same bound a network failure already incurs.
- The engine may hold the first mismatching body (≤ `maxBytes`) while it tries the rest: at most one extra buffer.
- Mismatches are never silent: each is in `attempts`, and an unverified result still reports `mismatch`.
- No public type changes. Behaviour changes only when the first source mismatches and a later one verifies — previously a throw (strict) or mismatching bytes (forensic), now the verified copy. Covered by the minor changeset with PR #10.

## Alternatives considered

- **Keep first-bytes-win, document it as a limit.** Rejected: it makes the gateway list useless against the failure it exists for.
- **Retry only in the strict sugar.** Rejected: the forensic `read` should also prefer a verified copy when one exists; it still sees the mismatch in `attempts`.
- **Retry only within one mirror's gateways, not across mirrors.** Rejected: a stale `https://` mirror followed by a good `ipfs://` mirror is the same failure.
