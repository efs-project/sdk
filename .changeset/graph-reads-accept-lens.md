---
"@efs/sdk": minor
---

`efs.mirrors.list`, `efs.graph.tags.list` and `efs.props.get`/`list` now take a `Lens` (`lens()`, `identity()`), as the `fs.*` reads do. Before, a `Lens` passed to `mirrors.list` threw `TypeError: attesters.map is not a function`.

- `mirrors.list` and `graph.tags.list` take `Lens | Address | readonly Address[]`, in order. An address list now gets the same checks as a `Lens`: an invalid address is `InvalidArgument`, duplicates are dropped, and more than `MAX_LENSES` (20) is `MaxLensesExceeded`. Before, a list went to the chain unchecked.
- `props.get`/`list` take `Lens | Address`. They read one attester, so a `Lens` that resolves to more than one address is `InvalidArgument`.
- Anything that is not a `Lens` or an address (an object without `resolve`, a number, an address list where only `Lens | Address` is allowed) is `InvalidArgument` in every lens-taking read, `fs.*` included, never a raw `TypeError`. A failed ENS lookup inside `identity()` surfaces as a typed `EfsError`, as it does in `fs.*`.
- With no lens and no connected account, these verbs still throw `LensRequired`; they do not fall back to the system lens.
