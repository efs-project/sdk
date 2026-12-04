/**
 * The shared write-side READABILITY predicate: would the default strict reads
 * (`readText` / `readBytes` / `readJson`) succeed for `dataUID` when resolution
 * reports `attester` as `resolvedBy`?
 *
 * Every placement-shaped write gate (hardlink, `pins.place`, symlink→DATA via
 * `redirects.set` and the layered submit boundary) asks this, because each of
 * those writes makes `attester` the `resolvedBy` of the resulting path, and reads
 * scope BOTH halves of retrieval metadata to `resolvedBy`:
 *
 *   1. an ACTIVE MIRROR by `attester` — else `read()` fails `AllMirrorsFailed`
 *      ({@link hasActiveMirror}, the same newest-window scan the reader uses);
 *   2. a well-formed `contentHash` PROPERTY bound by `attester` — else the strict
 *      reads throw `MissingContentHash` (no claim) or `MalformedClaim` (a claim
 *      `decodeContentHash` rejects — the exact test `verifyContent` applies).
 *
 * A gate that checks only (1) lets through a write that confirms and then fails
 * every default read. A gate must ask exactly what the reader asks.
 */

import type { Address, Hex } from 'viem'
import type { EfsDeployment } from '../chain/deployments.js'
import { decodeContentHash } from '../content/hash.js'
import type { ReadContext } from './context.js'
import { type ReservedPropertyAddresses, readReservedPropertyAt } from './file.js'
import { hasActiveMirror } from './mirror-scan.js'

/** Where the readability predicate reads: the mirror scan's indexer + MIRROR
 * schema, plus the reserved-property lookup's addresses. */
export type ReadabilityAddresses = ReservedPropertyAddresses & { mirrorSchema: Hex }

/** The {@link ReadabilityAddresses} of a deployment. */
export function readabilityAddresses(dep: EfsDeployment): ReadabilityAddresses {
  return {
    indexer: dep.contracts.indexer,
    edgeResolver: dep.contracts.edgeResolver,
    eas: dep.contracts.eas,
    propertySchema: dep.schemas.property,
    mirrorSchema: dep.schemas.mirror,
  }
}

/** Why a DATA is not readable under `attester` (the first missing step). */
export type ReadabilityGap = 'mirror' | 'contentHash' | 'malformed-contentHash'

/**
 * The first missing readability step for `dataUID` under `attester`, or
 * `undefined` when both a mirror and a well-formed `contentHash` are present.
 * The two lookups are issued concurrently (multicall-foldable). Read failures
 * propagate — a gate never treats an unanswered read as "readable".
 */
export async function readabilityGap(
  publicClient: ReadContext['publicClient'],
  where: ReadabilityAddresses,
  dataUID: Hex,
  attester: Address,
): Promise<ReadabilityGap | undefined> {
  const [mirrored, hash] = await Promise.all([
    hasActiveMirror(
      publicClient,
      { indexer: where.indexer, mirrorSchema: where.mirrorSchema },
      dataUID,
      attester,
    ),
    readReservedPropertyAt(publicClient, where, dataUID, attester, 'contentHash'),
  ])
  if (!mirrored) return 'mirror'
  if (hash.value === undefined) return 'contentHash'
  if (decodeContentHash(hash.value) === undefined) return 'malformed-contentHash'
  return undefined
}

/**
 * The shared "what is missing and how to fix it" sentence for a gate's error:
 * names the missing step AND both steps a caller must take, because a caller who
 * follows only the mirror half lands on `MissingContentHash`.
 */
export function readabilityGapHelp(gap: ReadabilityGap, dataUID: Hex, attester: Address): string {
  const missing =
    gap === 'mirror'
      ? `has NO active mirror authored by ${attester} — every read() would fail AllMirrorsFailed`
      : gap === 'contentHash'
        ? `has no \`contentHash\` attested by ${attester} — readText/readBytes/readJson would throw MissingContentHash`
        : `carries a MALFORMED \`contentHash\` attested by ${attester} — readText/readBytes/readJson would throw MalformedClaim`
  return `the DATA ${dataUID} ${missing}. Reads scope retrieval metadata to the resolving attester, so ${attester} needs BOTH: (1) an active mirror — efs.mirrors.add(${dataUID}, { uri, … }) — AND (2) the contentHash — efs.props.set(${dataUID}, 'contentHash', hashContent(bytes)) (or copy the author's value from efs.props.get(${dataUID}, 'contentHash', { lens: author }))`
}
