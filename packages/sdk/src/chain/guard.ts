/**
 * The live-chain checks behind every chain guard (internal; not exported from the package).
 *
 * viem's `getChainId()` sends `eth_chainId` with `dedupe: true` (viem 2.52
 * `actions/public/getChainId`): identical requests in flight on one client share ONE answer.
 * For a guard that is fail-open. A read's post-check could join an `eth_chainId` another
 * read, `liveDeployment()` or a write probe sent BEFORE a network switch. It would then get
 * the old chain and accept the read's new-chain result as deployment-chain data. A write
 * pre-check could likewise join a stale request and let the write go out on the new chain.
 *
 * {@link liveChainId} therefore asks the client's transport directly:
 * `client.request({ method: 'eth_chainId' })` without `dedupe`, which viem never merges, and
 * gathers only checks asked for in the same tick into one request sent after all of them.
 * A check never joins a request already sent, so a post-check is always answered by a request
 * sent after the read it guards resolved. Nothing is cached across ticks.
 */
import type { PublicClient, WalletClient } from 'viem'
import { EfsError } from '../errors.js'

/** What a chain check needs: viem's `request` when present, else `getChainId` (a plain
 * object or test double with no transport; its own semantics then apply). */
export type ChainIdClient = {
  getChainId(): Promise<number>
  request?: (args: { method: 'eth_chainId' }) => Promise<unknown>
}

/** A chain id as a hex quantity that fits a safe integer (13 hex digits < 2^53). */
const HEX_QUANTITY = /^0x[0-9a-fA-F]{1,13}$/

/** Per client: a check gathered in this tick and not yet sent. */
const gathering = new WeakMap<object, Promise<number>>()

/**
 * The client's LIVE chain id, from an `eth_chainId` sent AFTER this call, never one already in
 * flight. Checks asked for in the same tick share one request, sent from a microtask queued by
 * the first of them (`queueMicrotask`), so after the microtasks already queued at that moment. That keeps the safety property: every
 * caller's answer comes from a request sent after it asked. A read's post-check, asked once the
 * read resolved, is therefore always answered by a request sent after the read. Reads that
 * resolve together (one multicall aggregate) share one post-check instead of sending one each.
 *
 * A malformed answer throws: an unparseable chain id is not "the right chain". The answer is the
 * provider's own; a wallet that answers from stale state is beyond what a check can see.
 */
export function liveChainId(client: ChainIdClient): Promise<number> {
  // A plain object or test double with no transport: its own getChainId semantics apply.
  // Every production caller passes a viem client, which always has `request`.
  if (typeof client.request !== 'function') return client.getChainId()
  const open = gathering.get(client)
  if (open) return open
  const request = client.request.bind(client)
  const sent = new Promise<unknown>((resolve, reject) => {
    queueMicrotask(() => {
      gathering.delete(client) // later callers get a new request: this one is going out now
      // A synchronous throw or a non-promise answer must settle the check, never hang it.
      try {
        Promise.resolve(request({ method: 'eth_chainId' })).then(resolve, reject)
      } catch (err) {
        reject(err)
      }
    })
  }).then(parseChainId)
  gathering.set(client, sent)
  return sent
}

function parseChainId(raw: unknown): number {
  if (typeof raw !== 'string' || !HEX_QUANTITY.test(raw)) {
    const shown = typeof raw === 'string' ? JSON.stringify(raw) : `a ${typeof raw}`
    throw new EfsError(
      `EFS: eth_chainId returned ${shown}, not a hex quantity; cannot verify the chain.`,
      { code: 'RpcError' },
    )
  }
  return Number.parseInt(raw.slice(2), 16)
}

/**
 * Throw `WrongChain` unless `client`'s LIVE chain ({@link liveChainId}) matches the EFS
 * deployment's chain. The deployment (addresses + UIDs) is resolved from the public client's
 * chain, but the actual call lands on the provider's CURRENT chain, which a bound `chain`
 * can't reflect after an injected wallet switches networks. There is NO bound-account
 * early-return: the op can proceed regardless of a bound account (a raw `.write.*` with a
 * per-call `account`, or a raw read), so the chain must be checked unconditionally.
 */
export async function assertChainMatches(
  client: ChainIdClient,
  deploymentChainId: number,
): Promise<void> {
  const live = await liveChainId(client)
  if (live !== deploymentChainId) {
    throw new EfsError(
      `EFS: the client is on chain ${live} but the EFS deployment is chain ${deploymentChainId}. The operation would target the wrong chain's contracts. Use a client on the deployment's chain.`,
      { code: 'WrongChain' },
    )
  }
}

/**
 * Wrap a wallet client so every `writeContract` runs the {@link assertChainMatches} preflight
 * first. The `efs.raw.*` escape hatch builds viem `getContract` instances whose `.write.*`
 * methods call `walletClient.writeContract` directly, bypassing the per-verb guard. Checks
 * the chain UNCONDITIONALLY: viem raw writes accept a per-call `account`, so an UNBOUND
 * wallet on a different chain can still broadcast. Reads pass through.
 */
export function chainGuardedWallet(
  wallet: WalletClient,
  deploymentChainId: () => number,
): WalletClient {
  return new Proxy(wallet, {
    get(target, prop, receiver) {
      if (prop === 'writeContract') {
        const write = target.writeContract.bind(target)
        return (async (args: Parameters<WalletClient['writeContract']>[0]) => {
          await assertChainMatches(target, deploymentChainId())
          return write(args)
        }) as WalletClient['writeContract']
      }
      return Reflect.get(target, prop, receiver)
    },
  }) as WalletClient
}

/**
 * Wrap a public client so every chain-touching READ (`readContract`, `getCode`,
 * `getEnsAddress`) checks the LIVE chain against `deploymentChainId()` before AND after the
 * call ({@link assertChainMatches}). Used by the `efs.raw.*` read instances bound to
 * construction-time addresses, the `readContext` read engines, write planning, the EAS verbs
 * and the capability probe: each resolves the deployment and then issues reads. A mutable provider that switches
 * networks between resolution and the read would otherwise hit the resolved chain's
 * addresses on the new chain, returning false misses or wrong-chain data. `getCode` is
 * included because the `web3://` (SSTORE2) read transport code-copies chunks by address.
 * `getEnsAddress` is guarded too (r3741740331): with one provider, an ENS lens resolved under
 * drift would take its attester from another chain's registry.
 *
 * The post-check runs after the read resolves and is a NEW request ({@link liveChainId}), so
 * a provider that switched between the pre-check and the call (the call executed on chain B)
 * fails closed: its result is never accepted as chain-A data (the capability probe would
 * cache chain-B bytecode under chain A; ordinary reads would return wrong-chain values).
 */
export function chainGuardedPublicClient(
  client: PublicClient,
  deploymentChainId: () => number,
): PublicClient {
  const guarded =
    <A, R>(call: (args: A) => Promise<R>, target: PublicClient) =>
    async (args: A): Promise<R> => {
      await assertChainMatches(target, deploymentChainId())
      const out = await call(args)
      await assertChainMatches(target, deploymentChainId())
      return out
    }
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'readContract') {
        return guarded(target.readContract.bind(target), target) as PublicClient['readContract']
      }
      if (prop === 'getCode') {
        return guarded(target.getCode.bind(target), target) as PublicClient['getCode']
      }
      if (prop === 'getEnsAddress') {
        return guarded(target.getEnsAddress.bind(target), target) as PublicClient['getEnsAddress']
      }
      return Reflect.get(target, prop, receiver)
    },
  }) as PublicClient
}
