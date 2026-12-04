---
"@efs/sdk": minor
---

`efs.mirrors.list`, `efs.graph.tags.list` and `efs.props.get`/`list` now take a `Lens` (`lens()`, `identity()`), as the `fs.*` reads do. Before, a `Lens` passed to `mirrors.list` threw `TypeError: attesters.map is not a function`.

- **Types.** `mirrors.list` and `graph.tags.list` take `Lens | Address | readonly Address[]`, in order. `props.get`/`list` take `Lens | Address`. They read one attester, so a `Lens` that resolves to more than one address is `InvalidArgument`, and so is an address list, even one of a single address.
- **ENS goes through the chain-guarded client.** An `identity()` lens is resolved through the same guarded client the read uses. On a provider that has switched chains, the read fails closed and never resolves the name on another chain. A failed ENS lookup surfaces as a typed `EfsError`, as in `fs.*`.
- **Bad input is typed.** A lens value that is not a `Lens` or an address is `InvalidArgument`, never a raw `TypeError`. That covers an object without `resolve`, a number, and an address list where only `Lens | Address` is allowed. It applies in `fs.*` too, through `resolveLens`. (`fs.*` treats a `null` lens as no lens and falls back to its defaults; these three verbs refuse `null`.)

**Upgrading: behaviour changes for address lists in `mirrors.list` / `graph.tags.list`.** A list now gets the same checks as a `Lens`. Before, it went to the chain unchecked.
- An invalid address is `InvalidArgument`.
- A duplicate is dropped, so `[A, A]` reads `A` once and no longer returns its rows twice.
- More than `MAX_LENSES` (20) is `MaxLensesExceeded`.
- An empty list, or a custom `Lens` that resolves to nothing, throws `LensRequired` (the exported class, as in `fs.*`). Before, it returned `[]`, which looked like "no mirrors" or "no tags".

No lens and no connected account is still `LensRequired`, now thrown as the `LensRequired` class (it was an `EfsError` with that code). These verbs fall back only to the connected account: not to the client's `defaultLens`, not to the system lens. That fallback is unchanged by this release, but it is narrower than the `fs.*` one. Error messages now name the verb (`efs.mirrors.list:`, `efs.graph.tags.list:`, `efs.props.get:`), not the namespace. `graph.tags.list` resolves the lens before the `/tags/<name>` lookup, so a bad lens costs no contract reads. `props.get` now resolves the deployment before the lens, as `fs.*` and `props.list` do, so on an unsupported chain it throws `DeploymentNotFound` before `LensRequired`.

No caller is affected: neither the v1 consumers nor this repo's docs pass an address list to these verbs.
