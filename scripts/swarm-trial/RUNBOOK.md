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

The v1 Explorer (`packages/nextjs` in efs-project/contracts; Swarm support is contracts
PR #64, by the EFS v1 Dev) checks every external mirror against the winning author's
`contentHash` before showing it. This section folds in the Explorer runbook from that PR;
the Explorer's own runbook is the contracts repo's
[`docs/SWARM-RUNBOOK.md`](https://github.com/efs-project/contracts/blob/main/docs/SWARM-RUNBOOK.md)
(merged with #64 as 816f836). This file is the single end-to-end runbook. The behaviour is
specified in contracts `specs/overview.md` ("Fingerprint checks", "Swarm in the v1
Explorer").

**Deliberate asymmetry; don't make it consistent.** `https`, `ipfs` and `ar` mirrors
*fail open*: anything but a mismatch is shown, badged "Not checked" when there is no
usable claim. Live Sepolia already holds 67 curated files whose `contentHash` is a legacy
bare-`0x` claim, which is not evidence of tampering. Swarm *fails closed*: only a
verified copy is shown, because there is no legacy Swarm content to break. Both go
through one shared check (`checkMirrorBytes`) and one policy (`mirrorAction`) in the
Explorer.

**Build.** `NEXT_PUBLIC_SWARM_GATEWAY` must be a Bee **API** origin: it must allow a CORS
GET from the Explorer's origin and serve `GET /bzz/<root>/`. (`https://gateway.ethswarm.org`
is a landing page, not an API.)

```bash
cd packages/nextjs
NEXT_PUBLIC_SWARM_GATEWAY=https://api.gateway.ethswarm.org yarn build
```

- For the mock Bee (plain http on localhost), also set
  `NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP=1`. It admits only
  `localhost`/`127.0.0.1`/`[::1]`; never set it for a public build. The mock Bee sends
  the CORS headers.
- Without the variable, Swarm files show "isn't set up to open Swarm files". Tier (a)
  HTTPS-gateway files still preview and verify.
- The Explorer reads `bzz://` **roots** only, not `bzz://<ref>/<path>` (shown as "can't
  open"). The SDK reads member paths too; this trial uses roots only.

**Against the trial data** (the v1 Dev's exact steps, read-only):

1. In contracts `packages/nextjs`, create `.env.local`:

   ```
   NEXT_PUBLIC_TARGET_CHAIN=sepolia
   NEXT_PUBLIC_SEPOLIA_RPC_URL=http://127.0.0.1:8565
   NEXT_PUBLIC_SWARM_GATEWAY=<gateway>
   NEXT_PUBLIC_SWARM_GATEWAY_ALLOW_LOCAL_HTTP=1   # only for the localhost mock
   ```

2. Run `yarn dev -p 3000`. `NEXT_PUBLIC_` values are compiled in, so switching
   gateways means editing `.env.local` and doing a hard reload.
3. Open `http://localhost:3000/#sep/swarm-trial/<https|bzz>/<file>`. The default lenses
   include the curator, so no `?lenses=` is needed.
4. Gateway per file:
   - `https://api.gateway.ethswarm.org` for the kite files;
   - the honest mock Bee for the EIP files, then the liar for the refusal;
   - `/https/kite.txt` doesn't depend on the Swarm gateway setting.

| Case | Expected |
| --- | --- |
| tier (a), right hash | badges **HTTPS** + **Fingerprint matches**, preview |
| tier (a), wrong hash | **Not shown**: "doesn't match the fingerprint…" |
| tier (a), legacy `0x` hash | **HTTPS** + **Not checked**, preview |
| tier (b), right hash | fetched and checked automatically, **Swarm** + **Fingerprint matches**, preview |
| tier (b), wrong bytes (the liar gateway) | "Not shown. The copy from <host> doesn't match…", **Try again** |
| tier (b), no hash | notice + **Download without checking** (saves `application/octet-stream`) |
| tier (b), unreadable hash | notice, nothing fetched |
| both mirrors (`/bzz/kite.txt`) | the author's newest of `https`/`bzz` serves (same router tier), so Swarm |

All trial files carry a canonical hash, so only the "right hash" rows and the liar row
apply to them.

**Explorer writes.**
1. Go to **+ Add → File → Paste Link** and paste `bzz://<root>/`.
2. Expect "Detected: Swarm". Without `/transports/swarm`, it says "This network isn't set
   up for Swarm links yet".
3. **Fetch Info** fills the size and fingerprint from the gateway copy. Set the content
   type and press **Create**.

A 128-hex key-shaped link is refused as you type. The Explorer writes nothing unless a
person presses Create.

**Recorded result (2026-12-01):** EFS v1 Dev, Explorer at contracts PR #64 head b549c00,
local `yarn dev` against the Sepolia fork with the trial data, read-only. All cases pass.

| File | Gateway | Result |
| --- | --- | --- |
| `/swarm-trial/https/kite.txt` | (HTTPS mirror) | **HTTPS** + **Fingerprint matches**, preview |
| `/swarm-trial/bzz/kite.txt` | api.gateway.ethswarm.org | **Swarm** + **Fingerprint matches** (the newer bzz mirror wins), preview |
| `/swarm-trial/bzz/eip-155.md` | honest mock Bee | **Swarm** + **Fingerprint matches**, markdown preview |
| `/swarm-trial/bzz/erc-20.md` | honest mock Bee | **Swarm** + **Fingerprint matches**, preview |
| `/swarm-trial/bzz/eip-155.md` | liar mock Bee | refused: "Not shown. The copy from 127.0.0.1:… doesn't match the publisher's fingerprint…", no preview, **Try again** |
| `/swarm-trial/bzz/erc-20.md` | liar mock Bee | refused, no content shown |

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

   `<sepolia-rpc>` usually carries an API key (in the path, query or `user:pass@`). The
   script prints and saves only its host, so the `--out` summary is safe to share; your
   shell history still holds the full URL.

4. **Tier (b) live.** Only after the `/transports/swarm` name is approved. It creates the
   anchor (permanent, global, first come first served) and writes 12 txs, about 27.7M gas.

   ```bash
   SIGNER_PK=… node scripts/swarm-trial/trial.mjs --live --rpc <sepolia-rpc> \
     --expect-signer 0x11CbE1b619bb9fe79e2F4C22c9A62412b3E79912 --tier b --refs refs.json \
     --create-swarm-anchor --out live-b.json
   ```

   Without `--create-swarm-anchor`, the script stops if the anchor is missing.
5. **Verify,** right after the run and again a day and a week later, from a cold machine.
   Repeat the Explorer read-back above against `/#sep/swarm-trial/...` with the public
   gateway.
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
