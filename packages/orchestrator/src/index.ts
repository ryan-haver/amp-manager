export {
  AdapterRegistry,
  type AdapterResolutionHint,
  type AdapterResolution,
  type AdapterResolutionEvidence,
} from "./adapter-registry.js";

export {
  ActionLedger,
  type ActionHistoryFilter,
  type RecordActionInput,
  type RollbackActionOptions,
  type RollbackActionResult,
} from "./action-ledger.js";

export {
  DeploymentPipeline,
  type DeploymentPipelineDeps,
  type DeploymentPipelineRunOptions,
} from "./deployment-pipeline.js";

export {
  BinarySearchTester,
  type BinarySearchTesterDeps,
  type BisectModsOptions,
  type BisectModsResult,
  type CrossVersionCheckOptions,
  type CrossVersionCheckResult,
  type CrossVersionMatrixEntry,
} from "./binary-search-tester.js";

export type {
  ActionHistoryEntry,
  ActionStatus,
  ActionType,
  AmpInstance,
  ConflictReport,
  ConflictResolutionPolicy,
  ConflictResolutionResult,
  DeltaSyncPlan,
  DeltaSyncResult,
  DeploymentPipelineResult,
  DeploymentPipelineStep,
  GameFamilyId,
  IGameAdapter,
  McpToolResponse,
  SaveBackupManifest,
  ServerHealthProbeResult,
  ServerProfile,
} from "@amp-manager/types";

import { typesMod } from "./workspace-loader.js";

export const { createMcpResponse } = typesMod;
export { RemoteDeployment, remoteDirectory, acquireInstanceLock, type RemoteRecoverOptions, type RemoteRecoveryResult, type RemoteRecoveryJournal } from "./remote-deployment.js";
export { LOCAL_DEPLOYMENT_KIND, isLocalDeploymentAction, type LocalDeploymentRecoverOptions, type DeploymentRecoveryResult, type LocalDeploymentJournal, type LocalRecoverySnapshot } from "./deployment-pipeline.js";
export { STAGING_EXCLUDES, isBlockingConflict } from "./deployment-shared.js";
export { AmpRuntimeBisector, type RuntimeBisectOptions } from "./runtime-bisector.js";
export { profileProbeOptions, ampEntryState, waitForAmpState, waitForHealth, stopAndWait } from "./amp-lifecycle.js";

export { AcceptanceRunner, type AcceptanceReport, type AcceptanceRunnerOptions } from "./acceptance-runner.js";
export { inspectPendingAcceptance, type PendingAcceptance } from "./acceptance-inspection.js";
export { pruneRemoteRecovery } from "./remote-retention.js";
