/**
 * /api/admin/bi-pickers — admin-tier list endpoints feeding the
 * Analytics FilterBar cascade.
 *
 * The dashboard's chart endpoints (`/api/admin/bi/charts/*`) take a
 * filter; this router supplies the dropdown options the filter is
 * built from. Single trust boundary — every handler is behind
 * `requireSession` + `requireSuperadmin` via the route group mount
 * in `index.ts`.
 *
 * Why a sibling router rather than appending to `routes/bi.ts`:
 * `routes/admin/` groups by trust boundary (see CLAUDE.md
 * §"routes/admin/ — trust-boundary grouping"), and these endpoints
 * exist ONLY on the admin tier. The chart routes still need a
 * workspace-scoped wrapper in their future per-customer mount; the
 * picker endpoints don't — workspace-scoped users have `useAppContext`
 * already.
 *
 * Endpoints (all GET, JSON):
 *
 *   GET /workspaces?orgId=...                  → list workspaces in an org
 *   GET /applications?workspaceId=...          → list apps in a workspace
 *                or ?orgId=...                  → list apps across an org
 *   GET /variants?applicationId=...            → list variants for an app
 *   GET /test-cases?variantId=...&q=substring  → typeahead test cases (≤50)
 *   GET /runs?<scope>&from=&to=&sinceDays=&limit=  → recent runs for the Run picker
 *
 * All responses are projected to `{id, name, ...minimal-display-fields}`
 * — the FilterBar only needs identity + label. Full docs would balloon
 * the payload (Application carries templates[], Variant carries scan
 * results) and force the picker queries to re-fetch on every keystroke.
 */
import { Router } from 'express'
import {
  listWorkspacesInOrgs,
} from '@server/domain/workspaces/workspaceRepository.js'
import { Application } from '@server/db/models/Application.js'
import { Variant } from '@server/db/models/Variant.js'
import { TestCase } from '@server/db/models/TestCase.js'
import {
  getRecentRunsForPicker,
  getDistinctModelsForPicker,
  decodeRunType,
  RUN_AGENTS,
} from '@server/application/bi/index.js'

const router = Router()

interface PickerRow {
  id: string
  name: string
}

interface WorkspacePickerRow extends PickerRow {
  orgId: string
}

interface ApplicationPickerRow extends PickerRow {
  workspaceId: string
}

interface VariantPickerRow extends PickerRow {
  applicationId: string
  baseUrl?: string
}

interface TestCasePickerRow extends PickerRow {
  variantId: string
}

// GET /workspaces?orgId=… — lists non-soft-deleted workspaces in the
// given org. Sorted by name for stable picker order.
router.get('/workspaces', async (req, res) => {
  try {
    const orgId = typeof req.query.orgId === 'string' ? req.query.orgId : ''
    if (!orgId) return res.status(400).json({ error: 'orgId required' })
    const workspaces = await listWorkspacesInOrgs([orgId])
    const rows: WorkspacePickerRow[] = workspaces
      .map(w => ({ id: w._id, name: w.name, orgId: w.orgId }))
      .sort((a, b) => a.name.localeCompare(b.name))
    res.json(rows)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list workspaces',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// GET /applications?workspaceId=… OR ?orgId=… — lists apps for one
// workspace, or across every workspace in an org. workspaceId wins
// when both are present (it's the narrower scope).
router.get('/applications', async (req, res) => {
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : ''
    const orgId = typeof req.query.orgId === 'string' ? req.query.orgId : ''
    if (!workspaceId && !orgId) {
      return res.status(400).json({ error: 'workspaceId or orgId required' })
    }
    // When both are present, validate the workspace belongs to the
    // org — a stale URL with a workspaceId from a different org than
    // the currently-selected orgId would otherwise leak cross-org
    // apps with the UI suggesting one org and the data coming from
    // another.
    let workspaceIds: string[]
    if (workspaceId && orgId) {
      const orgWorkspaces = await listWorkspacesInOrgs([orgId])
      const orgWorkspaceIds = orgWorkspaces.map(w => w._id)
      if (!orgWorkspaceIds.includes(workspaceId)) {
        return res.status(400).json({
          error: `workspaceId ${workspaceId} does not belong to orgId ${orgId}`,
        })
      }
      workspaceIds = [workspaceId]
    } else if (workspaceId) {
      workspaceIds = [workspaceId]
    } else {
      const workspaces = await listWorkspacesInOrgs([orgId])
      workspaceIds = workspaces.map(w => w._id)
    }
    if (workspaceIds.length === 0) {
      return res.json([])
    }
    const apps = await Application.find({ workspaceId: { $in: workspaceIds } })
      .select('_id name workspaceId')
      .sort({ name: 1 })
      .lean<Array<{ _id: string; name: string; workspaceId: string }>>()
    const rows: ApplicationPickerRow[] = apps.map(a => ({
      id: a._id,
      name: a.name,
      workspaceId: a.workspaceId,
    }))
    res.json(rows)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list applications',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// GET /variants?applicationId=… — lists every variant for the app.
// applicationId is required; variants are inexpensive enough that we
// don't need a workspace pre-filter (the app's workspaceId is already
// implied via the app row).
router.get('/variants', async (req, res) => {
  try {
    const applicationId = typeof req.query.applicationId === 'string' ? req.query.applicationId : ''
    if (!applicationId) return res.status(400).json({ error: 'applicationId required' })
    const variants = await Variant.find({ applicationId })
      .select('_id name applicationId baseUrl')
      .sort({ name: 1 })
      .lean<Array<{ _id: string; name: string; applicationId: string; baseUrl?: string }>>()
    const rows: VariantPickerRow[] = variants.map(v => ({
      id: v._id,
      name: v.name || v.baseUrl || v._id.slice(0, 8),
      applicationId: v.applicationId,
      baseUrl: v.baseUrl,
    }))
    res.json(rows)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list variants',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// GET /test-cases?variantId=…&q=substring — typeahead lookup. Returns
// up to 50 cases whose name matches the substring (case-insensitive).
// Empty `q` returns the first 50 alphabetically (so the dropdown
// shows reasonable defaults before the operator types).
const TEST_CASE_PICKER_LIMIT = 50

router.get('/test-cases', async (req, res) => {
  try {
    const variantId = typeof req.query.variantId === 'string' ? req.query.variantId : ''
    if (!variantId) return res.status(400).json({ error: 'variantId required' })
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    // Optional `id` resolver — when supplied, the chosen case is
    // pinned to the top of the response even when it sorts past the
    // 50-row alphabetical window. (Without this, a chosen testCase
    // whose name sorts past index 50 would show as an 8-char id
    // prefix in the FilterBar's "chosen label" lookup.)
    const pinnedId = typeof req.query.id === 'string' ? req.query.id : ''
    const filter: Record<string, unknown> = { variantId }
    if (q.length > 0) {
      // Escape regex metacharacters from operator input so a stray `.`
      // or `*` doesn't blow up the substring match into something
      // unintended. Case-insensitive substring is the standard
      // typeahead semantics.
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      filter.name = { $regex: escaped, $options: 'i' }
    }
    const [cases, pinned] = await Promise.all([
      TestCase.find(filter)
        .select('_id name variantId')
        .sort({ name: 1 })
        .limit(TEST_CASE_PICKER_LIMIT)
        .lean<Array<{ _id: string; name: string; variantId: string }>>(),
      pinnedId
        ? TestCase.find({ _id: pinnedId, variantId })
            .select('_id name variantId')
            .lean<Array<{ _id: string; name: string; variantId: string }>>()
        : Promise.resolve([] as Array<{ _id: string; name: string; variantId: string }>),
    ])
    const rows: TestCasePickerRow[] = []
    const seen = new Set<string>()
    for (const c of pinned) {
      rows.push({ id: c._id, name: c.name, variantId: c.variantId })
      seen.add(c._id)
    }
    for (const c of cases) {
      if (seen.has(c._id)) continue
      rows.push({ id: c._id, name: c.name, variantId: c.variantId })
    }
    res.json(rows)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list test cases',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// GET /runs?<scope>&from=&to=&sinceDays=&limit=
// — recent runs for the Analytics "Run" picker, newest-first,
// scoped by the active filter. The date window mirrors the BI chart
// routes' parsing (`routes/bi.ts` parseFilter): a custom `from`/`to`
// range wins over `sinceDays`, and `to` is normalized to end-of-day UTC
// so the inclusive upper bound matches the operator's chosen day — so
// the picker's window matches the charts'. Run id is per-run (not
// per-test-case), so the testCaseId filter doesn't apply here. Same
// trust boundary as the other pickers (requireSession +
// requireSuperadmin at the mount).
router.get('/runs', async (req, res) => {
  try {
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
    const int = (v: unknown): number | undefined =>
      typeof v === 'string' && /^\d+$/.test(v.trim()) ? parseInt(v.trim(), 10) : undefined

    // Custom from/to (ISO 8601). Unparseable values are dropped rather
    // than 500-ing the picker.
    let completedAfter: Date | undefined
    let completedBefore: Date | undefined
    if (typeof req.query.from === 'string') {
      const t = Date.parse(req.query.from)
      if (Number.isFinite(t)) completedAfter = new Date(t)
    }
    if (typeof req.query.to === 'string') {
      const t = Date.parse(req.query.to)
      if (Number.isFinite(t)) {
        const endOfDay = new Date(t)
        endOfDay.setUTCHours(23, 59, 59, 999)
        completedBefore = endOfDay
      }
    }
    // sinceDays is the preset shortcut — only honored when a custom
    // `from` wasn't set (the custom range wins), matching the charts.
    if (!completedAfter) {
      const sinceDays = int(req.query.sinceDays) ?? 30
      completedAfter = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000)
    }
    const limit = Math.min(int(req.query.limit) ?? 25, 100)

    const rows = await getRecentRunsForPicker({
      orgId: str(req.query.orgId),
      workspaceId: str(req.query.workspaceId),
      applicationId: str(req.query.applicationId),
      variantId: str(req.query.variantId),
      completedAfter,
      completedBefore,
      limit,
    })
    res.json(rows)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list runs',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

// GET /models?<scope>&from=&to=&sinceDays=&runType=&agent=
// — distinct model specs across the scoped runs, for the Analytics Model
// picker. Scoped by every active filter EXCEPT modelSpec itself
// (the input has no modelSpec), so the dropdown never traps to its own
// selection. Returns a plain string[] of specs, alphabetical.
router.get('/models', async (req, res) => {
  try {
    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
    const int = (v: unknown): number | undefined =>
      typeof v === 'string' && /^\d+$/.test(v.trim()) ? parseInt(v.trim(), 10) : undefined

    let completedAfter: Date | undefined
    let completedBefore: Date | undefined
    if (typeof req.query.from === 'string') {
      const t = Date.parse(req.query.from)
      if (Number.isFinite(t)) completedAfter = new Date(t)
    }
    if (typeof req.query.to === 'string') {
      const t = Date.parse(req.query.to)
      if (Number.isFinite(t)) {
        const endOfDay = new Date(t)
        endOfDay.setUTCHours(23, 59, 59, 999)
        completedBefore = endOfDay
      }
    }
    if (!completedAfter) {
      const sinceDays = int(req.query.sinceDays) ?? 30
      completedAfter = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000)
    }
    // Same URL contract the charts filter uses (decodeRunType / RUN_AGENTS).
    const rt = typeof req.query.runType === 'string' ? decodeRunType(req.query.runType) : {}
    const agent =
      typeof req.query.agent === 'string' && (RUN_AGENTS as readonly string[]).includes(req.query.agent)
        ? req.query.agent
        : undefined

    const specs = await getDistinctModelsForPicker({
      orgId: str(req.query.orgId),
      workspaceId: str(req.query.workspaceId),
      applicationId: str(req.query.applicationId),
      variantId: str(req.query.variantId),
      runType: rt.runType,
      isResume: rt.isResume,
      agent,
      completedAfter,
      completedBefore,
    })
    res.json(specs)
  } catch (err) {
    res.status(500).json({
      error: 'Failed to list models',
      message: err instanceof Error ? err.message : String(err),
    })
  }
})

export default router
