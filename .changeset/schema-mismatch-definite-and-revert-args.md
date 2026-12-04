---
"@efs/sdk": patch
---

A send that fails with EAS `InvalidSchema` (classified as `SchemaMismatch`) now counts as a definite refusal, the same as any other decoded revert. Before, it fell through to the "may have been sent" states. A named custom error's headline now keeps its arguments, for example `Contract reverted with NotAnchorUID(0xab…, 0x01…).`, so the message says which record failed. Addresses and 32-byte values (UIDs), numbers and booleans are shown. A string, or hex of any other width (a `bytes` value), is shown only by its length, because resolver errors can echo a caller's URI. The full decoded arguments stay on `.cause`.
