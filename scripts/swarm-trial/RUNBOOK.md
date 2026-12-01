# Swarm in EFS v1: trial runbook

Records three small public files as EFS v1 files whose bytes live on Swarm, then reads
them back verified. It runs on a Sepolia fork or a local chain today. A live Sepolia run
is one reviewed step, below, and has **not** been done.

- **Tier (a), no catalog change:** HTTPS gateway mirrors, `https://<gateway>/bzz/<ref>/`,
  under the existing `/transports/https` anchor.
- **Tier (b), native Swarm:** `bzz://<ref>/` mirrors under `/transports/swarm`, read
  through Bee gateways the reader chooses (SDK ADR-0021). The script creates the anchor
  when asked (`--create-swarm-anchor`).

Files: `kite.txt` (already public on Swarm), `eip-155.md` and `erc-20.md` (CC0). See
`files/NOTICE.md`.

## What a run checks (7 checks, all must pass)

1. Before any write: every gateway serves bytes whose SHA-256 matches the local file.
2. Tier (a): `kite.txt` reads back `matches-author` through an HTTPS gateway mirror.
3. Tier (b): `kite.txt`, `eip-155.md` and `erc-20.md` read back through native
   `bzz://` (`transports: ['swarm']`), byte-identical.
4. Wrong bytes: a local "liar" gateway serves every file with one byte flipped.
   - Liar first, honest second: the mismatch is logged and the honest copy wins
     (ADR-0020).
   - Only the liar: `readBytes` throws `ContentHashMismatch`, and `read` reports
     `mismatch`.

The liar is a local, read-only server, so check 4 runs on live runs too. Nothing wrong is
ever written on-chain.

## Rehearsal 1: Sepolia fork (no broadcast)

```bash
pnpm --filter @efs/sdk build
anvil --port 8565 --fork-url https://ethereum-sepolia-rpc.publicnode.com --auto-impersonate
node scripts/swarm-trial/trial.mjs --rpc http://127.0.0.1:8565 --mock-bee --create-swarm-anchor --out fork-summary.json
```

Signs as the curator, 0x11CbE1b6…9912, impersonated. `--mock-bee` serves the two EIP
files from a local mock Bee (mock references, no public upload); `kite.txt` is read from
the public gateways.

## Rehearsal 2: local chain (contracts deployed fresh)

In efs-project/contracts at `main`, `packages/hardhat`:

```bash
MAINNET_FORKING_ENABLED=true npx hardhat node --network hardhat --no-deploy --port 8555
LOCALHOST_RPC_URL=http://127.0.0.1:8555 yarn deploy:efs --network localhost
LOCALHOST_RPC_URL=http://127.0.0.1:8555 yarn deploy:efs-views --network localhost
git checkout -- ../nextjs/contracts/deployedContracts.ts   # the deploy rewrites it
```

Then, here:

```bash
node scripts/swarm-trial/trial.mjs --rpc http://127.0.0.1:8555 --deployment scripts/swarm-trial/local-31337.json --mock-bee --create-swarm-anchor
```

`local-31337.json` holds the deterministic core addresses and schema UIDs. If
`deploy:efs-views` prints different view addresses, update the three view entries.
Signs as hardhat account 0.

## Recorded results (2026-12-01)

Both rehearsals passed 7 of 7: on a fork of live Sepolia, and on a local chain with
contracts `main` bcdf162 at the pinned fork block.

| Step (Sepolia fork) | What it writes | Txs | Gas |
|---|---|---:|---:|
| `/swarm-trial/https/kite.txt` | folders, DATA, 2 HTTPS MIRRORs, contentHash / size / contentType, placement | 6 | 12,234,929 |
| `/transports/swarm` | one non-revocable ANCHOR under `/transports` | 1 | 805,353 |
| `/swarm-trial/bzz/kite.txt` | folder, DATA, HTTPS MIRROR then `bzz://` MIRROR (newest wins in the router, so it opens as Swarm), properties, placement | 5 | 10,535,255 |
| `/swarm-trial/bzz/eip-155.md` | DATA, `bzz://` MIRROR, properties, placement | 3 | 8,169,817 |
| `/swarm-trial/bzz/erc-20.md` | same | 3 | 8,168,559 |
| **Total** | | **18** | **39,913,913** |

Local chain: also 18 txs, 39.6M gas. Gas doesn't depend on file size: the bytes stay on
Swarm, and only the mirror URL goes on-chain.

## Explorer read-back

The v1 Explorer (efs-project/contracts PR #64, owned by the EFS v1 Dev) is checked
against the fork holding the trial data. These steps are a DRAFT until #64 merges.

With #64, the Explorer checks every external mirror (https, ipfs, ar, and native `bzz://`)
against the winning author's `contentHash` before showing it:
- **A mismatch:** refused.
- **No claim, or an unreadable one:** "Unverified".
- **Native `bzz://` with no claim:** download-only, behind an explicit unchecked button.

Steps:
1. Run the Explorer with `NEXT_PUBLIC_SWARM_GATEWAY=<Bee API origin>`.
   - For the mock Bee (a local `http://` origin), also set
     `NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP=1`, which admits localhost only.
   - The mock Bee sends the CORS headers the browser needs.
2. Open `/#<chain>/swarm-trial/<file>?lenses=<writer>` for each file.
3. Expect a "Swarm" (`/bzz/` files) or "HTTPS" (`/https/` file) badge, "Verified", and
   the preview. The router opens the newest tier-4 mirror, so `/bzz/kite.txt` opens as
   Swarm.
4. Wrong bytes: point the gateway at the liar mock Bee. Expect "doesn't match the
   publisher's fingerprint", with no preview and no save.

## Live run (later, only once each step is approved)

Each step below is an outward act that needs explicit approval: publishing files,
creating a permanent Sepolia name, and writing from the curator key.

1. **Upload the two EIP files to Swarm.** Use your own Bee node (with a postage batch)
   or the free public gateway; the choice is pending. Example for a node:

   ```bash
   curl -X POST -H 'Content-Type: text/markdown' -H "swarm-postage-batch-id: $BATCH" \
     --data-binary @scripts/swarm-trial/files/eip-155.md 'http://localhost:1633/bzz?name=eip-155.md'
   ```

   Put the returned references in `refs.json`: `{ "eip-155.md": "<64 hex>", "erc-20.md": "<64 hex>" }`.
   Never use an encrypted (128-hex) reference: its second half is a decryption key, and
   the SDK refuses it.
2. **Rehearse with the real references** on a fresh Sepolia fork (no `--mock-bee`):

   ```bash
   node scripts/swarm-trial/trial.mjs --rpc http://127.0.0.1:8565 --refs refs.json --create-swarm-anchor
   ```

   The pre-write check fails unless every public gateway already serves the exact bytes.
3. **Tier (a) live.** It needs no catalog change and writes 6 txs, about 12.2M gas.

   ```bash
   SIGNER_PK=… node scripts/swarm-trial/trial.mjs --live --rpc <sepolia-rpc> \
     --expect-signer 0x11CbE1b619bb9fe79e2F4C22c9A62412b3E79912 --tier a --out live-a.json
   ```

4. **Tier (b) live.** Only after the `/transports/swarm` name is approved. It creates the
   anchor (permanent, global, first come first served) and writes 12 txs, about 27.7M gas.

   ```bash
   SIGNER_PK=… node scripts/swarm-trial/trial.mjs --live --rpc <sepolia-rpc> \
     --expect-signer 0x11CbE1b619bb9fe79e2F4C22c9A62412b3E79912 --tier b --refs refs.json \
     --create-swarm-anchor --out live-b.json
   ```

   Without `--create-swarm-anchor`, the script stops if the anchor is missing.
5. **Verify,** right after the run and again a day and a week later, from a cold machine.
   This writes nothing and needs no key:

   ```bash
   node scripts/swarm-trial/trial.mjs --verify-only --rpc <sepolia-rpc> --refs refs.json
   ```

   Record failures as failures (a gateway down, a stamp expired), not as proof of deletion.

**Safety rails in the script:**
- It writes only to a local anvil or hardhat node unless `--live` is passed.
- `--live` needs `SIGNER_PK` matching `--expect-signer`, and real `--refs`; the mock Bee
  is refused.
- `--live` against a local node is refused.

The curator key puts these files in the Explorer's default lens. Use a separate key
(`--expect-signer <it>`) if that isn't wanted.
