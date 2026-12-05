/**
 * Tests for the migrateLegacyRunReports one-off ops script.
 *
 * The script's pure / injectable units are exercised against a real
 * temp-dir legacy tree and a real DiskRunArtifactStore — no Mongo, no
 * live data. The Mongo lookups are supplied as fakes via `MigrateDeps`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DiskRunArtifactStore } from '@server/infrastructure/runArtifacts/index.js'
import type { RunArtifactsLookupProjection } from '@server/domain/testRuns/runRepository.js'
import {
  discoverLegacyRunDirs,
  migrateLegacyRun,
  parseLegacyRunDir,
  type LegacyRunDir,
  type MigrateDeps,
} from '@server/scripts/migrateLegacyRunReports.js'

// Id-shaped tokens — runArtifactKey validates every ref segment as
// hex + hyphens, so the fakes must use real UUID-shaped values.
const ORG_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const WORKSPACE_ID = 'e593b467-64de-4362-9627-fde53c662a8e'
const APPLICATION_ID = 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f'
const VARIANT_ID = '41de9382-388f-48ca-af3e-b27b922572d3'
const RUN_ID = '82e59270-e8cd-4d87-9791-ebad70d36e20'
const SLUG = '6f1c2d3e-d2b748bc' // <orgId8>-<appId8>

/** Build a legacy run tree under `reposRoot`:
 *   repos/<slug>/runs/<variantId>/<runId>/{html-report,test-results}/...
 */
async function seedLegacyRun(
  reposRoot: string,
  slug: string,
  variantId: string,
  runId: string,
): Promise<void> {
  const runDir = path.join(reposRoot, slug, 'runs', variantId, runId)
  await fsp.mkdir(path.join(runDir, 'html-report'), { recursive: true })
  await fsp.writeFile(
    path.join(runDir, 'html-report', 'index.html'),
    '<html>legacy report</html>',
  )
  await fsp.mkdir(path.join(runDir, 'test-results'), { recursive: true })
  await fsp.writeFile(
    path.join(runDir, 'test-results', 'result.txt'),
    'legacy result',
  )
}

/** Real disk-backed implementation of `listArtifactSubdirs`. */
async function listArtifactSubdirsOnDisk(absPath: string): Promise<string[]> {
  const present: string[] = []
  for (const sub of ['html-report', 'test-results', 'traces']) {
    try {
      const st = await fsp.stat(path.join(absPath, sub))
      if (st.isDirectory()) present.push(sub)
    } catch {
      /* absent */
    }
  }
  return present
}

describe('migrateLegacyRunReports', () => {
  let reposRoot: string
  let storeDir: string
  let store: DiskRunArtifactStore

  beforeEach(async () => {
    reposRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mlrr-repos-'))
    storeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mlrr-store-'))
    store = new DiskRunArtifactStore(storeDir)
  })

  afterEach(async () => {
    await fsp.rm(reposRoot, { recursive: true, force: true })
    await fsp.rm(storeDir, { recursive: true, force: true })
  })

  describe('parseLegacyRunDir', () => {
    it('reads slug / variant / runId from the three legacy path levels', () => {
      const legacy = parseLegacyRunDir(reposRoot, SLUG, VARIANT_ID, RUN_ID)
      expect(legacy.slug).toBe(SLUG)
      expect(legacy.variantDir).toBe(VARIANT_ID)
      expect(legacy.runId).toBe(RUN_ID)
      expect(legacy.absPath).toBe(
        path.join(reposRoot, SLUG, 'runs', VARIANT_ID, RUN_ID),
      )
    })
  })

  describe('discoverLegacyRunDirs', () => {
    it('finds every run dir nested under repos/<slug>/runs/<variantId>/', async () => {
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, RUN_ID)
      const other = '00000000-1111-4222-8333-444444444444'
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, other)

      const dirs = await discoverLegacyRunDirs(reposRoot)
      expect(dirs.map((d) => d.runId).sort()).toEqual([other, RUN_ID].sort())
      for (const d of dirs) {
        expect(d.slug).toBe(SLUG)
        expect(d.variantDir).toBe(VARIANT_ID)
      }
    })

    it('returns empty when the repos root does not exist', async () => {
      const dirs = await discoverLegacyRunDirs(
        path.join(reposRoot, 'does-not-exist'),
      )
      expect(dirs).toEqual([])
    })

    it('skips a repo with no runs/ directory', async () => {
      await fsp.mkdir(path.join(reposRoot, SLUG, '.git'), { recursive: true })
      const dirs = await discoverLegacyRunDirs(reposRoot)
      expect(dirs).toEqual([])
    })
  })

  describe('migrateLegacyRun', () => {
    const okLookupRun = async (
      runId: string,
    ): Promise<RunArtifactsLookupProjection | null> =>
      runId === RUN_ID
        ? {
            applicationId: APPLICATION_ID,
            variantId: VARIANT_ID,
            workspaceId: WORKSPACE_ID,
          }
        : null

    const okLookupOrgId = async (workspaceId: string): Promise<string | null> =>
      workspaceId === WORKSPACE_ID ? ORG_ID : null

    function deps(over: Partial<MigrateDeps> = {}): MigrateDeps {
      return {
        store,
        lookupRun: okLookupRun,
        lookupOrgId: okLookupOrgId,
        listArtifactSubdirs: listArtifactSubdirsOnDisk,
        dryRun: false,
        ...over,
      }
    }

    function legacyRef(runId = RUN_ID): LegacyRunDir {
      return parseLegacyRunDir(reposRoot, SLUG, VARIANT_ID, runId)
    }

    it('resolves a RunArtifactRef from Mongo and copies the artifact tree', async () => {
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, RUN_ID)

      const outcome = await migrateLegacyRun(legacyRef(), deps())

      expect(outcome.kind).toBe('migrated')
      if (outcome.kind !== 'migrated') throw new Error('unreachable')
      expect(outcome.ref).toEqual({
        orgId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        applicationId: APPLICATION_ID,
        variantId: VARIANT_ID,
        runId: RUN_ID,
      })
      expect(outcome.subdirs.sort()).toEqual(['html-report', 'test-results'])

      // The artifact landed in the store under the orgId-led key.
      const head = await store.head(outcome.ref, 'html-report/index.html')
      expect(head.exists).toBe(true)
      const results = await store.head(outcome.ref, 'test-results/result.txt')
      expect(results.exists).toBe(true)
    })

    it('is idempotent — re-running cleanly overwrites, never duplicates', async () => {
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, RUN_ID)

      const first = await migrateLegacyRun(legacyRef(), deps())
      expect(first.kind).toBe('migrated')
      const second = await migrateLegacyRun(legacyRef(), deps())
      expect(second.kind).toBe('migrated')
      if (second.kind !== 'migrated') throw new Error('unreachable')

      const head = await store.head(second.ref, 'html-report/index.html')
      expect(head.exists).toBe(true)
      // Content is the legacy source verbatim after a second pass.
      const stream = await store.openReadStream(
        second.ref,
        'html-report/index.html',
      )
      const chunks: Buffer[] = []
      for await (const c of stream) chunks.push(Buffer.from(c))
      expect(Buffer.concat(chunks).toString('utf8')).toBe(
        '<html>legacy report</html>',
      )
    })

    it('gracefully skips a run whose TestRun document is missing from Mongo', async () => {
      const missingRunId = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, missingRunId)

      const outcome = await migrateLegacyRun(legacyRef(missingRunId), deps())

      expect(outcome.kind).toBe('skipped')
      if (outcome.kind !== 'skipped') throw new Error('unreachable')
      expect(outcome.reason).toMatch(/not found in Mongo/i)
      // Nothing was written for the missing run.
      const ref = {
        orgId: ORG_ID,
        workspaceId: WORKSPACE_ID,
        applicationId: APPLICATION_ID,
        variantId: VARIANT_ID,
        runId: missingRunId,
      }
      expect((await store.head(ref, 'html-report/index.html')).exists).toBe(
        false,
      )
    })

    it('skips a run dir with no artifact subdirs on disk', async () => {
      await fsp.mkdir(legacyRef().absPath, { recursive: true })
      const outcome = await migrateLegacyRun(legacyRef(), deps())
      expect(outcome.kind).toBe('skipped')
      if (outcome.kind !== 'skipped') throw new Error('unreachable')
      expect(outcome.reason).toMatch(/no artifact subdirs/i)
    })

    it('skips when the workspace has no resolvable orgId', async () => {
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, RUN_ID)
      const outcome = await migrateLegacyRun(
        legacyRef(),
        deps({ lookupOrgId: async () => null }),
      )
      expect(outcome.kind).toBe('skipped')
      if (outcome.kind !== 'skipped') throw new Error('unreachable')
      expect(outcome.reason).toMatch(/orgId/i)
    })

    it('dry-run resolves the ref but writes nothing to the store', async () => {
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, RUN_ID)

      const outcome = await migrateLegacyRun(
        legacyRef(),
        deps({ dryRun: true }),
      )

      expect(outcome.kind).toBe('migrated')
      if (outcome.kind !== 'migrated') throw new Error('unreachable')
      // Ref resolved, but the store stayed empty.
      const head = await store.head(outcome.ref, 'html-report/index.html')
      expect(head.exists).toBe(false)
    })

    it('reports a failure (not a throw) when an unexpected error occurs', async () => {
      await seedLegacyRun(reposRoot, SLUG, VARIANT_ID, RUN_ID)
      const outcome = await migrateLegacyRun(
        legacyRef(),
        deps({
          lookupRun: async () => {
            throw new Error('mongo exploded')
          },
        }),
      )
      expect(outcome.kind).toBe('failed')
      if (outcome.kind !== 'failed') throw new Error('unreachable')
      expect(outcome.error).toMatch(/mongo exploded/)
    })
  })
})
