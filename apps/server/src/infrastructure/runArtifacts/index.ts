/**
 * runArtifacts — storage abstraction for run artifacts.
 *
 * Public surface of the module. Callers import from here, never from
 * the individual files.
 */
export type {
  RunArtifactRef,
  RunArtifactStat,
  RunArtifactStore,
} from './runArtifactStore.js'
export { DiskRunArtifactStore } from './diskRunArtifactStore.js'
export { S3RunArtifactStore } from './s3RunArtifactStore.js'
export {
  getRunArtifactDiskFolder,
  getRunArtifactStore,
  resetRunArtifactStoreForTests,
} from './storeFactory.js'
export { DATA_ROWS_DIR, dataRowReportDir, reportFileRelPath, uploadRunArtifacts } from './uploadRunArtifacts.js'
export {
  deletedRunAnswer,
  deletedRunPage,
  runAgeDays,
  type DeletedRunAnswer,
} from './deletedRunPage.js'
export {
  runArtifactContentType,
  runArtifactObjectKey,
  runArtifactPrefix,
} from './runArtifactKey.js'

// Shared Data Set file cells. Sibling store
// in the same module — file cells live in the same bucket as run
// artifacts but with a parallel `sharedSets/…` key prefix.
export type {
  SharedSetFileStat,
  SharedSetFileStore,
  StoredSharedSetFile,
} from './sharedSetFileStore.js'
export { S3SharedSetFileStore } from './sharedSetFileStore.js'
export { DiskSharedSetFileStore } from './diskSharedSetFileStore.js'
export {
  getSharedSetFileStore,
  resetSharedSetFileStoreForTests,
} from './sharedSetFileStoreFactory.js'
export {
  sharedSetFileKey,
  assertSafeSha256Hex,
} from './sharedSetFileKey.js'
