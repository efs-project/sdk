---
"@efs/sdk": patch
---

A send that fails with EAS `InvalidSchema` (classified as `SchemaMismatch`) now counts as a definite refusal, the same as any other decoded revert. Before, it fell through to the "may have been sent" states. A named custom error's headline now keeps its arguments, for example `Contract reverted with NotAnchorUID(0xab…, 0x01…).`, so the message says which record failed. Numbers, booleans, and hex the error's ABI declares `address` or `bytes32` (UIDs, accounts) are shown. Every other string or `bytes` argument, and any hex when the ABI item is missing, is shown only by its length, because resolver errors can echo a caller's URI. The full decoded arguments stay on `.cause`.
