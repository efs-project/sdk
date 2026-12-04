---
"@efs/sdk": minor
---

`efs.mirrors.list`, `efs.graph.tags.list` and `efs.props.get`/`list` now take a `Lens` (`lens()`, `identity()`), as the `fs.*` reads do. Before, a `Lens` passed to `mirrors.list` threw `TypeError: attesters.map is not a function`.

- **Types.** `mirrors.list` and `graph.tags.list` take `Lens | Address | readonly Address[]`, in order. `props.get`/`list` take `Lens | Address`. They read one attester, so a `Lens` that resolves to more than one address is `InvalidArgument`, and so is an address list, even one of a single address.
- **ENS goes through the chain-guarded client.** An `identity()` lens is resolved through the same guarded client the read uses. On a provider that has switched chains, the read fails closed and never resolves the name on another chain. A failed ENS lookup surfaces as a typed `EfsError`, as in `fs.*`.
- **Bad input is typed.** Anything that is not a `Lens` or an address is `InvalidArgument` in every lens-taking read, `fs.*` included, never a raw `TypeError`. That covers an object without `resolve`, a number, `null`, and an address list where only `Lens | Address` is allowed.

**Upgrading: behaviour changes for address lists in `mirrors.list` / `graph.tags.list`.** A list now gets the same checks as a `Lens`. Before, it went to the chain unchecked.
- An invalid address is `InvalidArgument`.
- A duplicate is dropped, so `[A, A]` reads `A` once and no longer returns its rows twice.
- More than `MAX_LENSES` (20) is `MaxLensesExceeded`.
- An empty list, or a custom `Lens` that resolves to nothing, is `LensRequired`, as in `fs.*`. Before, it returned `[]`, which looked like "no mirrors" or "no tags".

No lens and no connected account is still `LensRequired`; these verbs do not fall back to the system lens. Error messages now name the verb (`efs.mirrors.list:`, `efs.graph.tags.list:`, `efs.props.get:`), not the namespace. `graph.tags.list` resolves the lens before the `/tags/<name>` lookup, so a bad lens costs no reads.

No caller is affected: neither the v1 consumers nor this repo's docs pass an address list to these verbs.
