/**
 * /api/admin/observability — the Global Admin Observability page's data.
 *
 *   - `GET /` — which tracing tool traces go to, every tool's settings
 *     card (drawn from its adapter's settings list, with each field's
 *     source and never a secret's value), and the newest runs, each with
 *     its link into the tool that got its trace.
 *   - `PUT /tracing` — save the "Send traces to" choice and any tool's
 *     settings, and put them in use with no restart.
 *   - `POST /tracing/:tool/test-connection`, `POST /tracing/:tool/test-trace`
 *     — try a tool's card as it stands, saved or not. Save nothing.
 *
 * Lives in `routes/admin/` for its trust boundary: every request passes
 * `requireSession` + `requireSuperadmin`, applied on this router as the
 * scheduled-jobs router does, so the gate holds however it is mounted.
 * Install-wide, not per workspace: one server sends all its traces to
 * one tool.
 *
 * Saving, in order, under one lock so two saves cannot interleave:
 *   1. Read what is saved and lay the request over it (a secret left out
 *      is kept; an empty or null value is cleared, so the settings file
 *      applies again).
 *   2. Check every value against its tool's settings list, and check the
 *      chosen tool has its required settings.
 *   3. Build the new exporter (`prepareTracing`). Nothing is in use yet.
 *   4. Write, through `writeTracingSettings`, which encrypts secrets.
 *   5. Put it in use (`commitTracing`), which cannot fail, as soon as the
 *      write lands and before the audit row is recorded.
 * A failure at 1 to 4 changes nothing. Nothing can fail after the write,
 * so what is saved is what is in use, after a restart too.
 *
 * Every failure answers with a fixed message, never an error's own text,
 * so a submitted secret cannot come back in a reply. Every save is
 * recorded in the Audit Log with secrets masked.
 *
 * Nothing here names a tool. Tool ids, labels and settings come from the
 * observability module, which reads the adapter list.
 */
import { Router, type Request } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import {
  getTracingToolSummary,
  getTracingSettingsView,
  tracingToolChoices,
  findTool,
  readToolSettings,
  getSavedTracingLayer,
  checkSettingValue,
  checkChosenToolComplete,
  connectionMessage,
  testTraceMessage,
  prepareTracing,
  commitTracing,
  sendTestTrace,
  type TracingToolSummary,
  type TracingSettingsView,
  type TracingToolAdapter,
  type SavedTracingSettings,
} from '@server/infrastructure/observability/index.js'
import {
  readTracingSettings,
  writeTracingSettings,
  flattenTracingGroup,
  APP_SETTINGS_SINGLETON_ID,
  type SavedTracingGroup,
} from '@server/db/models/AppSettings.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'
import {
  getRecentRunsWithTraceLinks,
  type TracedRunRow,
} from '@server/application/bi/index.js'

/** How many runs the page lists, newest first. */
export const OBSERVABILITY_RUN_LIMIT = 50

/** The value of "Send traces to" that turns tracing off. */
const OFF = 'off'

export interface ObservabilityPayload {
  tracing: TracingToolSummary
  /** The setting that picks the tool, and the values it takes, so the
   * page can say how to turn tracing on without naming a tool itself. */
  setting: string
  choices: string[]
  /** "Send traces to" and every tool's card. */
  settings: TracingSettingsView
  runs: TracedRunRow[]
}

/** What a save or a test answers with. */
export interface TracingSaveReply {
  tracing: TracingToolSummary
  settings: TracingSettingsView
  message: string
}

const router = Router()

router.use(requireSession, requireSuperadmin)

router.get('/', async (_req, res) => {
  try {
    const payload: ObservabilityPayload = {
      tracing: getTracingToolSummary(),
      ...tracingToolChoices(),
      settings: getTracingSettingsView(),
      runs: await getRecentRunsWithTraceLinks(OBSERVABILITY_RUN_LIMIT),
    }
    res.json(payload)
  } catch (err) {
    console.error('[admin/observability] load failed:', err)
    res.status(500).json({ error: 'Could not load the Observability page. Try again in a moment.' })
  }
})

// ── Reading a request ─────────────────────────────────────────

const NOT_A_TOOL = "That isn't a tracing tool OttoTester knows. Nothing was saved."
const BAD_REQUEST = "That request couldn't be read. Nothing was saved."
const SAVE_FAILED = "Couldn't save, so nothing changed. Try again in a moment."

/** One tool's edits: setting name to a new value, or null (or '') to
 * clear it. A setting left out is kept. */
type ToolEdits = Record<string, string | null>

/** A tool's edits, checked against its settings list, or the message
 * saying why not. Values come back trimmed; '' becomes null. */
function readToolEdits(tool: TracingToolAdapter, raw: unknown): { ok: true; edits: ToolEdits } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, edits: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: BAD_REQUEST }
  const edits: ToolEdits = {}
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const setting = tool.settings.find((s) => s.name === name)
    if (!setting) return { ok: false, error: BAD_REQUEST }
    if (value === null) { edits[name] = null; continue }
    if (typeof value !== 'string') return { ok: false, error: BAD_REQUEST }
    const trimmed = value.trim()
    if (trimmed === '') { edits[name] = null; continue }
    const problem = checkSettingValue(tool, setting, trimmed)
    if (problem) return { ok: false, error: problem }
    edits[name] = trimmed
  }
  return { ok: true, edits }
}

/** `group` with `edits` laid over one tool's saved settings, each value
 * filed as a secret or not by the tool's settings list. */
function withEdits(group: SavedTracingGroup, tool: TracingToolAdapter, edits: ToolEdits): SavedTracingGroup {
  const entry = group.tools[tool.id] ?? { values: {}, secrets: {} }
  const values = { ...entry.values }
  const secrets = { ...entry.secrets }
  for (const [name, value] of Object.entries(edits)) {
    const secret = tool.settings.find((s) => s.name === name)?.secret
    const bucket = secret ? secrets : values
    if (value === null) delete bucket[name]
    else bucket[name] = value
  }
  return { ...group, tools: { ...group.tools, [tool.id]: { values, secrets } } }
}

/** The Audit Log's picture of a save: which fields changed, with every
 * secret masked. */
function auditPicture(group: SavedTracingGroup, changed: string[]): Record<string, unknown> {
  const tools: Record<string, Record<string, string>> = {}
  for (const [id, entry] of Object.entries(group.tools)) {
    tools[id] = { ...entry.values }
    for (const name of Object.keys(entry.secrets)) tools[id][name] = '[saved]'
  }
  return { tool: group.tool ?? null, tools, changed }
}

// One save at a time, in the order they arrive, so the setup in use
// always matches the values saved last.
let saveChain: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = saveChain.then(work, work)
  saveChain = run.catch(() => {})
  return run
}

class RefusedSave extends Error {
  constructor(readonly status: number, readonly reply: string) {
    super(reply)
  }
}

// ── Saving ────────────────────────────────────────────────────

router.put('/tracing', async (req, res) => {
  const body = req.body as { tool?: unknown; tools?: unknown } | undefined
  if (!body || typeof body !== 'object') return res.status(400).json({ error: BAD_REQUEST })

  // "Send traces to": absent keeps it, null clears it, else off or a tool.
  let tool: string | null | undefined
  if (body.tool === null) tool = null
  else if (body.tool !== undefined) {
    if (typeof body.tool !== 'string') return res.status(400).json({ error: BAD_REQUEST })
    const t = body.tool.trim().toLowerCase()
    if (t !== OFF && !findTool(t)) return res.status(400).json({ error: NOT_A_TOOL })
    tool = t
  }

  // Each tool's edits, checked before anything is read or written.
  const editsByTool: Array<{ tool: TracingToolAdapter; edits: ToolEdits }> = []
  if (body.tools !== undefined) {
    if (!body.tools || typeof body.tools !== 'object' || Array.isArray(body.tools)) {
      return res.status(400).json({ error: BAD_REQUEST })
    }
    for (const [id, raw] of Object.entries(body.tools as Record<string, unknown>)) {
      const adapter = findTool(id)
      if (!adapter) return res.status(400).json({ error: NOT_A_TOOL })
      const read = readToolEdits(adapter, raw)
      if (!read.ok) return res.status(400).json({ error: read.error })
      editsByTool.push({ tool: adapter, edits: read.edits })
    }
  }

  const changed = [
    ...(tool !== undefined ? ['tool'] : []),
    ...editsByTool.flatMap(({ tool: t, edits }) => Object.keys(edits).map((n) => `${t.id}.${n}`)),
  ]

  try {
    await oneAtATime(async () => {
      const current = await readTracingSettings()
      let next = current
      if (tool === null) {
        const { tool: _cleared, ...rest } = next
        next = rest
      } else if (tool !== undefined) {
        next = { ...next, tool }
      }
      for (const { tool: t, edits } of editsByTool) next = withEdits(next, t, edits)

      const layer: SavedTracingSettings = flattenTracingGroup(next)
      const incomplete = checkChosenToolComplete(layer, flattenTracingGroup(current))
      if (incomplete) throw new RefusedSave(400, incomplete)

      let prepared
      try {
        prepared = prepareTracing(layer)
      } catch {
        throw new RefusedSave(400, "That setting couldn't be used to send traces. Check the address. Nothing was saved.")
      }

      await auditedAction(
        {
          action: AUDIT_ACTIONS.appSettings.updated,
          actorUserId: req.user!.id,
          targetType: AUDIT_TARGET_TYPES.app_settings,
          targetId: APP_SETTINGS_SINGLETON_ID,
          meta: { fieldGroups: ['tracing'], changed, via: req.originalUrl },
        },
        async () => {
          const written = await writeTracingSettings(next)
          // In use the moment the write lands, before the audit row is
          // recorded: no span or page read should see the old setup once
          // the new one is saved. A failed audit row is logged by
          // `auditedAction` and never fails the save.
          commitTracing(prepared)
          return written
        },
        (written) => auditPicture(written, changed),
      )
    })
  } catch (err) {
    if (err instanceof RefusedSave) return res.status(err.status).json({ error: err.reply })
    console.error('[admin/observability] tracing save failed:', err instanceof Error ? err.message : 'unknown error')
    return res.status(500).json({ error: SAVE_FAILED })
  }

  const summary = getTracingToolSummary()
  const message =
    summary.state === 'on'
      ? `Saved. New traces go to ${summary.tool.label} now.`
      : summary.state === 'off'
        ? 'Saved. Tracing is off, so no traces are sent.'
        : 'Saved.'
  const reply: TracingSaveReply = { tracing: summary, settings: getTracingSettingsView(), message }
  res.json(reply)
})

// ── Trying a card ─────────────────────────────────────────────

/** The values a test uses: the card as it stands, laid over what is in
 * use. A secret left out uses the saved one; a cleared one falls back to
 * the settings file. Or the message saying why the card can't be tried. */
function cardValues(req: Request): { ok: true; tool: TracingToolAdapter; values: Record<string, string> } | { ok: false; status: number; error: string } {
  const tool = findTool(String(req.params.tool ?? ''))
  if (!tool) return { ok: false, status: 404, error: "That isn't a tracing tool OttoTester knows." }
  const raw = (req.body as { values?: unknown } | undefined)?.values
  const read = readToolEdits(tool, raw)
  if (!read.ok) return { ok: false, status: 400, error: read.error.replace(' Nothing was saved.', '') }
  // The saved layer with this card's edits: a cleared value leaves the
  // saved layer, so the settings file's value applies, as after a save.
  const layer = getSavedTracingLayer() ?? { tools: {} }
  const saved = { ...(layer.tools[tool.id] ?? {}) }
  for (const [name, value] of Object.entries(read.edits)) {
    if (value === null) delete saved[name]
    else saved[name] = value
  }
  const values: Record<string, string> = { ...readToolSettings(tool, { ...layer, tools: { ...layer.tools, [tool.id]: saved } }) }
  const missing = tool.settings.filter((s) => s.required && !values[s.name]).map((s) => s.label)
  if (missing.length > 0) {
    return { ok: false, status: 400, error: `Fill in ${missing.join(' and ')} first.` }
  }
  return { ok: true, tool, values }
}

router.post('/tracing/:tool/test-connection', async (req, res) => {
  const card = cardValues(req)
  if (!card.ok) return res.status(card.status).json({ error: card.error })
  try {
    const result = await card.tool.testConnection(card.values)
    res.json({ ok: result.ok, message: connectionMessage(card.tool, card.values, result) })
  } catch {
    res.json({ ok: false, message: connectionMessage(card.tool, card.values, { ok: false, problem: 'unreachable' }) })
  }
})

router.post('/tracing/:tool/test-trace', async (req, res) => {
  const card = cardValues(req)
  if (!card.ok) return res.status(card.status).json({ error: card.error })
  try {
    const result = await sendTestTrace(card.tool, card.values)
    res.json({ ok: result.ok, message: testTraceMessage(card.tool, card.values, result) })
  } catch {
    res.json({ ok: false, message: testTraceMessage(card.tool, card.values, { ok: false, problem: 'unreachable' }) })
  }
})

export default router
