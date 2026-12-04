import { isHex, size } from 'viem'

/** `true` for bytes shaped like ABI revert data: a 4-byte selector followed by
 * whole 32-byte words. A revert from a contract outside our ABI (decoding
 * failed) still has this shape; a node error string or a bare 32-byte tx hash
 * that a wallet put in `data` does not. Internal (not re-exported): shared by the
 * error classifier and the write submitter so both judge revert bytes the same way. */
export function isAbiRevertData(raw: unknown): boolean {
  if (typeof raw !== 'string' || !isHex(raw, { strict: true })) return false
  const n = size(raw)
  return n >= 4 && (n - 4) % 32 === 0
}
