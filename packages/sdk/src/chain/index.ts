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
  GAS_POLICIES,
  MAX_POLICY_ESTIMATE,
  fitsPolicyHeadroom,
  resolveGasPolicy,
  type EfsGasPolicy,
} from './gas-policy.js'
