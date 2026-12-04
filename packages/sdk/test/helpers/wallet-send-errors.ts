/**
 * Wallet `eth_sendTransaction` error shapes, and the error viem actually
 * surfaces for each from `walletClient.writeContract` over a custom EIP-1193
 * transport — so tests go through viem's real wrapping (ContractFunction-
 * ExecutionError → TransactionExecutionError → InternalRpcError / ...), not
 * hand-built viem classes.
 *
 * The AMBIGUOUS shapes are the -32603 duplicate-send bug: viem's
 * getContractError turns any `-32603` with a message into a
 * ContractFunctionRevertedError even with no revert data, and MetaMask wraps
 * node mempool errors ('already known', ...) exactly that way.
 */

import { createWalletClient, custom, encodeErrorResult } from 'viem'
import { sepolia } from 'viem/chains'
import { easAbi } from '../../src/eas/abi.js'

export type WalletSendError = { code: number; message: string; data?: unknown }

const INTERNAL = 'Internal JSON-RPC error.'

/** An `Error(string)` revert payload — real revert data. */
export const ERROR_STRING_REVERT = encodeErrorResult({
  abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
  errorName: 'Error',
  args: ['nope'],
})

/** Shapes where the tx MAY already be in the mempool: never a definite refusal. */
export const AMBIGUOUS_SEND_ERRORS: ReadonlyArray<readonly [string, WalletSendError]> = [
  [
    "(a) MetaMask -32603 wrapping 'already known'",
    { code: -32603, message: INTERNAL, data: { code: -32000, message: 'already known' } },
  ],
  [
    "(a) MetaMask -32603 wrapping 'nonce too low'",
    { code: -32603, message: INTERNAL, data: { code: -32000, message: 'nonce too low' } },
  ],
  [
    "(a) MetaMask -32603 wrapping 'replacement transaction underpriced'",
    {
      code: -32603,
      message: INTERNAL,
      data: { code: -32000, message: 'replacement transaction underpriced' },
    },
  ],
  [
    '(b) MetaMask -32603 with the node error under data.originalError',
    {
      code: -32603,
      message: INTERNAL,
      data: { originalError: { code: -32000, message: 'already known' } },
    },
  ],
  [
    '(b) MetaMask -32603 with the node error under data.cause',
    {
      code: -32603,
      message: INTERNAL,
      data: { cause: { code: -32000, message: 'already known' } },
    },
  ],
  ["(c) Rabby-style -32603 'already known', no data", { code: -32603, message: 'already known' }],
  ["(c) bare node -32000 'already known'", { code: -32000, message: 'already known' }],
  ['(e) plain -32603 with a message and NO revert data', { code: -32603, message: INTERNAL }],
]

/** Positive controls: real revert evidence → ContractReverted (a definite refusal). */
export const REVERT_SEND_ERRORS: ReadonlyArray<readonly [string, WalletSendError]> = [
  [
    'MetaMask -32603 wrapping a code-3 revert with data',
    {
      code: -32603,
      message: INTERNAL,
      data: { code: 3, message: 'execution reverted: nope', data: ERROR_STRING_REVERT },
    },
  ],
  [
    '-32603 carrying revert data directly',
    { code: -32603, message: INTERNAL, data: ERROR_STRING_REVERT },
  ],
  [
    'code 3 execution reverted with data',
    { code: 3, message: 'execution reverted: nope', data: ERROR_STRING_REVERT },
  ],
]

export const ACCOUNT = '0x00000000000000000000000000000000000000aa' as const

/**
 * viem retries a `-32000`/`-32602`/`-32601` `eth_sendTransaction` failure as
 * `wallet_sendTransaction`; a wallet without that method answers `-32601`
 * (MetaMask's shape), and viem then rethrows the ORIGINAL send error.
 */
export const WALLET_NAMESPACE_MISSING = (): Error =>
  Object.assign(new Error('The method "wallet_sendTransaction" does not exist'), {
    code: -32601,
  })

/** A raw EIP-1193 provider error object, as a wallet would throw it. */
export function rawProviderError(err: WalletSendError): Error {
  return Object.assign(new Error(err.message), err)
}

/** The error viem surfaces from `writeContract` when the wallet throws `err`. */
export async function viemSendError(err: WalletSendError): Promise<unknown> {
  const wallet = createWalletClient({
    chain: sepolia,
    account: ACCOUNT,
    transport: custom({
      async request({ method }: { method: string }) {
        if (method === 'eth_chainId') return '0xaa36a7'
        if (method === 'eth_sendTransaction') throw rawProviderError(err)
        if (method === 'wallet_sendTransaction') throw WALLET_NAMESPACE_MISSING()
        throw new Error(`unexpected ${method}`)
      },
    }),
  })
  try {
    await wallet.writeContract({
      address: '0xC2679fBD37d54388Ce493F1DB75320D236e1815e',
      abi: easAbi,
      functionName: 'multiAttest',
      args: [[]],
    })
  } catch (e) {
    return e
  }
  throw new Error('viemSendError: writeContract did not throw')
}
