import {
  http,
  type BaseError,
  CallExecutionError,
  ContractFunctionRevertedError,
  ProviderRpcError,
  RpcRequestError,
  UserRejectedRequestError,
  RpcError as ViemRpcError,
  createPublicClient,
  createWalletClient,
  encodeErrorResult,
  stringToHex,
  toFunctionSelector,
} from 'viem'
import { sepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { easAbi } from '../src/eas/index.js'
import {
  ContractReverted,
  Disconnected,
  EasSendUnknown,
  EfsError,
  RpcError,
  SchemaMismatchError,
  Unauthorized,
  UnsupportedMethod,
  UserRejected,
  WalletRequired,
  classifyError,
  isDefiniteSendRefusal,
} from '../src/errors.js'
import { createEfsClient } from '../src/index.js'
import {
  ACCOUNT,
  AMBIGUOUS_SEND_ERRORS,
  ERROR_STRING_REVERT,
  MASKED_SEND_ERRORS,
  REVERT_SEND_ERRORS,
  type WalletSendError,
  rawProviderError,
  viemLocalEstimateError,
  viemSendError,
  walletProvider,
} from './helpers/wallet-send-errors.js'

describe('classifyError (ADR-0007 classifier)', () => {
  it('is idempotent — an existing EfsError passes through unchanged', () => {
    const original = new WalletRequired()
    expect(classifyError(original)).toBe(original)

    const base = new EfsError('boom', { code: 'EfsError' })
    expect(classifyError(base)).toBe(base)
  })

  it('maps EIP-1193 4001 to a benign UserRejected (not a generic failure)', () => {
    const cause = new Error('User denied transaction signature')
    const viemErr = new UserRejectedRequestError(cause)
    const out = classifyError(viemErr)
    expect(out).toBeInstanceOf(UserRejected)
    expect(out.code).toBe('UserRejected')
    // The benign user-rejection is distinct from a generic 'EfsError'.
    expect(out.code).not.toBe('EfsError')
    expect(out.cause).toBe(viemErr)
  })

  it('maps EIP-1193 4100 to Unauthorized', () => {
    const err = new ProviderRpcError(new Error('x'), { code: 4100, shortMessage: 'unauthorized' })
    const out = classifyError(err)
    expect(out).toBeInstanceOf(Unauthorized)
    expect(out.code).toBe('Unauthorized')
    expect(out.cause).toBe(err)
  })

  it('maps EIP-1193 4200 to UnsupportedMethod', () => {
    const err = new ProviderRpcError(new Error('x'), { code: 4200, shortMessage: 'unsupported' })
    const out = classifyError(err)
    expect(out).toBeInstanceOf(UnsupportedMethod)
    expect(out.code).toBe('UnsupportedMethod')
  })

  it('maps EIP-1193 4900/4901 to Disconnected', () => {
    for (const code of [4900, 4901]) {
      const err = new ProviderRpcError(new Error('x'), { code, shortMessage: 'disconnected' })
      const out = classifyError(err)
      expect(out).toBeInstanceOf(Disconnected)
      expect(out.code).toBe('Disconnected')
      expect(out.cause).toBe(err)
    }
  })

  it('maps JSON-RPC -32xxx (EIP-1474) to RpcError with the shortMessage', () => {
    const err = new ViemRpcError(new Error('boom'), { code: -32000, shortMessage: 'rpc boom' })
    const out = classifyError(err)
    expect(out).toBeInstanceOf(RpcError)
    expect(out.code).toBe('RpcError')
    expect(out.shortMessage).toBe('rpc boom')
    expect(out.cause).toBe(err)
  })

  it('walks a viem BaseError to the ContractFunctionRevertedError and maps the revert', () => {
    const revert = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'SomeCustomError', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    const out = classifyError(revert)
    expect(out).toBeInstanceOf(ContractReverted)
    expect(out.code).toBe('ContractReverted')
    expect(out.cause).toBe(revert)
  })

  it('maps an InvalidSchema revert to SchemaMismatchError', () => {
    const revert = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'InvalidSchema', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    // Force the decoded error name viem would surface for a real on-chain decode.
    Object.defineProperty(revert, 'data', {
      value: { errorName: 'InvalidSchema', args: [] },
      configurable: true,
    })
    const out = classifyError(revert)
    expect(out).toBeInstanceOf(SchemaMismatchError)
    expect(out.code).toBe('SchemaMismatch')
    expect(out.cause).toBe(revert)
  })

  it('a named custom error keeps its arguments in the headline; only declared address/bytes32 hex prints', () => {
    const uid = `0x${'ab'.repeat(32)}`
    const ADDR = `0x${'12'.repeat(20)}`
    const asText = `0x${'68'.repeat(32)}` // 32 bytes of encoded text, declared `bytes`
    const revert = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'SomeCustomError', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    const types = ['bytes32', 'uint256', 'bool', 'string', 'uint256[]', 'bytes', 'address', 'bytes']
    Object.defineProperty(revert, 'data', {
      value: {
        errorName: 'NotAnchorUID',
        abiItem: { type: 'error', name: 'NotAnchorUID', inputs: types.map((type) => ({ type })) },
        args: [uid, 7n, true, 'https://user:secret@example.org/x', [1n], '0x6869', ADDR, asText],
      },
      configurable: true,
    })
    const out = classifyError(revert)
    expect(out).toBeInstanceOf(ContractReverted)
    expect(out.shortMessage).toBe(
      `Contract reverted with NotAnchorUID(${uid}, 7, true, <string, 33 chars>, …, <bytes, 2>, ${ADDR}, <bytes, 32>).`,
    )
    expect(out.shortMessage).not.toContain('secret')
  })

  it('a real viem decode carries the ABI types the headline keys on', () => {
    const abi = [
      {
        type: 'error',
        name: 'BadMirror',
        inputs: [
          { type: 'bytes32', name: 'uid' },
          { type: 'bytes', name: 'uri' },
        ],
      },
    ] as const
    const uid = `0x${'cd'.repeat(32)}` as const
    const revert = new ContractFunctionRevertedError({
      abi,
      functionName: 'attest',
      data: encodeErrorResult({
        abi,
        errorName: 'BadMirror',
        args: [uid, stringToHex('ipfs://k')],
      }),
    })
    expect(classifyError(revert).shortMessage).toBe(
      `Contract reverted with BadMirror(${uid}, <bytes, 8>).`,
    )
  })

  it('with no ABI item, no hex argument prints (fail closed to a length)', () => {
    const revert = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'SomeCustomError', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    Object.defineProperty(revert, 'data', {
      value: { errorName: 'Odd', args: [`0x${'ab'.repeat(32)}`, 3n] },
      configurable: true,
    })
    expect(classifyError(revert).shortMessage).toBe('Contract reverted with Odd(<bytes, 32>, 3).')
  })

  it('a no-argument custom error headline is unchanged', () => {
    const revert = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'SomeCustomError', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    Object.defineProperty(revert, 'data', {
      value: { errorName: 'AlreadyRevoked', args: [] },
      configurable: true,
    })
    expect(classifyError(revert).shortMessage).toBe('Contract reverted with AlreadyRevoked.')
  })

  it('an InvalidSchema revert is a definite send refusal; a reason-text match is not echoed', () => {
    const revert = new ContractFunctionRevertedError({
      abi: easAbi,
      functionName: 'attest',
      data: toFunctionSelector('InvalidSchema()'),
    })
    expect(isDefiniteSendRefusal(revert)).toBe(true)
    expect(classifyError(revert).shortMessage).toContain('(revert: InvalidSchema)')
    const byReason = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'SomeCustomError', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    Object.defineProperty(byReason, 'reason', {
      value: 'Invalid schema for this resolver',
      configurable: true,
    })
    const out = classifyError(byReason)
    expect(out).toBeInstanceOf(SchemaMismatchError)
    expect(out.shortMessage).toContain('(revert: a reason naming an invalid schema)')
    expect(out.shortMessage).not.toContain('this resolver')
  })

  it('wraps an unrecognized plain Error in a generic EfsError, preserving cause', () => {
    const plain = new Error('something odd happened')
    const out = classifyError(plain)
    expect(out).toBeInstanceOf(EfsError)
    expect(out.code).toBe('EfsError')
    expect(out.shortMessage).toBe('something odd happened')
    expect(out.cause).toBe(plain)
  })

  it('decodes a real EAS revert via the bundled easAbi error fragments', () => {
    // The bundled easAbi must carry the EAS custom-error fragments, or viem
    // cannot populate errorName on a real attest/multiAttest revert.
    expect(easAbi.some((f) => f.type === 'error' && f.name === 'InvalidSchema')).toBe(true)
    const revert = new ContractFunctionRevertedError({
      abi: easAbi,
      functionName: 'attest',
      data: toFunctionSelector('InvalidSchema()'),
    })
    expect(revert.data?.errorName).toBe('InvalidSchema')
    expect(classifyError(revert).code).toBe('SchemaMismatch')
  })

  it('finds an EIP-1193 code on a nested cause (wrapped wallet rejection)', () => {
    // viem wraps a UserRejectedRequestError (4001) under a contract/tx error;
    // the code is on the cause, not the outer error.
    const inner = Object.assign(new Error('User rejected the request.'), { code: 4001 })
    const wrapped = Object.assign(new Error('execution failed'), { cause: inner })
    expect(classifyError(wrapped).code).toBe('UserRejected')
    // A nested JSON-RPC code resolves too.
    const rpcInner = Object.assign(new Error('rpc'), { code: -32000 })
    const rpcWrapped = Object.assign(new Error('outer'), { cause: rpcInner })
    expect(classifyError(rpcWrapped).code).toBe('RpcError')
  })

  it('never throws on exotic inputs and always returns an EfsError', () => {
    for (const input of [undefined, null, 42, 'a string', {}, Symbol('s')]) {
      const out = classifyError(input)
      expect(out).toBeInstanceOf(EfsError)
      expect(typeof out.code).toBe('string')
    }
  })

  it('preserves the cause chain so .walk() reaches the underlying revert', () => {
    const revert = new ContractFunctionRevertedError({
      abi: [{ type: 'error', name: 'SomeCustomError', inputs: [] }],
      functionName: 'attest',
      data: '0x',
    })
    const out = classifyError(revert)
    const found = out.walk((e) => e instanceof ContractFunctionRevertedError)
    expect(found).toBe(revert)
  })
})

describe('wallet -32603 "Internal JSON-RPC error" is not a revert (duplicate-send risk)', () => {
  // viem's getContractError turns ANY -32603 with a message into a
  // ContractFunctionRevertedError — even with no revert data. MetaMask wraps
  // node mempool errors ('already known', ...) that way, so the tx may already
  // be broadcast. Without revert evidence it must not read as a definite
  // refusal ("not sent, retry is safe"). The submitter half of this matrix is
  // in writes-submit.test.ts under the same describe name.
  const SCHEMA = `0x${'a3'.repeat(32)}` as const
  const attestRequest = {
    schema: SCHEMA,
    data: {
      recipient: ACCOUNT,
      expirationTime: 0n,
      revocable: true,
      refUID: `0x${'00'.repeat(32)}`,
      data: '0x',
    },
  } as never

  async function easAttestError(err: WalletSendError, retryErr?: WalletSendError) {
    const provider = walletProvider(err, retryErr)
    const efs = createEfsClient({ provider: provider as never, chain: sepolia, account: ACCOUNT })
    const out = await efs.eas.attest(attestRequest).catch((e: unknown) => e)
    return { out, sends: provider.count('eth_sendTransaction') }
  }

  for (const [label, shape] of AMBIGUOUS_SEND_ERRORS) {
    describe(label, () => {
      it('raw provider error → not a definite refusal', () => {
        const err = rawProviderError(shape)
        expect(classifyError(err).code).not.toBe('ContractReverted')
        expect(isDefiniteSendRefusal(err)).toBe(false)
      })

      it('through viem writeContract wrapping → RpcError, not a definite refusal', async () => {
        const err = await viemSendError(shape)
        const out = classifyError(err)
        expect(out).toBeInstanceOf(RpcError)
        expect(out.code).not.toBe('ContractReverted')
        expect(out.cause).toBe(err)
        expect(isDefiniteSendRefusal(err)).toBe(false)
      })

      it('efs.eas.attest → EasSendUnknown after exactly one send', async () => {
        const { out, sends } = await easAttestError(shape)
        expect(out).toBeInstanceOf(EasSendUnknown)
        expect(sends).toBe(1)
      })
    })
  }

  // An "invalid schema" phrase inside a -32603 wrapper is node/wallet TEXT, not a decoded
  // InvalidSchema revert: it must not become SchemaMismatch (a definite refusal) while the
  // tx may sit in the mempool. Guards the revert-evidence gate fromRevert relies on.
  for (const shape of [
    { code: -32603, message: 'invalid schema', data: { code: -32000, message: 'already known' } },
    {
      code: -32603,
      message: 'Internal JSON-RPC error.',
      data: { code: -32000, message: 'invalid schema' },
    },
    { code: -32603, message: 'Internal JSON-RPC error.', data: 'already known: invalid schema' },
  ] as WalletSendError[]) {
    it(`-32603 carrying "invalid schema" text stays not-definite (${JSON.stringify(shape.data)})`, async () => {
      const err = await viemSendError(shape)
      expect(classifyError(err).code).not.toBe('SchemaMismatch')
      expect(isDefiniteSendRefusal(err)).toBe(false)
      const { out, sends } = await easAttestError(shape)
      expect(out).toBeInstanceOf(EasSendUnknown)
      expect(sends).toBe(1)
    })
  }

  it("the RpcError headline names the wrapped node message ('already known')", async () => {
    const shape = AMBIGUOUS_SEND_ERRORS[0]?.[1] as WalletSendError
    expect(classifyError(await viemSendError(shape)).shortMessage).toBe(
      'Internal JSON-RPC error (code -32603): already known',
    )
  })

  it("the headline shows the wallet's text from `data`, not a repeat of the -32603 message", async () => {
    const err = await viemSendError({
      code: -32603,
      message: 'Internal JSON-RPC error.',
      data: 'already known',
    })
    expect(classifyError(err).shortMessage).toBe(
      'Internal JSON-RPC error (code -32603): already known',
    )
  })

  it('a non-string `data.data` is RpcError, not definite, and its headline hides the viem decode TypeError', async () => {
    const err = await viemSendError({
      code: -32603,
      message: 'Internal JSON-RPC error.',
      data: { data: { foo: 1 } },
    })
    const out = classifyError(err)
    expect(out).toBeInstanceOf(RpcError)
    expect(isDefiniteSendRefusal(err)).toBe(false)
    expect(out.shortMessage).not.toMatch(/is not a function/)
    expect(out.shortMessage).toMatch(/non-string data \(object\)/)
  })

  for (const [label, shape] of REVERT_SEND_ERRORS) {
    it(`control: ${label} → ContractReverted, a definite refusal`, async () => {
      const err = await viemSendError(shape)
      const out = classifyError(err)
      expect(out).toBeInstanceOf(ContractReverted)
      expect(isDefiniteSendRefusal(err)).toBe(true)
      const { out: easOut } = await easAttestError(shape)
      expect(easOut).toBeInstanceOf(ContractReverted)
    })
  }

  it('control: a bare code-3 revert with no data stays ContractReverted', async () => {
    const err = await viemSendError({ code: 3, message: 'execution reverted' })
    expect(classifyError(err)).toBeInstanceOf(ContractReverted)
    expect(isDefiniteSendRefusal(err)).toBe(true)
  })

  // viem retries a -32000 send as `wallet_sendTransaction` and throws the
  // RETRY's error, so a 4200/4100 from a send can mask an 'already known' tx.
  for (const [label, sendErr, retryErr] of MASKED_SEND_ERRORS) {
    it(`${label} → not a definite refusal; eas.attest is EasSendUnknown after one send`, async () => {
      const err = await viemSendError(sendErr, retryErr)
      expect(isDefiniteSendRefusal(err)).toBe(false)
      const { out, sends } = await easAttestError(sendErr, retryErr)
      expect(out).toBeInstanceOf(EasSendUnknown)
      expect(sends).toBe(1)
    })
  }

  it('control: a user rejection (4001) is still a definite refusal', async () => {
    const shape = { code: 4001, message: 'User rejected the request.' }
    const err = await viemSendError(shape)
    expect(classifyError(err)).toBeInstanceOf(UserRejected)
    expect(isDefiniteSendRefusal(err)).toBe(true)
    const { out } = await easAttestError(shape)
    expect(out).toBeInstanceOf(UserRejected)
  })
})

describe("Geth -32000 'execution reverted' with revert data (viem's ExecutionRevertedError)", () => {
  const INVALID_SCHEMA = toFunctionSelector('InvalidSchema()')
  const TX_HASH = `0x${'ab'.repeat(32)}` // 32 bytes: not ABI revert data

  describe('answered by a node-signed eth_sendTransaction: decoded, but NOT definite', () => {
    it('Error(string) data → RpcError naming the decoded error; not a definite refusal', async () => {
      const err = await viemSendError({
        code: -32000,
        message: 'execution reverted',
        data: ERROR_STRING_REVERT,
      })
      const out = classifyError(err)
      expect(out).toBeInstanceOf(RpcError)
      // Error(string) decodes as a named error; its text shows only as a length (#23).
      expect(out.shortMessage).toContain('Contract reverted with Error(<string, 4 chars>).')
      expect(out.shortMessage).toContain('not proven')
      expect(isDefiniteSendRefusal(err)).toBe(false)
    })

    it('InvalidSchema data → RpcError, not SchemaMismatch; not definite', async () => {
      const shape = { code: -32000, message: 'execution reverted', data: INVALID_SCHEMA }
      const err = await viemSendError(shape)
      expect(classifyError(err).code).toBe('RpcError')
      expect(isDefiniteSendRefusal(err)).toBe(false)
    })

    it("the retry masks a mempool tx: 'already known', then the retry reverts with data", async () => {
      const err = await viemSendError(
        { code: -32000, message: 'already known' },
        { code: -32000, message: 'execution reverted', data: ERROR_STRING_REVERT },
      )
      expect(isDefiniteSendRefusal(err)).toBe(false)
    })

    it('a 32-byte data value (a tx hash) is not decoded as a revert', async () => {
      const err = await viemSendError({
        code: -32000,
        message: 'execution reverted',
        data: TX_HASH,
      })
      const out = classifyError(err)
      expect(out.code).toBe('RpcError')
      expect(out.shortMessage).not.toContain('Contract reverted')
      expect(isDefiniteSendRefusal(err)).toBe(false)
    })
  })

  describe('answered by eth_estimateGas for a local account: a decoded revert, definite', () => {
    it('Error(string) data → ContractReverted naming the decoded error; nothing was sent', async () => {
      const { err, sends } = await viemLocalEstimateError({
        code: -32000,
        message: 'execution reverted',
        data: ERROR_STRING_REVERT,
      })
      expect(sends).toBe(0)
      const out = classifyError(err)
      expect(out).toBeInstanceOf(ContractReverted)
      expect(out.shortMessage).toBe('Contract reverted with Error(<string, 4 chars>).')
      expect(isDefiniteSendRefusal(err)).toBe(true)
    })

    it('InvalidSchema data → SchemaMismatch, definite', async () => {
      const { err, sends } = await viemLocalEstimateError({
        code: -32000,
        message: 'execution reverted',
        data: INVALID_SCHEMA,
      })
      expect(sends).toBe(0)
      expect(classifyError(err)).toBeInstanceOf(SchemaMismatchError)
      expect(isDefiniteSendRefusal(err)).toBe(true)
    })

    it('a local account whose eth_sendRawTransaction itself reverts stays not-definite', async () => {
      const { err, sends } = await viemLocalEstimateError(undefined, {
        code: -32000,
        message: 'execution reverted',
        data: ERROR_STRING_REVERT,
      })
      expect(sends).toBe(1)
      expect(classifyError(err).code).toBe('RpcError')
      expect(isDefiniteSendRefusal(err)).toBe(false)
    })

    it('no revert data → stays RpcError (text alone is not decoded)', async () => {
      const { err, sends } = await viemLocalEstimateError({
        code: -32000,
        message: 'execution reverted',
      })
      expect(sends).toBe(0)
      expect(classifyError(err).code).toBe('RpcError')
    })
  })
})

describe('Geth -32000 over the real http() transport (RpcRequestError carries the data)', () => {
  const INVALID_SCHEMA = toFunctionSelector('InvalidSchema()')
  /** A viem public client whose node answers every JSON-RPC call with `error`. */
  const nodeAnswering = (error: { code: number; message: string; data?: string }) =>
    createPublicClient({
      chain: sepolia,
      transport: http('http://127.0.0.1:1', {
        retryCount: 0,
        fetchFn: async (_url, init) => {
          const { id } = JSON.parse(String(init?.body)) as { id: number }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id, error }), {
            headers: { 'content-type': 'application/json' },
          })
        },
      }),
    })
  const geth = { code: -32000, message: 'execution reverted', data: INVALID_SCHEMA }

  it('eth_estimateGas (EstimateGasExecutionError) → SchemaMismatch, definite', async () => {
    const err = await nodeAnswering(geth)
      .estimateGas({ account: ACCOUNT, to: ACCOUNT, data: '0x' })
      .catch((e: unknown) => e)
    expect((err as BaseError).walk((e) => e instanceof RpcRequestError)).toBeInstanceOf(
      RpcRequestError,
    )
    expect(classifyError(err)).toBeInstanceOf(SchemaMismatchError)
    expect(isDefiniteSendRefusal(err)).toBe(true)
  })

  it('eth_call (CallExecutionError) → SchemaMismatch, definite', async () => {
    const err = await nodeAnswering(geth)
      .call({ account: ACCOUNT, to: ACCOUNT, data: '0x' })
      .catch((e: unknown) => e)
    expect((err as BaseError).walk((e) => e instanceof CallExecutionError)).toBeInstanceOf(
      CallExecutionError,
    )
    expect(classifyError(err)).toBeInstanceOf(SchemaMismatchError)
    expect(isDefiniteSendRefusal(err)).toBe(true)
  })

  it('eth_sendTransaction over http → RpcError, not definite', async () => {
    const wallet = createWalletClient({
      chain: sepolia,
      account: ACCOUNT,
      transport: http('http://127.0.0.1:1', {
        retryCount: 0,
        fetchFn: async (_url, init) => {
          const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string }
          const body =
            method === 'eth_chainId'
              ? { jsonrpc: '2.0', id, result: '0xaa36a7' }
              : method === 'eth_sendTransaction'
                ? { jsonrpc: '2.0', id, error: geth }
                : { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } }
          return new Response(JSON.stringify(body), {
            headers: { 'content-type': 'application/json' },
          })
        },
      }),
    })
    const err = await wallet
      .writeContract({
        address: '0xC2679fBD37d54388Ce493F1DB75320D236e1815e',
        abi: easAbi,
        functionName: 'multiAttest',
        args: [[]],
      })
      .catch((e: unknown) => e)
    expect(classifyError(err).code).toBe('RpcError')
    expect(isDefiniteSendRefusal(err)).toBe(false)
  })
})
