export {
  CredentialVault,
  type CredentialEnvelope,
  type CredentialVaultOptions,
  type SavedServerSummary,
  type StoredCredential,
} from "./credentials.js";

export {
  ProfileManager,
  type ProfileManagerOptions,
  type ProfileStoreDocument,
} from "./profiles.js";

export {
  AmpFileManagerTransport,
  DeltaSyncEngine,
  LocalFilesystemTransport,
  computeFileSha256,
  isExcludedPath,
  normalizeRelativePath,
  type AmpDirectoryInventory,
  type AmpFileManagerClientLike,
  type AmpFileManagerTransportOptions,
  type DeltaSyncOptions,
  type RemoteSyncTransport,
  type SyncFileMetadata,
} from "./delta-sync.js";

export {
  SaveBackupManager,
  assertRestoreTarget,
  type BackupIntegrityReport,
  type CreateBackupOptions,
  type RestoreBackupOptions,
  type RestoreBackupResult,
  type RetentionPolicyResult,
} from "./save-manager.js";

export {
  ConfigEngine,
  type ConfigSchemaInput,
  type ConfigSchemaRule,
} from "./config-engine.js";

export type {
  ConfigFormat,
  ConfigValidationIssue,
  ConfigValidationReport,
  DeltaSyncPlan,
  DeltaSyncResult,
  GameFamilyId,
  SaveBackupManifest,
  ServerProfile,
} from "@amp-manager/types";
export { safeRelativePath, assertSafeTarget, canonicalLocalPath, assertDisjointLocalPaths, atomicWriteFile, acquireOperationLock, replaceDirectory, assertSafeObject } from "./safety.js";
export { hashQuarantineEntry, restoreQuarantineJournal, type QuarantineMove } from "./quarantine-recovery.js";

export { withOperationContext, withPathOperation, acquireInstanceOperation, operationStateDir, operationToken } from "./operation-coordinator.js";
export { profilePreflight, assertProfilePreflight, controllerEndpoint, remoteWorkingBudget, remotePathsOverlap, assertRconSecretEnvName, type PreflightOptions, type PreflightCheck } from "./profile-preflight.js";
export { boundedFetch } from "@amp-manager/amp-client";
export { installedWorkshopTime, workshopTime, workshopUpdates, type WorkshopUpdate } from "./workshop-updates.js";
export { compareModVersions, usableModVersion } from "./mod-version.js";
export { readBoundedText, stripBom } from "./bounded-text.js";
export { acquireRecoveryPinsLock, pinRecovery, recoveryIsPinned, recoveryOwnerIsPinned, releaseRecoveryAction, registerRecoveryArtifact, assertDiskCapacity, pruneRecoveryArtifacts, type RecoveryArtifact } from "./recovery-storage.js";
export { createDuplicateLookup, quarantineEntries, rollbackQuarantineSession, isQuarantineError, QuarantineError, QUARANTINE_MANIFEST_FILENAME, type QuarantineRequest, type QuarantineOptions, type QuarantinedEntry, type QuarantineResult, type QuarantineManifest, type QuarantineRollbackResult } from "./quarantine.js";
export { syncRecoveryPins, unregisterRecoveryArtifact, type RecoveryPinEntry, type RecoveryPrunePlanItem, type RecoveryPruneReport } from "./recovery-storage.js";
export { openZipArchive, tryOpenZipArchive, listZipEntryNames, isZipReadError, ZipReadError, ZIP_MAX_ENTRIES, ZIP_MAX_CENTRAL_DIRECTORY_BYTES, ZIP_MAX_ENTRY_BYTES, type ZipArchive, type ZipEntryInfo, type ZipFailureReason, type ZipOpenResult, type ZipReadEntryOptions, type ZipReaderLimits } from "./zip-reader.js";
