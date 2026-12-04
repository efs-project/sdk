# EFS v1 SDK writes on live Sepolia gas (2026-12-04)

What every transaction the v1 TypeScript SDK sends costs on **live Sepolia**, which
runs Amsterdam ("Glamsterdam") with EIP-8037/8038 state pricing. The question: which
transactions need a gas limit above 2^24 = 16,777,216? Nothing was sent to any public
chain. The SDK wrote only to a local anvil fork, and live Sepolia was used only through
read-only `eth_simulateV1` calls.

- SDK: `main` d7059fa, built `packages/sdk/dist`.
- anvil 1.8.3 (cae51ad), `--hardfork amsterdam`, a fork of Sepolia at block 12,268,108.
- Live replay: Alchemy (reth 2.10.0) for everything. publicnode (Geth 1.17.9 and reth
  2.11.0) for the cross-check. Live head around block 12,268,161.

## How it was measured

1. `survey.mjs` drives the real SDK verbs on the fork as a **fresh random account**
   (nonce 0, impersonated, funded on the fork only). Every case gets its own new root
   folder. For each transaction it records calldata, nonce, block time, the gas limit
   viem estimated (the SDK sets none itself) and `gasUsed`. Fork block times are moved
   6 h ahead, so they are still in the future when the replay runs.
2. `replay.mjs` replays all 99 captured transactions on live Sepolia in **one**
   `eth_simulateV1` request. It uses the same `from` (a state-override balance), the same
   nonces, `validation: true` and explicit fees. There is one block per fork timestamp,
   with `blockOverrides.time` equal to the fork time. EAS UIDs embed block.timestamp and
   the attester, and SSTORE2 addresses depend on `from` and the nonce, so the replay
   reproduces every UID and address, and later layers stay valid. Every transaction that
   used 12M gas or more is then re-run after the same prefix, with its own gas limit at
   exactly 2^24.
3. `sensitivity.mjs` lengthens the MIRROR URI or the contentType of one captured
   7-record batch and prices each variant the same way.
4. `report.mjs` prints the tables below from `results/replay.json`.

```bash
anvil --fork-url <sepolia-rpc> --hardfork amsterdam --port 8575 --auto-impersonate --silent
node scripts/gas-survey/survey.mjs --rpc http://127.0.0.1:8575 --out survey.json
node scripts/gas-survey/replay.mjs --survey survey.json --rpc <sepolia-rpc> --out replay.json
node scripts/gas-survey/sensitivity.mjs --survey survey.json --tx 37 --rpc <sepolia-rpc>
node scripts/gas-survey/report.mjs replay.json
```

`replay.mjs` and `sensitivity.mjs` take `--rpc`, else `SEPOLIA_RPC_URL`, else publicnode,
and record only the host. Pass a reth-backed endpoint for the full replay: publicnode alternates Geth and reth, and
Geth caps one simulate request at 50M gas.

## Calibration and validation

- **Calibration, before any SDK run:** the same `eth_simulateV1` calls were made on the
  fork and on live Sepolia. A fresh cold slot costs **110,020** on both, rewriting a slot
  costs 12,100, and code deposit costs **1,546.4 gas per byte** (1,000 vs 2,000-byte
  deploys). So anvil 1.8.3 prices Amsterdam correctly; the older rules would give 22,100
  and about 200 per byte.
- **Fork vs live:** all 99 transactions return status 0x1 on live Sepolia, and every
  live `gasUsed` **equals the fork's exactly** (worst difference 0%). The replay covers
  chunk and manager deploys, the multi-layer folder chains, and later layers that depend
  on earlier UIDs (MIRROR/PIN/TAG). An earlier run (97 transactions, another account)
  also matched to 0%.
- **Second client:** transactions 0–5 (a whole upload through the PIN layer) were
  replayed on publicnode's Geth 1.17.9 and reth 2.11.0. Both give identical `gasUsed`,
  and both reject transaction 4 at a 2^24 gas limit. Geth caps a whole simulate request
  at 50M gas (an RPC setting), hence the short prefix.
- **Chunk size limit:** a raw SSTORE2 chunk deploy fits 2^24 at 10,710 bytes (16,771,891
  gas) and fails at 10,720 bytes ("gas required exceeds 16777216").

So the fork numbers stand as live Sepolia numbers.

## Results by case (live gasUsed)

| Case                                                 | Txs | Total gasUsed (live) | Largest tx | Txs over 2^24 |
| ---------------------------------------------------- | --: | -------------------: | ---------: | ------------: |
| write 1 B, on-chain, new root folder                 |   7 |           51,604,938 | 16,969,684 |             1 |
| write 1 KiB, on-chain, new root folder               |   7 |           51,308,955 | 16,577,992 |             0 |
| write 4 KiB, on-chain, new root folder               |   7 |           56,059,569 | 16,578,040 |             0 |
| write 16 KiB, on-chain, new root folder              |   7 |           75,063,429 | 25,546,008 |             1 |
| write max chunk (24575 B), on-chain, new root folder |   7 |           87,730,289 | 38,212,856 |             1 |
| write 4 KiB, https mirror, new root folder           |   5 |           43,767,250 | 16,577,860 |             0 |
| write 4 KiB, https mirror, createParents depth 5     |   9 |           74,719,590 | 19,372,266 |             1 |
| write 4 KiB, on-chain, createParents depth 5         |  11 |           87,013,023 | 19,372,254 |             1 |
| write 4 KiB, on-chain, existing folder               |   5 |           48,249,627 | 16,578,040 |             0 |
| write 4 KiB, https mirror, existing folder           |   3 |           35,957,452 | 16,577,908 |             0 |
| overwrite existing file, 4 KiB on-chain              |   5 |           44,911,473 | 16,578,040 |             0 |
| fs.setOverview                                       |   6 |           48,091,292 | 16,577,908 |             0 |
| hardlink: existing DATA at a new path                |   2 |            5,996,482 |  3,025,388 |             0 |
| graph.tags                                           |   3 |            7,379,151 |  3,605,944 |             0 |
| props.set                                            |   4 |           13,431,451 |  4,373,471 |             0 |
| mirrors                                              |   2 |            2,560,868 |  2,342,826 |             0 |
| redirects                                            |   4 |            2,973,460 |  1,864,864 |             0 |
| lists                                                |   4 |            3,937,432 |  1,863,292 |             0 |
| eas revoke                                           |   1 |              268,207 |    268,207 |             0 |

The 1 B case ran first, so its numbers include the account's **first-ever write**: see
"first write" below. Every on-chain case pays a fixed 5.75M for the manager deploy.

## Every transaction type

Gas limit is viem's estimate on the fork; gasUsed is the live figure. "Runs at 2^24" is
the re-run with the limit set to exactly 16,777,216.

| Verb                                     | Step                                                   | Records |             Gas limit |                                                     gasUsed | Over 2^24?         | Runs at 2^24? |
| ---------------------------------------- | ------------------------------------------------------ | ------: | --------------------: | ----------------------------------------------------------: | ------------------ | ------------- |
| fs.write (on-chain)                      | SSTORE2 chunk, 1 B / 1 KiB / 4 KiB                     |       – |                = used |                             210,868 / 1,792,840 / 6,543,394 | no                 | (not re-run)  |
| fs.write (on-chain)                      | SSTORE2 chunk, 16 KiB                                  |       – |            25,546,008 |                                                  25,546,008 | **yes**            | **no**        |
| fs.write (on-chain)                      | SSTORE2 chunk, 24,575 B (`storage:'onchain'`)          |       – |            38,212,856 |                                                  38,212,856 | **yes**            | **no**        |
| fs.write (on-chain), setOverview         | chunk manager (EFSBytesStore)                          |       – |             5,748,733 |                                                   5,748,733 | no                 | (not re-run)  |
| fs.write                                 | new folder ANCHOR under root                           |       1 |             2,815,127 |                                                   2,761,976 | no                 | (not re-run)  |
| fs.write                                 | new nested folder ANCHOR (createParents levels 2–5)    |  1 each |                 3.96M |                                         3,871,025–3,878,462 | no                 | (not re-run)  |
| fs.write                                 | DATA + file ANCHOR (new folder / existing folder)      |       2 |         5.03M / 3.87M |                                       4,936,657 / 3,813,877 | no                 | (not re-run)  |
| fs.write (overwrite)                     | DATA (file ANCHOR reused)                              |       1 |               884,316 |                                                     873,898 | no                 | (not re-run)  |
| fs.write, setOverview                    | MIRROR + 3 key ANCHORs + 3 PROPERTYs                   |       7 | 16,607,680–16,607,872 |                                       16,577,860–16,578,052 | no (199k to spare) | yes           |
| fs.write                                 | same 7-record batch, **account's first write**         |       7 |            17,005,771 |                                                  16,969,684 | **yes**            | **no**        |
| fs.write                                 | placement PIN + 3 property PINs                        |       4 |                 16.0M | 15,565,655 (first write: 15,761,507; overwrite: 15,167,468) | no                 | yes           |
| fs.write                                 | visibility TAG, 1 new folder                           |       1 |             4,069,010 |                          3,925,102 (first write: 4,316,770) | no                 | (not re-run)  |
| fs.write                                 | visibility TAGs, 5 new folders (createParents depth 5) |       5 |            19,893,195 |                                                  19,372,266 | **yes**            | **no**        |
| fs.setOverview                           | `system` TAG on README anchor                          |       1 |             4,859,369 |                                                   4,690,956 | no                 | (not re-run)  |
| fs.setOverview                           | placement + property PINs                              |       4 |            15,906,950 |                                                  15,467,747 | no                 | yes           |
| hardlink (eas.attest + graph.pins.place) | file ANCHOR / placement PIN                            |   1 / 1 |         3.03M / 3.13M |                                       2,971,094 / 3,025,388 | no                 | (not re-run)  |
| graph.tags.add                           | TAG on a DATA / on a folder                            |       1 |         3.74M / 3.62M |                                       3,605,944 / 3,509,406 | no                 | (not re-run)  |
| graph.tags.remove                        | revoke                                                 |       1 |               333,088 |                                                     263,801 | no                 | (not re-run)  |
| props.set (new key)                      | key ANCHOR + PROPERTY, then PIN                        |    2, 1 |          4.38M, 4.24M |                                        4,373,471, 4,070,382 | no                 | (not re-run)  |
| props.set (replace)                      | PROPERTY, then PIN                                     |    1, 1 |          1.33M, 3.86M |                                        1,317,735, 3,669,863 | no                 | (not re-run)  |
| mirrors.add / remove                     | MIRROR / revoke                                        |   1 / 1 |          2.40M / 223k |                                         2,342,826 / 218,042 | no                 | (not re-run)  |
| redirects.set                            | REDIRECT + `indexer.index`                             |   1 + 0 |          870k + 1.89M |                                         870,244 + 1,864,864 | no                 | (not re-run)  |
| redirects.remove                         | revoke + `indexer.indexRevocation`                     |   1 + 0 |            79k + 162k |                                            78,633 + 159,719 | no                 | (not re-run)  |
| lists.create                             | LIST (any, revocable)                                  |       1 |               630,825 |                                                     630,825 | no                 | (not re-run)  |
| lists.add                                | LIST_ENTRY (first / second)                            |       1 |         1.89M / 1.31M |                                       1,863,292 / 1,294,878 | no                 | (not re-run)  |
| lists.remove                             | revoke                                                 |       1 |               188,807 |                                                     148,437 | no                 | (not re-run)  |
| graph.pins.unplace (eas.revoke)          | revoke PIN                                             |       1 |               347,019 |                                                     268,207 | no                 | (not re-run)  |

## Which verbs go over 2^24, and by how much

Only the `fs.write` pipeline, and so also `fs.setOverview`, which runs it. No standalone
verb comes close: the largest is 4.37M.

1. **On-chain content over about 10.7 KB:** the SSTORE2 chunk deploy. 16 KiB uses
   25,546,008 gas (+8.77M, 1.52× the cap). The largest chunk (24,575 B) uses 38,212,856
   (+21.4M, 2.28×). The default auto-cap (`DEFAULT_ONCHAIN_AUTO_LIMIT`, 16 KiB) allows
   chunks that do not fit; the largest that fits is about 10,713 B (measured: 10,710 fits,
   10,720 does not).
2. **An account's first write:** the 7-record batch uses 16,969,684 (+192,468, 1.15%)
   because of the attester's first-time storage. Every new user's first upload hits this.
3. **The 7-record batch in general is 199k under the cap.** Each extra 32-byte word of
   attestation data costs about 111.5k (measured: URI +32 B adds 111,536). Measured on the
   https case (a 40-byte URI, a 24-byte contentType): +32 B fits with 88k to spare,
   +64 B is 23,714 over, +128 B is 246,796 over and +512 B is 1,585,235 over. A 32-byte
   longer contentType behaves the same. Rule of thumb: the MIRROR URI ≤ 64 B fits; 65–96 B
   fits only if the contentType is ≤ 32 B; **> 96 B never fits**. An
   `https://<gateway>/bzz/<64-hex>/` Swarm-gateway URL (about 100+ B) or a long https
   URL breaks it. A CIDv1 `ipfs://bafy…` URI (about 66 B) is borderline.
4. **createParents with 5 or more new folders** (more exactly, 5 or more visibility TAGs
   in one write, counting untagged existing ancestors): 5 TAGs use 19,372,266 (+2.60M,
   1.155×).

The 4-PIN batch fits with 1.2M to spare (7%). Its gas does not grow with the file.

## Cost drivers (live, per record)

- Code deposit: **1,546 gas per byte** (chunk ≈ 210k + 1,546 × bytes), plus a fixed
  **5.75M** chunk manager per on-chain file. Below about 3.7 KiB the manager costs more
  than the content.
- TAG ≈ **3.86M** each (marginal; one alone 3.5–3.9M). PIN ≈ **3.0–4.1M** each. Folder
  ANCHOR 2.76M (at root) to 3.87M (nested). File or key ANCHOR ≈ 3.0M. MIRROR 2.34M.
  PROPERTY 1.32M. DATA 0.87M. Each 32 B of attestation data ≈ +111.5k.
- First write by a new account: +0.70M on its first ANCHOR, +0.39M on the 7-record
  batch, +0.39M on its first TAG, +0.20M on the PIN batch.
- A whole upload: 4 KiB on-chain into one new folder = 7 tx, 56.1M. https mirror into an
  existing folder = 3 tx, 36.0M. 4 KiB on-chain, 5 new folders = 11 tx, 87.0M.

## How to split (worked out from the marginal costs, not measured)

- **7-record batch:** the 3 PROPERTYs have `refUID = 0` and no dependencies, so they can
  move into the DATA layer. That makes L1 = DATA + file ANCHOR + 3 PROPERTY ≈ 9M and
  L2 = MIRROR + 3 key ANCHORs ≈ 12.6–13M, with **no extra transaction**. Otherwise the
  limit is 7 records with ≤ 199k of variable data to spare.
- **TAGs:** at most **4 per tx** (4 ≈ 15.5M; 5 = 19.37M measured). The planner can split
  the TAG layer into ⌈n/4⌉ txs, or put each new folder's TAG into the tx that mints the
  next folder (that chain is already one tx per folder), again with no extra tx.
- **PINs:** at most 4 per tx (5 ≈ 19.4M). The file write uses exactly 4. A 5th reserved
  property would break it.
- **Chunks:** at most about **10,700 B** per chunk. Lowering the auto-cap to about 10 KiB
  keeps on-chain writes inside 2^24 today. Anything larger needs multi-chunk, which the
  SDK refuses today (`MultiChunkUnsupported`) but the manager already takes `address[]`.

## What this could NOT measure

- **Wallets.** Whether MetaMask or other wallets offer, keep or clamp a gas limit above
  2^24. On Amsterdam, a limit above 2^24 is valid: the extra goes to the EIP-8037 state
  reservoir. So every "over 2^24" row works with a wallet that sends viem's estimate, and
  fails with one that clamps.
- **Real inclusion.** Nothing was broadcast, so mempool acceptance and block inclusion of
  these txs on Sepolia were not observed.
- **Live estimates.** The gas-limit column is viem's estimate on the fork. Live
  `eth_estimateGas` could not be run for dependent txs. Live `gasUsed` matched the fork
  exactly; on a plain deploy, publicnode's estimator came out 0.9% above anvil's.
- **Other accounts and data.** Only one fresh account was measured; an account with
  history (such as the curator) was not. URIs were lengthened only by padding (no real
  `ipfs://`, `ar://` or `bzz://` write). Only `any` revocable lists were measured, not
  append-only, `addr` or `schema` lists. Hardlink is not one SDK verb, so it was measured
  as raw `eas.attest` + `graph.pins.place`. `fs.preview` and `efs.batch()` are not
  implemented. Multi-chunk content is refused by the SDK.
- **Time.** These are prices at Sepolia block ~12,268,160; storage prices are fixed, but
  the contracts' state is not.

## All transactions

|   # | Case                                                 | Verb / step        | Tx                                             | Records | Calldata B | Gas limit (viem, fork) | gasUsed (live) | > 2^24? | Runs at 2^24?       |
| --: | ---------------------------------------------------- | ------------------ | ---------------------------------------------- | ------: | ---------: | ---------------------: | -------------: | ------- | ------------------- |
|   0 | write 1 B, on-chain, new root folder                 | fs.write           | chunk deploy                                   |       – |         14 |                210,868 |        210,868 | no      | (not re-run: < 12M) |
|   1 | write 1 B, on-chain, new root folder                 | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|   2 | write 1 B, on-chain, new root folder                 | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,540,535 |      3,464,891 | no      | (not re-run: < 12M) |
|   3 | write 1 B, on-chain, new root folder                 | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,224,101 |      5,132,485 | no      | (not re-run: < 12M) |
|   4 | write 1 B, on-chain, new root folder                 | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             17,005,771 |     16,969,684 | **yes** | no                  |
|   5 | write 1 B, on-chain, new root folder                 | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,210,110 |     15,761,507 | no      | yes                 |
|   6 | write 1 B, on-chain, new root folder                 | fs.write           | multiAttest [1 tag]                            |       1 |        516 |              4,479,677 |      4,316,770 | no      | (not re-run: < 12M) |
|   7 | write 1 KiB, on-chain, new root folder               | fs.write           | chunk deploy                                   |       – |      1,037 |              1,792,840 |      1,792,840 | no      | (not re-run: < 12M) |
|   8 | write 1 KiB, on-chain, new root folder               | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|   9 | write 1 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,815,127 |      2,761,976 | no      | (not re-run: < 12M) |
|  10 | write 1 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,028,273 |      4,936,657 | no      | (not re-run: < 12M) |
|  11 | write 1 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,812 |     16,577,992 | no      | yes                 |
|  12 | write 1 KiB, on-chain, new root folder               | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,991 |     15,565,655 | no      | yes                 |
|  13 | write 1 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 tag]                            |       1 |        516 |              4,069,010 |      3,925,102 | no      | (not re-run: < 12M) |
|  14 | write 4 KiB, on-chain, new root folder               | fs.write           | chunk deploy                                   |       – |      4,109 |              6,543,394 |      6,543,394 | no      | (not re-run: < 12M) |
|  15 | write 4 KiB, on-chain, new root folder               | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|  16 | write 4 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,815,127 |      2,761,976 | no      | (not re-run: < 12M) |
|  17 | write 4 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,028,273 |      4,936,657 | no      | (not re-run: < 12M) |
|  18 | write 4 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,860 |     16,578,040 | no      | yes                 |
|  19 | write 4 KiB, on-chain, new root folder               | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,008,003 |     15,565,667 | no      | yes                 |
|  20 | write 4 KiB, on-chain, new root folder               | fs.write           | multiAttest [1 tag]                            |       1 |        516 |              4,069,010 |      3,925,102 | no      | (not re-run: < 12M) |
|  21 | write 16 KiB, on-chain, new root folder              | fs.write           | chunk deploy                                   |       – |     16,397 |             25,546,008 |     25,546,008 | **yes** | no                  |
|  22 | write 16 KiB, on-chain, new root folder              | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|  23 | write 16 KiB, on-chain, new root folder              | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,816,425 |      2,763,234 | no      | (not re-run: < 12M) |
|  24 | write 16 KiB, on-chain, new root folder              | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,028,273 |      4,936,657 | no      | (not re-run: < 12M) |
|  25 | write 16 KiB, on-chain, new root folder              | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,872 |     16,578,052 | no      | yes                 |
|  26 | write 16 KiB, on-chain, new root folder              | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,979 |     15,565,643 | no      | yes                 |
|  27 | write 16 KiB, on-chain, new root folder              | fs.write           | multiAttest [1 tag]                            |       1 |        516 |              4,069,010 |      3,925,102 | no      | (not re-run: < 12M) |
|  28 | write max chunk (24575 B), on-chain, new root folder | fs.write           | chunk deploy                                   |       – |     24,588 |             38,212,856 |     38,212,856 | **yes** | no                  |
|  29 | write max chunk (24575 B), on-chain, new root folder | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|  30 | write max chunk (24575 B), on-chain, new root folder | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,816,425 |      2,763,234 | no      | (not re-run: < 12M) |
|  31 | write max chunk (24575 B), on-chain, new root folder | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,028,273 |      4,936,657 | no      | (not re-run: < 12M) |
|  32 | write max chunk (24575 B), on-chain, new root folder | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,872 |     16,578,052 | no      | yes                 |
|  33 | write max chunk (24575 B), on-chain, new root folder | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,991 |     15,565,655 | no      | yes                 |
|  34 | write max chunk (24575 B), on-chain, new root folder | fs.write           | multiAttest [1 tag]                            |       1 |        516 |              4,069,010 |      3,925,102 | no      | (not re-run: < 12M) |
|  35 | write 4 KiB, https mirror, new root folder           | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,815,127 |      2,761,976 | no      | (not re-run: < 12M) |
|  36 | write 4 KiB, https mirror, new root folder           | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,028,273 |      4,936,657 | no      | (not re-run: < 12M) |
|  37 | write 4 KiB, https mirror, new root folder           | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,680 |     16,577,860 | no      | yes                 |
|  38 | write 4 KiB, https mirror, new root folder           | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,991 |     15,565,655 | no      | yes                 |
|  39 | write 4 KiB, https mirror, new root folder           | fs.write           | multiAttest [1 tag]                            |       1 |        516 |              4,069,010 |      3,925,102 | no      | (not re-run: < 12M) |
|  40 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,811,234 |      2,758,202 | no      | (not re-run: < 12M) |
|  41 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,959,669 |      3,871,025 | no      | (not re-run: < 12M) |
|  42 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,962,227 |      3,873,504 | no      | (not re-run: < 12M) |
|  43 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,964,785 |      3,875,983 | no      | (not re-run: < 12M) |
|  44 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,967,344 |      3,878,462 | no      | (not re-run: < 12M) |
|  45 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,038,506 |      4,946,573 | no      | (not re-run: < 12M) |
|  46 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,740 |     16,577,920 | no      | yes                 |
|  47 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,991 |     15,565,655 | no      | yes                 |
|  48 | write 4 KiB, https mirror, createParents depth 5     | fs.write           | multiAttest [5 tag]                            |       5 |      1,796 |             19,893,195 |     19,372,266 | **yes** | no                  |
|  49 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | chunk deploy                                   |       – |      4,109 |              6,543,346 |      6,543,346 | no      | (not re-run: < 12M) |
|  50 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|  51 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              2,812,532 |      2,759,460 | no      | (not re-run: < 12M) |
|  52 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,959,669 |      3,871,025 | no      | (not re-run: < 12M) |
|  53 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,962,227 |      3,873,504 | no      | (not re-run: < 12M) |
|  54 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,964,785 |      3,875,983 | no      | (not re-run: < 12M) |
|  55 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 anchor]                         |       1 |        580 |              3,967,344 |      3,878,462 | no      | (not re-run: < 12M) |
|  56 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              5,038,494 |      4,946,561 | no      | (not re-run: < 12M) |
|  57 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,860 |     16,578,040 | no      | yes                 |
|  58 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,991 |     15,565,655 | no      | yes                 |
|  59 | write 4 KiB, on-chain, createParents depth 5         | fs.write           | multiAttest [5 tag]                            |       5 |      1,796 |             19,893,183 |     19,372,254 | **yes** | no                  |
|  60 | write 4 KiB, on-chain, existing folder               | fs.write           | chunk deploy                                   |       – |      4,109 |              6,543,334 |      6,543,334 | no      | (not re-run: < 12M) |
|  61 | write 4 KiB, on-chain, existing folder               | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,721 |      5,748,721 | no      | (not re-run: < 12M) |
|  62 | write 4 KiB, on-chain, existing folder               | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              3,869,567 |      3,813,877 | no      | (not re-run: < 12M) |
|  63 | write 4 KiB, on-chain, existing folder               | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,860 |     16,578,040 | no      | yes                 |
|  64 | write 4 KiB, on-chain, existing folder               | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,007,991 |     15,565,655 | no      | yes                 |
|  65 | write 4 KiB, https mirror, existing folder           | fs.write           | multiAttest [1 data + 1 anchor]                |       2 |        964 |              3,869,567 |      3,813,877 | no      | (not re-run: < 12M) |
|  66 | write 4 KiB, https mirror, existing folder           | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,728 |     16,577,908 | no      | yes                 |
|  67 | write 4 KiB, https mirror, existing folder           | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             16,008,003 |     15,565,667 | no      | yes                 |
|  68 | overwrite existing file, 4 KiB on-chain              | fs.write           | chunk deploy                                   |       – |      4,109 |              6,543,334 |      6,543,334 | no      | (not re-run: < 12M) |
|  69 | overwrite existing file, 4 KiB on-chain              | fs.write           | manager deploy                                 |       – |      4,918 |              5,748,733 |      5,748,733 | no      | (not re-run: < 12M) |
|  70 | overwrite existing file, 4 KiB on-chain              | fs.write           | multiAttest [1 data]                           |       1 |        452 |                884,316 |        873,898 | no      | (not re-run: < 12M) |
|  71 | overwrite existing file, 4 KiB on-chain              | fs.write           | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,860 |     16,578,040 | no      | yes                 |
|  72 | overwrite existing file, 4 KiB on-chain              | fs.write           | multiAttest [4 pin]                            |       4 |      1,348 |             15,631,360 |     15,167,468 | no      | yes                 |
|  73 | fs.setOverview                                       | fs.setOverview     | chunk deploy                                   |       – |      1,036 |              1,791,318 |      1,791,318 | no      | (not re-run: < 12M) |
|  74 | fs.setOverview                                       | fs.setOverview     | manager deploy                                 |       – |      4,918 |              5,744,454 |      5,744,454 | no      | (not re-run: < 12M) |
|  75 | fs.setOverview                                       | fs.setOverview     | multiAttest [1 data + 1 anchor]                |       2 |        964 |              3,874,758 |      3,818,909 | no      | (not re-run: < 12M) |
|  76 | fs.setOverview                                       | fs.setOverview     | multiAttest [1 mirror + 3 anchor + 3 property] |       7 |      3,140 |             16,607,728 |     16,577,908 | no      | yes                 |
|  77 | fs.setOverview                                       | fs.setOverview     | multiAttest [1 tag]                            |       1 |        516 |              4,859,369 |      4,690,956 | no      | (not re-run: < 12M) |
|  78 | fs.setOverview                                       | fs.setOverview     | multiAttest [4 pin]                            |       4 |      1,348 |             15,906,950 |     15,467,747 | no      | yes                 |
|  79 | hardlink: existing DATA at a new path                | eas.attest         | attest [1 anchor]                              |       1 |        452 |              3,028,820 |      2,971,094 | no      | (not re-run: < 12M) |
|  80 | hardlink: existing DATA at a new path                | graph.pins.place   | multiAttest [1 pin]                            |       1 |        484 |              3,126,497 |      3,025,388 | no      | (not re-run: < 12M) |
|  81 | graph.tags                                           | graph.tags.add     | multiAttest [1 tag]                            |       1 |        516 |              3,739,639 |      3,605,944 | no      | (not re-run: < 12M) |
|  82 | graph.tags                                           | graph.tags.add     | multiAttest [1 tag]                            |       1 |        516 |              3,622,337 |      3,509,406 | no      | (not re-run: < 12M) |
|  83 | graph.tags                                           | graph.tags.remove  | revoke [1 tag]                                 |       1 |        100 |                333,088 |        263,801 | no      | (not re-run: < 12M) |
|  84 | props.set                                            | props.set          | multiAttest [1 anchor + 1 property]            |       2 |      1,092 |              4,383,392 |      4,373,471 | no      | (not re-run: < 12M) |
|  85 | props.set                                            | props.set          | multiAttest [1 pin]                            |       1 |        484 |              4,235,894 |      4,070,382 | no      | (not re-run: < 12M) |
|  86 | props.set                                            | props.set          | multiAttest [1 property]                       |       1 |        548 |              1,328,288 |      1,317,735 | no      | (not re-run: < 12M) |
|  87 | props.set                                            | props.set          | multiAttest [1 pin]                            |       1 |        484 |              3,856,854 |      3,669,863 | no      | (not re-run: < 12M) |
|  88 | mirrors                                              | mirrors.add        | multiAttest [1 mirror]                         |       1 |        612 |              2,404,076 |      2,342,826 | no      | (not re-run: < 12M) |
|  89 | mirrors                                              | mirrors.remove     | revoke [1 mirror]                              |       1 |        100 |                222,723 |        218,042 | no      | (not re-run: < 12M) |
|  90 | redirects                                            | redirects.set      | multiAttest [1 redirect]                       |       1 |        516 |                870,244 |        870,244 | no      | (not re-run: < 12M) |
|  91 | redirects                                            | redirects.set      | indexer.index                                  |       – |         36 |              1,894,099 |      1,864,864 | no      | (not re-run: < 12M) |
|  92 | redirects                                            | redirects.remove   | revoke [1 redirect]                            |       1 |        100 |                 78,633 |         78,633 | no      | (not re-run: < 12M) |
|  93 | redirects                                            | redirects.remove   | indexer.indexRevocation                        |       – |         36 |                161,891 |        159,719 | no      | (not re-run: < 12M) |
|  94 | lists                                                | lists.create       | multiAttest [1 list]                           |       1 |        612 |                630,825 |        630,825 | no      | (not re-run: < 12M) |
|  95 | lists                                                | lists.add          | multiAttest [1 listEntry]                      |       1 |        516 |              1,894,819 |      1,863,292 | no      | (not re-run: < 12M) |
|  96 | lists                                                | lists.add          | multiAttest [1 listEntry]                      |       1 |        516 |              1,308,217 |      1,294,878 | no      | (not re-run: < 12M) |
|  97 | lists                                                | lists.remove       | revoke [1 listEntry]                           |       1 |        100 |                188,807 |        148,437 | no      | (not re-run: < 12M) |
|  98 | eas revoke                                           | graph.pins.unplace | revoke [1 pin]                                 |       1 |        100 |                347,019 |        268,207 | no      | (not re-run: < 12M) |
