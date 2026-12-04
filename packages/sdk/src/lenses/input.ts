/**
 * The lens input the graph read verbs (`efs.mirrors.list`, `efs.graph.tags.list`,
 * `efs.props.get`/`list`) take: the same `Lens | Address` the `fs.*` reads take, plus
 * an ordered address list where a verb reads several attesters. Internal: not
 * re-exported.
 */

import type { Address } from 'viem'
import { EfsError, classifyError } from '../errors.js'
import { type Lens, type LensContext, lens, resolveLens } from './resolve.js'

export type GraphLensInput = Lens | Address | readonly Address[]

/** The ordered attesters for a graph read. `undefined` falls back to the connected
 * attester (these verbs never fall back to the system lens); an empty lens is
 * `LensRequired`; a malformed input is `InvalidArgument`, never a raw TypeError. */
export async function graphLensAttesters(
  verb: string,
  input: GraphLensInput | undefined,
  attester: () => Address | undefined,
  ctx: LensContext,
): Promise<readonly Address[]> {
  if (input === undefined) {
    const me = attester()
    if (me === undefined) {
      throw new EfsError(`${verb}: no lens supplied and no connected attester.`, {
        code: 'LensRequired',
      })
    }
    return [me]
  }
  let attesters: readonly Address[]
  try {
    // An address list goes through lens(), so it gets the checks a Lens gets: each
    // entry a valid address, duplicates dropped, at most MAX_LENSES.
    const l = Array.isArray(input) ? lens(input as readonly Address[]) : (input as Lens | Address)
    attesters = await resolveLens(l, ctx)
  } catch (err) {
    // As resolveAttesters does for fs.*: a failed ENS lookup inside identity() surfaces
    // typed (ADR-0007); an EfsError passes through unchanged.
    throw classifyError(err)
  }
  // An empty lens (`[]`, or a custom Lens resolving to nothing) is a read with no
  // attester, not an empty result: answering [] would report a false absence. Same
  // rule as fs.* (resolveAttesters).
  if (attesters.length === 0) {
    throw new EfsError(`${verb}: the lens resolves to no attester.`, { code: 'LensRequired' })
  }
  return attesters
}

/** The ONE attester a single-attester read (`efs.props`) keys on. A lens that resolves
 * to anything but exactly one address is refused: these reads do not pick a winner
 * across attesters. */
export async function singleLensAttester(
  verb: string,
  input: Lens | Address | undefined,
  attester: () => Address | undefined,
  ctx: LensContext,
): Promise<Address> {
  // The type is Lens | Address. An address list is refused even with one entry, as
  // fs.* refuse it, rather than read as a lens.
  if (Array.isArray(input)) {
    throw new EfsError(
      `${verb}: expected a Lens (lens(), identity()) or one address, got an array.`,
      { code: 'InvalidArgument' },
    )
  }
  const all = await graphLensAttesters(verb, input, attester, ctx)
  const [only] = all
  if (all.length !== 1 || only === undefined) {
    throw new EfsError(
      `${verb}: reads one attester, but the lens resolves to ${all.length}. Pass one address (or a lens of one).`,
      { code: 'InvalidArgument' },
    )
  }
  return only
}
