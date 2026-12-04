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
import { privateKeyToAccount } from 'viem/accounts'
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
  [
    "(f) -32603 with 'already known' as a string in data",
    { code: -32603, message: INTERNAL, data: 'already known' },
  ],
  [
    "(f) -32603 wrapping 'already known' with the text again in data.data",
    {
      code: -32603,
      message: INTERNAL,
      data: { code: -32000, message: 'already known', data: 'already known' },
    },
  ],
  [
    "(f) -32603 carrying the pending tx's 32-byte hash as data",
    { code: -32603, message: INTERNAL, data: `0x${'ab'.repeat(32)}` },
  ],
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
  [
    "MetaMask -32603 wrapping Geth's data-less -32000 'execution reverted'",
    { code: -32603, message: INTERNAL, data: { code: -32000, message: 'execution reverted' } },
  ],
  ["-32603 'execution reverted' with no data", { code: -32603, message: 'execution reverted' }],
  [
    "Hardhat -32603 'VM Exception …' reason-less revert with data '0x'",
    {
      code: -32603,
      message: 'VM Exception while processing transaction: reverted without a reason string',
      data: '0x',
    },
  ],
  [
    'a revert from a contract outside the ABI (unknown selector + one word)',
    { code: -32603, message: INTERNAL, data: `0xdeadbeef${'00'.repeat(31)}01` },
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

/**
 * An EIP-1193 provider whose `eth_sendTransaction` throws `sendErr`, and whose
 * `wallet_sendTransaction` (viem's fallback retry) throws `retryErr` — by
 * default `-32601`, so viem rethrows the original send error. Records every
 * method called.
 */
export function walletProvider(sendErr: WalletSendError, retryErr?: WalletSendError) {
  const calls: string[] = []
  return {
    calls,
    count: (method: string) => calls.filter((m) => m === method).length,
    request: async ({ method }: { method: string }) => {
      calls.push(method)
      if (method === 'eth_chainId') return '0xaa36a7'
      if (method === 'eth_sendTransaction') throw rawProviderError(sendErr)
      if (method === 'wallet_sendTransaction') {
        throw retryErr !== undefined ? rawProviderError(retryErr) : WALLET_NAMESPACE_MISSING()
      }
      throw new Error(`unexpected ${method}`)
    },
  }
}

/** The error viem surfaces from `writeContract` when the wallet throws `err`
 * (and, if given, `retryErr` for viem's `wallet_sendTransaction` retry). */
export async function viemSendError(
  err: WalletSendError,
  retryErr?: WalletSendError,
): Promise<unknown> {
  const wallet = createWalletClient({
    chain: sepolia,
    account: ACCOUNT,
    transport: custom(walletProvider(err, retryErr)),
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

const ALREADY_KNOWN: WalletSendError = { code: -32000, message: 'already known' }

const AMBIGUOUS_PROVIDER_CODES: ReadonlyArray<readonly [number, string]> = [
  [4200, 'The requested method is not supported.'],
  [4100, 'The requested account and/or method has not been authorized.'],
  [4900, 'The provider is disconnected from all chains.'],
  [4901, 'The provider is disconnected from the specified chain.'],
]

/**
 * Sends whose surfacing error is 4200/4100/4900/4901 — either viem's
 * `wallet_sendTransaction` retry answering it (masking an 'already known'
 * first send), or the wallet answering `eth_sendTransaction` with it directly
 * (a disconnect is ambiguous on its own: the request may have reached the
 * node). Never a definite refusal.
 * Each entry: [label, eth_sendTransaction error, wallet_sendTransaction error?].
 */
export const MASKED_SEND_ERRORS: ReadonlyArray<
  readonly [string, WalletSendError, WalletSendError | undefined]
> = AMBIGUOUS_PROVIDER_CODES.flatMap(([code, message]) => [
  [
    `'already known', then the wallet_sendTransaction retry answers ${code}`,
    ALREADY_KNOWN,
    { code, message },
  ] as const,
  [`eth_sendTransaction answered ${code} directly`, { code, message }, undefined] as const,
])

/** A throwaway key for the local-account (viem-signs) path; never funded or used on a chain. */
const LOCAL_TEST_KEY = `0x${'11'.repeat(32)}` as const

/**
 * The error viem surfaces from `writeContract` for a LOCAL account (viem signs) when the
 * node's `eth_estimateGas` throws `estimateErr` (or, with `estimateErr` undefined, the estimate
 * succeeds and `eth_sendRawTransaction` throws `sendRawErr`). A local account only calls
 * `eth_sendRawTransaction` after the estimate succeeds; `sends` counts raw sends.
 */
export async function viemLocalEstimateError(
  estimateErr: WalletSendError | undefined,
  sendRawErr?: WalletSendError,
): Promise<{ err: unknown; sends: number }> {
  let sends = 0
  const provider = {
    request: async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0xaa36a7'
      if (method === 'eth_getTransactionCount') return '0x1'
      if (method === 'eth_maxPriorityFeePerGas') return '0x1'
      if (method === 'eth_getBlockByNumber') {
        return {
          baseFeePerGas: '0x1',
          number: '0x1',
          timestamp: '0x1',
          hash: `0x${'1'.repeat(64)}`,
        }
      }
      if (method === 'eth_estimateGas') {
        if (estimateErr !== undefined) throw rawProviderError(estimateErr)
        return '0x5208'
      }
      if (method === 'eth_sendRawTransaction') {
        sends += 1
        if (sendRawErr !== undefined) throw rawProviderError(sendRawErr)
        return `0x${'2'.repeat(64)}`
      }
      // eth_fillTransaction and anything else: unsupported, so viem fills locally.
      throw Object.assign(new Error('method not found'), { code: -32601 })
    },
  }
  const wallet = createWalletClient({
    chain: sepolia,
    account: privateKeyToAccount(LOCAL_TEST_KEY),
    transport: custom(provider),
  })
  try {
    await wallet.writeContract({
      address: '0xC2679fBD37d54388Ce493F1DB75320D236e1815e',
      abi: easAbi,
      functionName: 'multiAttest',
      args: [[]],
    })
  } catch (e) {
    return { err: e, sends }
  }
  throw new Error('viemLocalEstimateError: writeContract did not throw')
}
