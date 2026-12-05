/**
 * Public surface of the testDataSets domain module.
 *
 * The module owns the TestDataSet Mongoose model — the unified
 * test-data matrix that replaces the four-mode Shared Data Set.
 * Routes / services / agents / the row-pick service all
 * go through this barrel; nothing else imports the model directly.
 *
 * The `ITestDataSet` interface IS re-exported because callers
 * need it to type their variables; the model class object
 * itself stays hidden.
 *
 * See `docs/help/...` for the vocabulary lock and the
 * public-surface conventions.
 */

export {
  // Lifecycle + read primitives
  createTestDataSet,
  findById,
  secretValuesOf,
  listForWorkspace,
  // A Create Tests run's picked Sets
  findIdsInVariant,
  findPickedSetsForRun,
  listSetIdsForWorkspace,
  deleteTestDataSet,
  // Copies on another variant: an import of Test Data, and the lookup a
  // test uses to read its own variant's copy.
  listOwnSetsForVariant,
  copySetToVariant,
  findCopyOf,
  findCopyOfOriginal,
  // Sets made from a form schema
  findFormSetsInVariant,
  updateFromFormSchema,
  formSchemaSummaryOf,
  isFormFieldIdPattern,
  FORM_FIELD_ID_PATTERNS,
  // Sets of rows a form should refuse
  findRefusedSetOf,
  replaceRefusedRows,
  // Unused-file cleanup: the claim the daily sweep and setFileCell
  // take turns through.
  claimUnusedFileForDelete,
  releaseFileDelete,
  listFilesBeingDeleted,
  setExists,
  // Matrix editor primitives
  addColumn,
  addRow,
  resetConsumed,
  renameSet,
  renameColumn,
  retypeColumn,
  setColumnDefault,
  setColumnFreshPerRun,
  clearColumnNeedsReview,
  deleteColumn,
  updateRowValues,
  deleteRow,
  setRowConsumed,
  updateRowVariationMeta,
  countConsumed,
  // CSV import primitives
  appendRowsBulk,
  replaceAllRows,
  mergeRowsByKey,
  // File cell primitives (reuse the file-cell upload pipeline)
  setFileCell,
  clearFileCell,
  resolveColumnId,
  // Row-pick service (wires the binding runtime)
  pickRow,
  claimRow,
  // Constants + helpers
  SYSTEM_CONSUMED_COLUMN,
  SYSTEM_CONSUMED_COLUMN_DEF,
  TEST_DATA_SET_COLUMN_TYPES,
  isSystemColumnName,
  isTestDataSetColumnType,
  // Types
  type ITestDataSet,
  type ITestDataSetColumn,
  type ITestDataSetRow,
  type TestDataSetColumnType,
  type TestDataSetSummary,
  type PickedTestDataSet,
  type CreateTestDataSetInput,
  type AddColumnInput,
  type AddRowInput,
  type BulkRowInput,
  type CopySetInput,
  type CopySetResult,
  type FormFieldIdPattern,
  type FormSchemaSummary,
  type ITestDataSetFormField,
  type ITestDataSetFormSchema,
  type UpdateFromFormSchemaInput,
} from './testDataSetRepository.js'

// Reading a form's JSON Schema into a Set: pure, nothing saved.
export {
  readFormSchemas,
  buildFormSet,
  planFormSchemaUpdate,
  alwaysRequiredCount,
  pageIdFor,
  madeUpValue,
  valueFitsType,
  MAX_FORM_SCHEMA_FILE_BYTES,
  type FormSchemaUpload,
  type ReadForm,
  type FormFieldPlan,
  type FormSchemaRefusal,
  type ReadFormSchemasResult,
  type FormUpdatePlan,
  type FormUpdateChanges,
} from './formSchemaImport.js'

// Rows a form should refuse, from a Set's form columns: pure.
export {
  planRefusedRows,
  reconcileRefusedRows,
  refusedRowChanges,
  refusalKey,
  maxRefusedRows,
  DEFAULT_MAX_REFUSED_ROWS,
  type RefusedRowsPlan,
  type RefusedRowPlan,
  type RefusalRule,
  type RowRefusal,
} from './refusedRows.js'

// Realistic sample values by field name, shared by every producer of a
// Set's values.
export { pickRealisticValue, realisticValueByName } from './realisticValues.js'

// CSV import normalization. The client posts already-
// parsed CSV rows; this helper enforces the conflict matrix.
export {
  normalizeCsvImport,
  coerceCell,
  type CsvUploadMode,
  type CsvImportInput,
  type CsvImportResult,
  type CsvImportSummary,
  type CsvImportSkip,
} from './csvImport.js'

// The one CSV builder for a Set: the Test Data page's download and an
// export's Set file, with their own rules as options.
export {
  buildSetCsv,
  csvColumns,
  csvEscape,
  PAGE_CSV,
  ROW_ID_COLUMN,
  type SetCsvOptions,
} from './csvExport.js'

// File-cell upload security stack + the persisted file-cell shapes
// (relocated here when the legacy embedded test-data model
// retired). `uploadFileCell` runs the size/extension/MIME/virus
// gates and writes the bytes; the unified file-cell route and the
// provision-time seed call it, then persist the returned ref via
// `setFileCell`. The `IFileRef` / `IFileCell` / `ISharedSetColumnDef`
// types are the shapes the runtime materializer maps against.
export {
  uploadFileCell,
  discardFilesIfSetDeleted,
  fileRefsOf,
  type UploadFileCellInput,
  type UploadFileCellResult,
  type UploadFileCellDeps,
  type IFileRef,
  type IFileCell,
  type ISharedSetColumnDef,
} from './fileCell.js'
