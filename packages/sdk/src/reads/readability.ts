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
 *   1. an ACTIVE MIRROR by `attester` that the reader FOLLOWS — else `read()` fails
 *      `AllMirrorsFailed` ({@link hasFollowedMirror}: the reader's newest-window scan
 *      and its own per-mirror decision, ADR-0025);
 *   2. a well-formed `contentHash` PROPERTY bound by `attester` — else the strict
 *      reads throw `MissingContentHash` (no claim) or `MalformedClaim` (a claim
 *      `decodeContentHash` rejects — the exact test `verifyContent` applies).
 *
 * A gate that checks only (1) lets through a write that confirms and then fails
 * every default read. A gate must ask exactly what the reader asks.
 *
 * WHAT IT DOES NOT PROVE: the gate checks the voucher's claim for PRESENCE and
 * WELL-FORMEDNESS only. It cannot prove the claim matches the bytes — that needs
 * the bytes, which only a read fetches. One cheap partial check runs: when the
 * DATA's own author (a different address) attested a well-formed `contentHash`
 * with the SAME hash function, a voucher claim with a DIFFERENT digest is refused —
 * the two claims cannot both match the bytes, so a strict read under one of them
 * must throw `ContentHashMismatch`. Claims under different functions (sha2-256 vs
 * keccak-256) are not comparable without the bytes and pass.
 */

import type { Address, Hex } from 'viem'
import type { EfsDeployment } from '../chain/deployments.js'
import { type DecodedContentHash, decodeContentHash } from '../content/hash.js'
import { easAbi } from '../eas/abi.js'
import { type ReadContext, read } from './context.js'
import { type ReservedPropertyAddresses, readReservedPropertyAt } from './file.js'
import { hasFollowedMirror } from './mirror-scan.js'

/** Where the readability predicate reads: the mirror scan's indexer, FileView and
 * MIRROR schema, the chain id the reader classifies `web3://` mirrors against, plus
 * the reserved-property lookup's addresses. */
export type ReadabilityAddresses = ReservedPropertyAddresses & {
  mirrorSchema: Hex
  fileView: Address
  chainId: number
}

/** The {@link ReadabilityAddresses} of a deployment. */
export function readabilityAddresses(dep: EfsDeployment): ReadabilityAddresses {
  return {
    indexer: dep.contracts.indexer,
    edgeResolver: dep.contracts.edgeResolver,
    eas: dep.contracts.eas,
    propertySchema: dep.schemas.property,
    mirrorSchema: dep.schemas.mirror,
    fileView: dep.contracts.fileView,
    chainId: dep.chainId,
  }
}

/** Why a DATA is not readable under `attester` (the first failing step).
 * `contentHash-mismatch` = the voucher's claim and the DATA author's claim use the
 * same hash function but name different digests (at most one can match the bytes). */
export type ReadabilityGap =
  | 'mirror'
  | 'contentHash'
  | 'malformed-contentHash'
  | 'contentHash-mismatch'

/** Same function AND same digest bytes. */
function sameDigest(a: DecodedContentHash, b: DecodedContentHash): boolean {
  if (a.digest.length !== b.digest.length) return false
  return a.digest.every((byte, i) => byte === b.digest[i])
}

/**
 * The first failing readability step for `dataUID` under `attester`, or
 * `undefined` when a mirror and a well-formed `contentHash` are present (and the
 * claim does not contradict the DATA author's — see the module note: presence +
 * well-formedness only, never a byte check). The mirror scan, the voucher's hash
 * read and the DATA attestation read are issued concurrently (multicall-foldable);
 * the author's hash is read only when the author is a different address. Read
 * failures propagate — a gate never treats an unanswered read as "readable".
 */
export async function readabilityGap(
  publicClient: ReadContext['publicClient'],
  where: ReadabilityAddresses,
  dataUID: Hex,
  attester: Address,
): Promise<ReadabilityGap | undefined> {
  const [mirrored, hash, dataAtt] = await Promise.all([
    hasFollowedMirror(
      publicClient,
      {
        indexer: where.indexer,
        fileView: where.fileView,
        mirrorSchema: where.mirrorSchema,
        chainId: where.chainId,
      },
      dataUID,
      attester,
    ),
    readReservedPropertyAt(publicClient, where, dataUID, attester, 'contentHash'),
    read<{ attester?: Address } | undefined>(publicClient, {
      address: where.eas,
      abi: easAbi,
      functionName: 'getAttestation',
      args: [dataUID],
    }),
  ])
  if (!mirrored) return 'mirror'
  if (hash.value === undefined) return 'contentHash'
  const claim = decodeContentHash(hash.value)
  if (claim === undefined) return 'malformed-contentHash'
  // The cheap partial consistency check against the DATA author's own claim.
  const author = dataAtt?.attester
  if (author !== undefined && author.toLowerCase() !== attester.toLowerCase()) {
    const authorHash = await readReservedPropertyAt(
      publicClient,
      where,
      dataUID,
      author,
      'contentHash',
    )
    const authorClaim =
      authorHash.value !== undefined ? decodeContentHash(authorHash.value) : undefined
    if (
      authorClaim !== undefined &&
      authorClaim.algorithm === claim.algorithm &&
      !sameDigest(authorClaim, claim)
    ) {
      return 'contentHash-mismatch'
    }
  }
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
      ? `has NO active mirror authored by ${attester} that the SDK's reads follow (none, or only a web3:// path, query or other-chain mirror, magnet:, or a custom scheme: ADR-0025) — every read() would fail AllMirrorsFailed`
      : gap === 'contentHash'
        ? `has no \`contentHash\` attested by ${attester} — readText/readBytes/readJson would throw MissingContentHash`
        : gap === 'malformed-contentHash'
          ? `carries a MALFORMED \`contentHash\` attested by ${attester} — readText/readBytes/readJson would throw MalformedClaim`
          : `carries a \`contentHash\` attested by ${attester} that CONTRADICTS the DATA author's own claim (same hash function, different digest) — at most one matches the bytes, so a strict read under the other throws ContentHashMismatch`
  return `the DATA ${dataUID} ${missing}. Reads scope retrieval metadata to the resolving attester, so ${attester} needs BOTH: (1) an active mirror the SDK follows — efs.mirrors.add(${dataUID}, { uri, … }) — AND (2) the contentHash — efs.props.set(${dataUID}, 'contentHash', hashContent(bytes)) (or copy the author's value from efs.props.get(${dataUID}, 'contentHash', { lens: author }))`
}
