# ADR-0022: Scan for Swarm keys in the URL readers actually fetch

**Status:** Accepted
**Date:** 2026-12-01
**Related:** PR #12 (implementation), ADR-0021 (superseded in part: item 4's scan rule), the v2 SDK `carriesEncryptedReference` and contracts `locators.json` (the same rule, shared vectors)

## Context

ADR-0021 item 4 refuses any mirror URI with a token of 128+ hex digits (a Swarm encrypted reference embeds its decryption key), scanning the text "after percent-decoding". As first implemented, that meant `decodeURIComponent` on the whole URI, scanning the raw text when it threw. An expert review and an automated security scan of PR #12 found three problems with that and with the first replacement:

- **A raw tab, LF or CR split a key.** URL parsers (WHATWG) delete those characters anywhere in a URL, so `…/bzz/<64 hex>\n<64 hex>/` passed the scan while the SDK's own reader fetched `…/bzz/<128 hex>/` and printed the key. This was present from the start.
- **The raw-text fallback misjudged non-ASCII text.** One malformed escape sent the whole URI to raw text, where every `%XX` counts as two hex digits, so an escaped CJK file name read as a 128-hex "key" (a false refusal; keys themselves were still caught).
- **Decoding each `%XX` on its own** (the first fix, and the v2 rule at the time) mapped non-ASCII bytes to a non-hex mark. That missed a key escaped as its 64 raw bytes, and stopped escaped Unicode whitespace from splitting tokens as `decodeURIComponent` does.

## Decision

The token scan of ADR-0021 item 4 runs on the URL readers actually fetch:

1. Delete tab, LF and CR (as URL parsers do), then scan that string **and** its parsed `new URL(…).href` when it parses (host mapping turns full-width digits into ASCII hex).
2. Decode each **run** of `%XX` escapes as UTF-8. Valid text decodes exactly as `decodeURIComponent` would (an escaped CJK name is not hex; escaped Unicode whitespace still splits). Bytes that are not text (a key escaped byte by byte, overlong forms) count as the two hex digits each escape writes. A malformed escape elsewhere changes nothing.
3. Writes refuse any mirror URI with an embedded tab or line break: the stored string would not be the URL readers fetch.

Everything else in item 4 stands: any token of 128+ hex digits is refused on write and redacted from errors, `data:` is exempt, the rule is broad on purpose, and a key re-encoded as a base32 CID is not detected.

## Consequences

- On every URI `decodeURIComponent` accepts, the scan sees the same text as before; it refuses more only where a URL parser would reassemble a key (tab/LF/CR, full-width host) or where escaped bytes are not text.
- A mirror carrying an embedded tab or line break, previously accepted, is now refused on write (behaviour change, in the patch changeset).
- The v2 SDK and the contracts `locators.json` vectors should match this rule; PR #12's review record lists the distinguishing cases.

## Alternatives considered

- **OR the raw-text scan with the decoded one** (the automated scan's suggestion). Rejected: it reinstates the CJK false refusal on every URI, not just malformed ones.
- **Decode each `%XX` on its own.** Rejected: misses a key escaped as raw bytes (above).
- **Edit ADR-0021 item 4 in place.** Rejected: an Accepted decision changes by supersession (docs/adr/README.md).
