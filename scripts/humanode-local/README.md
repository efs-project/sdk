# SDK run on a Humanode-like local chain

LOCAL ONLY. This checks the v1 SDK against a chain that behaves like Humanode Testnet 5:
- Shanghai, chain id 14853;
- a fixed base fee of 715,000 gwei, with nodes that quote a lower next base fee;
- no `evm_*`, `anvil_*` or `eth_simulateV1`;
- `eth_getLogs` refused over 10,000 blocks;
- a 52M per-transaction gas cap.

`chain.mjs` is a dependency-free port of the contracts repo's `packages/hardhat/scripts/humanodeLocalChain.ts` (branch `claude/humanode-v1-rehearsal`). It adds `--load-state` and an optional Multicall3.

1. Deploy EFS v1 on the contracts repo's own Humanode-local chain (its runbook). Copy that state read-only and write the deployment record:
   - `curl -s -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"anvil_dumpState","params":[]}' http://127.0.0.1:<raw anvil port>`, then hex-decode, gunzip and save as `state.json`;
   - `yarn readback:humanode-local` with `EFS_READBACK_OUT` set, which writes `deployment-record.json`.
2. `node chain.mjs --port 8591 --load-state state.json --multicall3 --multicall3-code multicall3.hex`
3. In this repo: `pnpm build`, then `node scripts/humanode-local/run.mjs --sdk "$PWD" --record deployment-record.json [--no-multicall]`

`run.mjs` writes and reads as two signers, anvil's public dev accounts #1 (a local account; viem signs) and #2 (node-signed JSON-RPC). Never use those keys anywhere real. It checks that every transaction it sends is EIP-1559 with `maxFeePerGas` = the base fee, a zero tip, an effective price equal to the base fee, and a gas limit of at most 48M. A fresh deploy has no `/tags/system` (no bootstrap seeds it), so the run first checks that `setOverview` refuses cleanly, then creates the anchor once, as was done by hand on Sepolia.

Result on 2026-12-04 (SDK `feat/humanode-chains` 7cf1b14): all checks pass. 51 transactions, 80.7M gas, 57,733.7 HMND at 715,000 gwei, largest 3.67M gas. Zero `eth_getLogs` calls.
