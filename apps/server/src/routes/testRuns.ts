import { Router } from 'express'
import * as runRepo from '@server/domain/testRuns/runRepository.js'
import { testRunLogRepo } from '@server/domain/testRuns/runLogRepository.js'
import type { LogLevel } from '@server/domain/testRuns/runLogRepository.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { toCustomerRun } from '@server/application/runs/customerRunView.js'
import { withTestRefsByName } from '@server/application/runs/runLogLinks.js'
import { resolveMaxTestCasesHardCap } from '@server/application/budgets/resolver.js'
import { getRunningTestsInWorkspaces } from '@server/application/pipeline/orchestrator.js'
import { firstNonFieldKey, NON_FIELD_KEY_MESSAGE } from '@server/db/scoped.js'

const router = Router({ mergeParams: true })

/**
 * The ceilings a run is subject to.
 *
 * Readable by any workspace member, which is the point: the Create
 * Tests dialog is used by ordinary members, and `/admin/app-settings`
 * — where every other resolved limit is served — is superadmin-gated.
 *
 * **Registered above `/:id` on purpose.** Express matches in order, so
 * below it this path is read as a run whose id is "limits" and answers
 * 404. Moving it still compiles and still type-checks; it only breaks
 * when someone calls it, which is why a test pins the order.
 */
router.get('/limits', (_req, res) => {
  res.json({ maxTestCasesPerRun: resolveMaxTestCasesHardCap() })
})

/**
 * The ids of this workspace's runs that are still going.
 *
 * The Runs page reattaches to the first one, so it must never see another
 * workspace's run. The list it used before answered for every workspace in
 * the caller's organizations, and the page then showed a run from the
 * workspace the user had just left. Scoping it here, behind the membership
 * check this router is mounted with, means the rule lives on the server and
 * no page has to filter.
 *
 * Read from memory: a finished run is no longer listed, and the paged list
 * above has it instead. Registered above `/:id` for the same reason as
 * `/limits`.
 */
router.get('/active', (req, res) => {
  res.json({ runs: getRunningTestsInWorkspaces(new Set([req.workspaceId as string])) })
})

// Get all test runs (with pagination)
router.get('/', async (req, res) => {
  try {
    const page = parseInt(req.query.page as string) || 1
    const limit = parseInt(req.query.limit as string) || 20
    const skip = (page - 1) * limit

    const { runs, total } = await runRepo.listByWorkspacePage({
      workspaceId: req.workspaceId as string,
      skip,
      limit,
    })

    res.json({
      // Customers never see the raw per-run cent cost.
      runs: runs.map(toCustomerRun),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test runs' })
  }
})

// Get single test run
router.get('/:id', async (req, res) => {
  try {
    const run = await runRepo.findOneByIdInWorkspace(req.params.id as string, req.workspaceId as string)
    if (!run) {
      return res.status(404).json({ error: 'Test run not found' })
    }
    res.json(toCustomerRun(run))
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test run' })
  }
})

// Get paginated logs for a test run (testRunLogs collection)
router.get('/:id/logs', async (req, res) => {
  try {
    const { id } = req.params
    // Verify the run belongs to this workspace before exposing its logs.
    const exists = await runRepo.existsByIdInWorkspace(id as string, req.workspaceId as string)
    if (!exists) return res.status(404).json({ error: 'Test run not found' })
    const offset = parseInt((req.query.offset as string) || '0', 10) || 0
    const limit = Math.min(parseInt((req.query.limit as string) || '500', 10) || 500, 5000)
    const level = req.query.level as LogLevel | undefined
    const [logs, total] = await Promise.all([
      testRunLogRepo.getByRun(id as string, { offset, limit, level }),
      testRunLogRepo.countByRun(id as string, level),
    ])
    res.json({ logs: await withTestRefsByName(logs, id as string, req.workspaceId as string), total, offset, limit })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch run logs' })
  }
})

// Runs are created only by the server, when one is started. A create route
// that saved its body let a caller pick a run's id and every field on it,
// its variant and run token included, and nothing called it.

// Update a run's status: the run screen marks a run that failed to start,
// or that it canceled. Only `status` is saved; the screen sends the whole
// run back, so every other field is ignored (see the repository).
router.put('/:id', requireWorkspacePermission('testRuns.write'), async (req, res) => {
  try {
    if (firstNonFieldKey(req.body)) return res.status(400).json({ error: NON_FIELD_KEY_MESSAGE })
    const result = await runRepo.updateOneByIdInWorkspace(
      req.params.id as string,
      req.workspaceId as string,
      { status: (req.body as { status?: unknown } | undefined)?.status },
    )
    if (result.kind === 'invalid') {
      return res.status(400).json({ error: "A run's status can only be set to failed or cancelled." })
    }
    if (result.kind === 'not_found') {
      return res.status(404).json({ error: 'Test run not found' })
    }
    if (result.kind === 'finished') {
      return res.status(409).json({ error: 'This run has already ended, so its status cannot be changed' })
    }
    res.json(toCustomerRun(result.run))
  } catch (error) {
    res.status(500).json({ error: 'Failed to update test run' })
  }
})

// Replace a run's tag map — the post-hoc tag editor.
// `testRuns.write` since editing tags is a mutation. The repository
// normalizes the map (trim, lowercase keys, drop empties) before the
// write; returns the updated run so the editor can render it back.
router.patch('/:id/tags', requireWorkspacePermission('testRuns.write'), async (req, res) => {
  try {
    const body = req.body as { tags?: unknown }
    if (typeof body?.tags !== 'object' || body.tags === null || Array.isArray(body.tags)) {
      return res.status(400).json({ error: 'tags must be an object map of string to string' })
    }
    const tagsInput = body.tags as Record<string, unknown>
    // Reject a non-empty key that isn't storable before it reaches the
    // Mongo `$set` — a `.` or leading `$` would otherwise 500. Empty
    // keys (a blank editor row) are dropped silently by normalizeTags.
    for (const rawKey of Object.keys(tagsInput)) {
      const key = rawKey.trim().toLowerCase()
      if (key && !runRepo.isValidTagKey(key)) {
        return res.status(400).json({
          error: `Invalid tag key '${rawKey}' — use lowercase letters, digits, '-' and '_', starting with a letter or digit`,
        })
      }
    }
    const run = await runRepo.setRunTags(
      req.params.id as string,
      req.workspaceId as string,
      tagsInput,
    )
    if (!run) {
      return res.status(404).json({ error: 'Test run not found' })
    }
    res.json(toCustomerRun(run))
  } catch (error) {
    res.status(500).json({ error: 'Failed to update run tags' })
  }
})

// Delete test run
router.delete('/:id', requireWorkspacePermission('testRuns.write'), async (req, res) => {
  try {
    const run = await runRepo.deleteOneByIdInWorkspace(
      req.params.id as string,
      req.workspaceId as string,
    )
    if (!run) {
      return res.status(404).json({ error: 'Test run not found' })
    }
    await testRunLogRepo.deleteByRun(req.params.id as string)
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete test run' })
  }
})

// Get runs by application
router.get('/by-app/:appId', async (req, res) => {
  try {
    const runs = await runRepo.listByApplicationInWorkspace({
      applicationId: req.params.appId as string,
      workspaceId: req.workspaceId as string,
      limit: 50,
    })
    res.json(runs.map(toCustomerRun))
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch test runs' })
  }
})

export default router
