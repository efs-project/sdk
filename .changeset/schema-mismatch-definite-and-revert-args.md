---
"@efs/sdk": patch
---

A send that fails with EAS `InvalidSchema` (classified as `SchemaMismatch`) now counts as a definite refusal, the same as any other decoded revert. Before, it fell through to the "may have been sent" states. A named custom error's headline now keeps its arguments, for example `Contract reverted with NotAnchorUID(0xab…, 0x01…).`, so the message says which record failed. Hex values, numbers and booleans are shown. A string argument is shown only by its length, because resolver errors can echo a caller's URI. The full decoded arguments stay on `.cause`. A `SchemaMismatch` matched from reason text now quotes that reason.
