# Follow-ups

Known issues and deferred work, found while doing other work. Each item says where it came from and roughly what the fix is. Order of work follows the SDK priority: correct first, then easy to use, then fast. When an item is fixed, delete it here and point to the PR in the changeset or ADR.

## Correctness

- **A same-chain `web3://` mirror with a path or query reads differently in the SDK and the router (waits on contracts #74).** Contracts PR #74 (draft, router fixes) makes the router treat `web3://<addr>[:chainId]/path` or `?query` — `/` or `?` followed by at least one byte — as a `message/external-body` redirect rather than `extcodecopy` the target, which would return the site's bytecode. It also skips a same-chain target with no code (path or not), and within the web3:// tier prefers a live same-chain store over a newer redirect. `parseWeb3Uri` (`mirror/web3.ts`) reads the first 40 hex characters and ignores any suffix, so for such a mirror the SDK calls `chunkCount()` on the target. A target that reverts fails the read over to the next mirror. A target that returns empty data (a fallback function, or raw SSTORE2 code) goes to `readRawSstore2`, which returns the target's own bytecode, the very read #74 stops in the router; only the contentHash check then keeps those bytes off the screen. Either way the SDK and the router choose differently. Fix, in the same release as #74 and only after James approves it: apply the same three rules in the SDK's web3:// read and mirror ordering. Neither side ships without the other. Raised by the v1 contracts dev, 2026-12-04.
- **A long mirror URI under the Sepolia gas policy is found too late.** Under the held gas-split fallback (branch `feat/sepolia-gas-split`, ADR-0024 on that branch; a draft PR marked HOLD), a MIRROR whose URI makes it cost more than the 15M ceiling on its own (a URI of several KB) is only refused at the MIRROR layer, after the DATA layer has mined. The result is a partial write. Fix: check the URI length up front when a policy is set, as the Explorer's paste-a-link flow does (contracts PR #72 adds `MIRROR_MAX_URI_BYTES`).
- **`fs.list` ignores `followRedirects`, and paging can repeat entries under concurrent writes (HELD: an API choice, decide with v2 `listFolder` in mind).** `ListOptions` accepts `followRedirects` (it comes from `ReadOptions`), but `reads/list.ts` never reads it: listings report literal placements by design. Pages index from the newest end (`reverseOrder`), so a child added between pages shifts the window and the next page repeats an entry. The cursor is a bare `uint256`, so a cursor from one folder is accepted for another. For comparison, v2 `listFolder` (sdk-v2 `files/folders.ts`) has no redirect option, binds its cursor to (folder, Lens, kinds) and refuses it otherwise (MISUSE), and marks a resumed page `coverage: PARTIAL / RESUMED`, never proof of the whole listing.
  - *followRedirects, option A (recommended): drop it from `ListOptions`.* Make `ListOptions` take only the list knobs, so passing it is a type error. Callers follow a symlink per entry with `fs.read` / `fs.locate`. This matches v2. Pre-1.0, so a patch with a changeset note.
  - *followRedirects, option B: keep the type, refuse at runtime.* `InvalidArgument` when it is set on `fs.list`. Nothing breaks at compile time, but the option stays visible and misleading.
  - *followRedirects, option C: implement it.* Resolve each entry through its redirect. This costs one or more reads per row, and a symlink to a folder has no clear listing meaning. Not recommended.
  - *Paging, option A (recommended): count from the oldest end and bind the cursor.* The child set is append-only, so an offset from the oldest end never shifts. New children land after the cursor and show on a later page or a fresh listing, at the cost of oldest-first page order, or reverse within a page only. Encode (folder, lens, filter) in the cursor and refuse a mismatch, like v2.
  - *Paging, option B: keep newest-first and document it.* Pages may repeat an entry under concurrent writes; callers dedupe by `anchorUID`. Cheapest, and honest, but it pushes the work onto every caller.
  - *Paging, option C: resume after the last anchor UID seen.* Needs a position-by-UID lookup the v1 indexer does not offer, so it costs a scan. Not recommended.
- **`efs.raw.*` contract instances leave `.simulate.*`, `.estimateGas.*` and `.getEvents.*` unguarded.** `chainGuardedPublicClient` wraps `readContract`, `getCode` and `getEnsAddress`, and `chainGuardedWallet` wraps `writeContract`. viem's `getContract` instances also expose simulate, estimateGas and getEvents, which call other client actions (`simulateContract`, `estimateContractGas`, `getContractEvents`) with no chain check. After a network switch they run at the deployment's addresses on the wrong chain. No EFS verb uses them; only a caller of `efs.raw.*` does. Fix: guard those actions too (`simulateContract`, `estimateContractGas`, `getContractEvents`, and `call`/`estimateGas` if exposed), with a drift test each. Found by the chain-guard PR review, 2026-12-04; predates it.

## Fast

- **`eth_chainId` makes up about half of all RPC calls (HELD: the PM ruled 2026-12-04 to leave the guard as it is; correct, then easy, then fast).**
  - **Evidence.** Two Humanode-like local runs (51 transactions) made 898 `eth_chainId` calls out of about 1,900. The v1→v2 migration inventory on Sepolia made 2,582 alongside 1,182 `eth_call`. All three figures were measured before the chain-guard fix (2026-12-04), while viem merged some checks; see the next point for what changed.
  - **Where the calls come from.** One per read op, from `liveDeployment()` in `index.ts`. Two per `readContract`, `getCode` and `getEnsAddress`: `chainGuardedPublicClient` checks before the call and again after it resolves. Writes add `assertWriteChain` probes.
  - **Under multicall,** many `readContract`s share one `eth_call`, and each makes its own two checks. Since the chain-guard fix (2026-12-04), `chain/guard.ts` gathers the checks asked for in one tick into one `eth_chainId` sent after all of them, and never joins a request already sent. viem's `getChainId()` did join one, so a check could carry a pre-switch answer. Reads that resolve together therefore share one post-check: 16 reads in one aggregate send 2 `eth_chainId`, one before and one after. The "about 2.2 per `eth_call`" ratio above came from viem's merging and is not re-measured.
  - **Measured** with a counting fake `publicClient` through `createEfsClient`, confirmed over a real viem client:

    | Read | `readContract` | `eth_chainId` |
    |---|---|---|
    | `fs.info`, absent, 2 segments | 2 | 5 |
    | `fs.exists`, absent | 3 | 7 |
    | `mirrors.list`, 1 attester | 1 | 3 |
    | `props.get` | 1 | 3 |

  - **Do not cache the chain id per client.** A cached value never sees a wallet switch networks, so the guard would fail open and accept wrong-chain data as deployment-chain data. Invalidating on `chainChanged` does not fix it either: the event arrives after the switch, and reads in that gap go unchecked. Today's post-check, a fresh request sent after the read resolves, narrows the gap to one in-flight request.
  - **Design, if it is ever wanted (A+B).** It stays fail-closed, cuts 2 per read to about 1 per RPC read (`eth_call` or `eth_getCode`) plus 1 per read op, and would have taken the pre-fix inventory from about 2,582 to roughly 1,200 plus the per-op calls. The same-tick gathering already gives part of (B).
    - *(A) Reads keep only the post-check, and run it on failure too.* For a read only the result matters. A check sent after the response catches a switch before or during the call. It must be a new request, never one merged with an `eth_chainId` already in flight. On a mismatch, throw `WrongChain` and discard the result. On a failed read, check the chain before rethrowing, so a call that reverted or failed to decode on the wrong chain surfaces as `WrongChain`, not as the revert. The only cost: a read request can reach the wrong chain, with no side effects. Writes keep `assertWriteChain`, and reads made while planning a write keep both checks.
    - *(B) Share one post-check across reads that complete together.* A single `eth_chainId` sent after every read in a multicall batch has completed proves the chain for all of them. A read that completes after that check was sent needs its own.
    - *Tests it needs* (its own PR, expert review, mutation tests on drift):
      1. a switch before the call;
      2. a switch during the call;
      3. a switch that makes the read revert or fail to decode (must be `WrongChain`);
      4. ENS through `identity()`;
      5. `getCode` (the web3:// chunk read);
      6. a batch where one read completes after the shared check was sent (it gets its own check);
      7. a post-check that would otherwise join an `eth_chainId` already in flight;
      8. on the failure path, the chain check itself failing (pin which error surfaces);
      9. writes and planning reads unchanged.
  - **Today's mitigation.** A caller who builds their own viem client with `http(url, { batch: true })` gets these checks sent in the same HTTP requests as other concurrent calls. That means fewer round trips, not fewer RPC calls: each JSON-RPC call in a batch is still billed as its own call (provider-dependent). A check never shares an HTTP request with the read it guards (the pre-check is awaited before the read; the post-check goes after the response), only with other concurrent calls. The `provider` (EIP-1193) form cannot batch this way.
- **The 8 KiB multicall batch has not been measured on a live node.** The SDK-built client batches reads with an 8,192-byte multicall budget (PR #16). The worst listing aggregate (9 calls, 20 lenses) is estimated at about 14M gas, under Geth's default 50M `eth_call` cap. Measure it on live Sepolia, read-only.

## Repo and CI

- **The Release workflow fails on every push to main.** The repo setting "Allow GitHub Actions to create and approve pull requests" is off, so changesets cannot open its version PR. Nothing is published either way. This is James's call. The PM has recommended keeping the setting off and running Release manually until v1 SDK releases are wanted. `release.yml` triggers only on `push` to main today, so that first needs a `workflow_dispatch` trigger.
