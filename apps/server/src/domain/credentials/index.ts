/**
 * Public surface of the credentials domain module.
 *
 * This module owns the per-variant AUT sign-in identities stored on the
 * `TestData` Mongoose document. It was once the three-tier test-data
 * repository; the shared-set + embedded-row tiers were retired (a
 * test's data now lives in the unified `TestDataSet` collection) and
 * the file-cell upload stack moved to `domain/testDataSets`, leaving
 * this module credentials-only.
 *
 * What remains:
 *   - `getCredentials` — the variant's sign-in steps for the run manifest.
 *   - `getCredentialSecretValues` — those steps' secrets, for masking text
 *     that leaves OttoTester. `credentialSecretValues` takes the same
 *     secrets from logins already read, such as the ones
 *     `getCredentialsEachRead` could decrypt.
 *   - `InputRowSnapshot` — the frozen input-row provenance type.
 *   - `copyCredentialsToVariant` — an import of Test Data copying another
 *     variant's credentials for the roles this one lacks. It is a plan
 *     (`planLoginCopy`) and an apply (`applyLoginCopy`), which an import
 *     of tests calls apart, to save the added logins' ids first.
 *     `findLoginNamesByIds` and `removeLogins` take added logins back.
 *   - `findCredentialByRole` / `persistDiscoveredCredentialLoginUrl` are
 *     imported directly from the repository by the MCP sign-in tools.
 */
export {
  getCredentials,
  getCredentialSecretValues,
  maskSecretValues,
  credentialSecretValues,
  getCredentialsEachRead,
  copyCredentialsToVariant,
  storedLoginsOf,
  planLoginCopy,
  applyLoginCopy,
  findLoginNamesByIds,
  removeLogins,
  type LoginCopyInput,
  type LoginCopyPlan,
  type CredentialCopy,
  type CopyCredentialsInput,
  type InputRowSnapshot,
} from './credentialsRepository.js'
