# EFS SDK

> **This is the earlier EFS SDK, from EFS v1. It was archived in December 2026 and is read-only.** For new apps, use [sdk-v2](https://github.com/efs-project/sdk-v2). This repository uses the same package names as sdk-v2 (`@efs/sdk`, `@efs/solidity`), so check which one you have. EFS v2 lives in [contracts-v2](https://github.com/efs-project/contracts-v2), [sdk-v2](https://github.com/efs-project/sdk-v2) and [client-v2](https://github.com/efs-project/client-v2); start at [github.com/efs-project](https://github.com/efs-project).

The developer SDK for the **Ethereum File System (EFS)** — an on-chain filesystem built on [EAS](https://attest.org) attestations.

> **Status:** the TypeScript SDK reads and writes the EFS v1 filesystem (files, folders, mirrors, folder listings and Overviews), and its only built-in deployment is EFS v1 on Sepolia. Neither package has been published to npm. How it works: [`docs/specs/overview.md`](./docs/specs/overview.md). Decisions: [`docs/adr/`](./docs/adr).

## Two packages, two audiences

| Package | npm | For |
|---|---|---|
| [`packages/sdk`](./packages/sdk) | `@efs/sdk` | **TypeScript** — apps, scripts, agents reading/writing EFS off-chain. viem-native. |
| [`packages/solidity`](./packages/solidity) | `@efs/solidity` | **Solidity** — a compile-in library so your *own contract* can read/write EFS. |

Neither package is on npm, so `npm i @efs/sdk` and `npm i @efs/solidity` install nothing from this project. To use them, build from source and install the packed tarballs:

```bash
git clone https://github.com/efs-project/sdk.git && cd sdk
pnpm install
pnpm --filter @efs/sdk build
(cd packages/sdk && pnpm pack)        # → packages/sdk/efs-sdk-0.0.0.tgz
(cd packages/solidity && pnpm pack)   # → packages/solidity/efs-solidity-0.0.0.tgz
# then, in your app:
npm i /path/to/efs-sdk-0.0.0.tgz viem
npm i /path/to/efs-solidity-0.0.0.tgz
```

## Repo layout

```
packages/
  sdk/         TypeScript SDK   (tsup, viem, vitest)
  solidity/    Solidity library (Foundry, ships .sol source)
examples/      runnable consumers (foundry / hardhat / ts)
docs/adr/      architecture decision records (this repo's decisions)
```

The cross-cutting design lives in the **planning vault**; this repo holds the code and its per-repo ADRs. See [AGENTS.md](./AGENTS.md) for the boundary rule.

## Develop

```bash
pnpm install
pnpm build       # turbo: builds both packages
pnpm test        # turbo: vitest + forge test
pnpm typecheck
pnpm lint        # biome
```

Requires **pnpm 9+**, **Node 20+**, and **Foundry** (for the Solidity package).

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Every change to a published package needs a Changeset.

## License

[MIT](./LICENSE)
