/**
 * `@efs/sdk/chain` subpath entry — the per-chain deployments registry (ADR-0005).
 * Thin barrel: re-exports the curated chain surface from `./deployments.js`.
 */

export {
  deployments,
  resolveDeployment,
  assertDeploymentIntegrity,
  assertSchemaIntegrity,
  verifyDeployment,
  type DeploymentsMap,
  type EfsDeployment,
  type EfsContracts,
  type EfsSchemaUIDs,
} from './deployments.js'

export {
  feeModelOf,
  fixedFeeFields,
  FIXED_FEE_CHAIN_IDS,
  HUMANODE_CHAIN_ID,
  HUMANODE_TESTNET5_CHAIN_ID,
  isFixedFeeChain,
  type EfsFeeModel,
  type FeeBlockReader,
} from './fees.js'
