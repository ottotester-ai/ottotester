/**
 * /admin/agents/budgets — app-wide default iteration caps used by
 * the agent runners, plus the context, retry and per-call time caps.
 *
 * Extracted out of `/admin/config`
 * during the SuperAdmin → Agents sub-nav reshape. Same
 * `adminAppSettingsAPI.get()` / `adminAppSettingsAPI.update({ defaultRunBudgets })`
 * round trips and provenance display as the prior section — only
 * the URL and visual grouping change. These app-wide defaults take
 * precedence over the `MAX_PLANNER_PER_TEST_ITERATIONS` /
 * `MAX_GENERATOR_PER_TEST_ITERATIONS` / `MAX_HEALER_PER_ATTEMPT_ITERATIONS`
 * env vars and the hardcoded `DEFAULT_RUN_BUDGETS` floor. As a
 * superadmin tier they are NOT clamped by the env ceiling — a
 * value set here may exceed it; the env vars cap only an org's own
 * per-org budget. An org's explicit value still wins over this
 * app-wide default.
 *
 * Save is page-local — submitting writes ONLY the
 * `defaultRunBudgets` field group, leaving every other AppSettings
 * field group (agentModels, features, emailTemplates) untouched.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Button, Card, CardContent, CardHeader, CardTitle, NumberField } from '@/components/ui'
import { AdvancedSettingsNotice } from '@/components/AdvancedSettingsNotice'
import {
  adminAppSettingsAPI,
  type AppSettingsResponse,
  type DefaultRunBudgetsConfig,
  type AgentRuntimeCapsConfig,
  type OrgDefaultRunBudget,
  type ResolvedAppSettings,
} from '@/lib/api'
import { AgentsSubNav } from '../AgentsSubNav'
import { Provenance, type ProvenanceProps } from '../../components/Provenance'

export function AgentBudgetsPage() {
  const [data, setData] = useState<AppSettingsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  async function reload(): Promise<void> {
    setLoading(true)
    try {
      const res = await adminAppSettingsAPI.get()
      setData(res)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load app settings')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
  }, [])

  if (loading && !data) {
    return (
      <div className="space-y-6 max-w-3xl">
        <AgentsSubNav />
        <p className="text-sm text-muted-foreground">Loading run budgets…</p>
      </div>
    )
  }
  if (error && !data) {
    return (
      <div className="space-y-6 max-w-3xl">
        <AgentsSubNav />
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      </div>
    )
  }
  if (!data) return null

  return (
    <div className="space-y-6 max-w-3xl">
      <AgentsSubNav />
      <div>
        <h1 className="text-2xl font-semibold">Run budgets &amp; caps</h1>
        <p className="text-sm text-muted-foreground mt-1">
          App-wide defaults for the agent runners. An empty box uses the server's setting, or the
          built-in default when the server has none.
        </p>
      </div>

      <AdvancedSettingsNotice />
      <DefaultRunBudgetsSection doc={data.defaultRunBudgets} resolved={data.resolved} onSaved={reload} />
      <AgentRuntimeCapsSection doc={data.agentRuntimeCaps} resolved={data.resolved} onSaved={reload} />
    </div>
  )
}

/** Where a run budget's number comes from, in the words the page uses. */
const BUDGET_SOURCE_WORDS: Record<OrgDefaultRunBudget['source'], string> = {
  globalAdmin: 'saved here',
  server: "from the server's settings file",
  builtIn: 'built-in default',
}

/** The provenance badge for each source. */
const BUDGET_SOURCE_BADGE: Record<OrgDefaultRunBudget['source'], ProvenanceProps['source']> = {
  globalAdmin: 'doc',
  server: 'env',
  builtIn: 'builtIn',
}

/** The box's placeholder and the line under it for one run budget. The
 * placeholder is what an empty box falls back to, which is the server's
 * setting before the built-in one. The line is the number runs use for an
 * org with no budget of its own, and where it comes from. Both come from
 * the server, which works them out in the order runs use. A backend too
 * old to send them leaves the saved value only. */
function describeBudgetInUse(
  saved: ResolvedAppSettings['defaultRunBudgets']['iterationsPerTestCase'],
  inUse: OrgDefaultRunBudget | undefined,
): { placeholder: string; current: string; source: ProvenanceProps['source'] } {
  if (!inUse) {
    return {
      placeholder: "(server's setting or built-in default)",
      current: saved.value != null ? String(saved.value) : "— (server's setting or built-in default)",
      source: saved.source,
    }
  }
  const fallback = inUse.ifGlobalAdminCleared
  return {
    placeholder: `${fallback.value} (${BUDGET_SOURCE_WORDS[fallback.source]})`,
    current: `${inUse.value} (${BUDGET_SOURCE_WORDS[inUse.source]})`,
    source: BUDGET_SOURCE_BADGE[inUse.source],
  }
}

function DefaultRunBudgetsSection({
  doc,
  resolved,
  onSaved,
}: {
  doc: DefaultRunBudgetsConfig | undefined
  resolved: ResolvedAppSettings
  onSaved: () => Promise<void>
}) {
  const [draft, setDraft] = useState({
    iterationsPerTestCase: doc?.iterationsPerTestCase != null ? String(doc.iterationsPerTestCase) : '',
    iterationsPerScript: doc?.iterationsPerScript != null ? String(doc.iterationsPerScript) : '',
    iterationsPerHeal: doc?.iterationsPerHeal != null ? String(doc.iterationsPerHeal) : '',
  })
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  function parseField(raw: string, field: string): number | null | string {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (!/^\d+$/.test(trimmed)) return `${field} must be a whole number above 0`
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n <= 0) return `${field} must be a whole number above 0`
    return n
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setError(null)
    try {
      const out: DefaultRunBudgetsConfig = {}
      for (const f of ['iterationsPerTestCase', 'iterationsPerScript', 'iterationsPerHeal'] as const) {
        const v = parseField(draft[f], f)
        if (typeof v === 'string') {
          setError(v)
          setSubmitting(false)
          return
        }
        if (v !== null) out[f] = v
      }
      await adminAppSettingsAPI.update({ defaultRunBudgets: out })
      setSavedAt(Date.now())
      await onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Default run budgets</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4" aria-label="default-run-budgets">
          <p className="text-xs text-muted-foreground">
            App-wide default — an org's explicit setting still wins over it. As a
            superadmin setting it is NOT capped by the{' '}
            <code>MAX_PLANNER_PER_TEST_ITERATIONS</code> (planner steps per test),{' '}
            <code>MAX_GENERATOR_PER_TEST_ITERATIONS</code> (generator steps per test) and{' '}
            <code>MAX_HEALER_PER_ATTEMPT_ITERATIONS</code> (healer steps per attempt) env
            vars; those clamp only an org's own budget.
          </p>
          {(['iterationsPerTestCase', 'iterationsPerScript', 'iterationsPerHeal'] as const).map((field) => {
            const shown = describeBudgetInUse(resolved.defaultRunBudgets[field], resolved.orgDefaultRunBudgets?.[field])
            return (
              <div key={field} className="space-y-1">
                <NumberField
                  label={field}
                  id={`budget-${field}`}
                  value={draft[field] === '' ? undefined : Number(draft[field])}
                  placeholder={shown.placeholder}
                  onChange={(n) => setDraft((d) => ({ ...d, [field]: n === undefined ? '' : String(n) }))}
                  disabled={submitting}
                  className="w-40"
                />
                <Provenance label="In use" source={shown.source}>
                  {shown.current}
                </Provenance>
              </div>
            )
          })}

          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          {savedAt && !error && <p className="text-sm text-success" key={savedAt}>Saved.</p>}

          <Button type="submit" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save run budgets'}
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}

/** One agent-runtime cap's plain-language label, help text, allowed range
 * and built-in default. */
interface RuntimeCapField {
  key: keyof AgentRuntimeCapsConfig
  label: string
  help: string
  min: number
  /** Only the time limit has a ceiling. */
  max?: number
  /** The built-in default, shown when nothing says otherwise. */
  placeholder: string
}

/** Field metadata for the agent-runtime caps and the per-call time
 * limit. Kept as data so the form maps over it the same way the budgets
 * section maps over its field list. */
const RUNTIME_CAP_FIELDS: readonly RuntimeCapField[] = [
  {
    key: 'snapshotWindow',
    label: 'Recent page snapshots kept in full',
    help: 'As an agent explores your app it stores a snapshot of each page it visits. This many of the most recent snapshots stay in full; older ones are shortened to save space. Lower is cheaper but the agent remembers fewer recent pages.',
    min: 1,
    placeholder: '3',
  },
  {
    key: 'contextSoftTrimChars',
    label: 'Start shortening old steps after (characters)',
    help: "Once an agent's working memory grows past this size, the oldest tool results get shortened — the most recent steps are always kept in full. Lower trims sooner and costs less. A hard backstop at 100,000 still applies above this.",
    min: 1000,
    placeholder: '70000',
  },
  {
    key: 'generatorRetryBudget',
    label: 'Generator retry attempts',
    help: "If the generator finishes a test but didn't produce a working script, it tries again up to this many times before handing off. Higher gives more chances to succeed but costs more. Each attempt is still bounded by the iteration budget above.",
    min: 1,
    placeholder: '3',
  },
  {
    key: 'llmCallSeconds',
    label: 'Time limit for one AI answer (seconds)',
    help: 'How long an agent waits for the AI model to answer one step before the run stops with an error. Too low, and healthy runs fail when the model writes a long answer, such as a whole test script. Too high, and a stuck model holds up the run for that long. Allowed: 30 to 600 (10 minutes).',
    min: 30,
    max: 600,
    placeholder: '180',
  },
]

type InEffect = { value: number | null; source: 'doc' | 'env' | 'builtIn' | 'unset' }

/** The box's placeholder and the line under it, for the value in effect.
 * The three context and retry caps only ever report a saved value or
 * `unset`. The time limit also reports `env` and `builtIn`, because deploy
 * settings commonly pin its env var, and an empty box marked "built-in"
 * would hide the value actually in effect. */
function describeInEffect(f: RuntimeCapField, r: InEffect): { placeholder: string; current: string } {
  const builtIn = `(built-in default: ${f.placeholder})`
  if (r.source === 'env' && r.value != null) {
    return { placeholder: `${r.value} (from server settings)`, current: `${r.value} (from the server's settings file)` }
  }
  if (r.source === 'builtIn' && r.value != null) {
    return { placeholder: `(built-in default: ${r.value})`, current: `— (built-in default: ${r.value})` }
  }
  if (r.source === 'doc' && r.value != null) return { placeholder: builtIn, current: String(r.value) }
  return { placeholder: builtIn, current: `— ${builtIn}` }
}

function AgentRuntimeCapsSection({
  doc,
  resolved,
  onSaved,
}: {
  doc: AgentRuntimeCapsConfig | undefined
  resolved: ResolvedAppSettings
  onSaved: () => Promise<void>
}) {
  const [draft, setDraft] = useState({
    snapshotWindow: doc?.snapshotWindow != null ? String(doc.snapshotWindow) : '',
    contextSoftTrimChars: doc?.contextSoftTrimChars != null ? String(doc.contextSoftTrimChars) : '',
    generatorRetryBudget: doc?.generatorRetryBudget != null ? String(doc.generatorRetryBudget) : '',
    llmCallSeconds: doc?.llmCallSeconds != null ? String(doc.llmCallSeconds) : '',
  })
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  function parseField(raw: string, label: string, min: number, max?: number): number | null | string {
    const trimmed = raw.trim()
    if (!trimmed) return null
    const problem = max !== undefined
      ? `${label} must be a whole number from ${min} to ${max}`
      : `${label} must be a whole number ≥ ${min}`
    if (!/^\d+$/.test(trimmed)) return problem
    const n = Number(trimmed)
    if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) return problem
    return n
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setError(null)
    try {
      const out: AgentRuntimeCapsConfig = {}
      for (const f of RUNTIME_CAP_FIELDS) {
        const v = parseField(draft[f.key], f.label, f.min, f.max)
        if (typeof v === 'string') {
          setError(v)
          setSubmitting(false)
          return
        }
        if (v !== null) out[f.key] = v
      }
      await adminAppSettingsAPI.update({ agentRuntimeCaps: out })
      setSavedAt(Date.now())
      await onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent context, retry &amp; time caps</CardTitle>
      </CardHeader>
      <CardContent>
        {/* noValidate: the browser's own range check would block the submit
            with a tooltip, and the page's message naming the allowed range
            would never show. `parseField` does the checking. */}
        <form onSubmit={handleSubmit} noValidate className="space-y-4" aria-label="agent-runtime-caps">
          <p className="text-xs text-muted-foreground">
            These control how much an agent keeps in its working memory while it runs, how many times
            the generator retries, and how long it waits for the AI model — the levers that drive token
            cost on long runs. Each field is empty by default and falls through to the value shown below it.
          </p>
          {RUNTIME_CAP_FIELDS.map((f) => {
            const r: InEffect = resolved.agentRuntimeCaps[f.key] ?? { value: null, source: 'unset' }
            const shown = describeInEffect(f, r)
            return (
              <div key={f.key} className="space-y-1">
                <span id={`cap-${f.key}-label`} className="text-sm font-medium leading-none">{f.label}</span>
                <p id={`cap-${f.key}-help`} className="text-xs text-muted-foreground max-w-prose">{f.help}</p>
                <NumberField
                  id={`cap-${f.key}`}
                  aria-labelledby={`cap-${f.key}-label`}
                  aria-describedby={`cap-${f.key}-help`}
                  value={draft[f.key] === '' ? undefined : Number(draft[f.key])}
                  placeholder={shown.placeholder}
                  onChange={(n) => setDraft((d) => ({ ...d, [f.key]: n === undefined ? '' : String(n) }))}
                  disabled={submitting}
                  className="w-40"
                />
                <Provenance label="App-default tier" source={r.source}>
                  {shown.current}
                </Provenance>
              </div>
            )
          })}

          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          {savedAt && !error && <p className="text-sm text-success" key={savedAt}>Saved.</p>}

          <Button type="submit" disabled={submitting}>
            {submitting ? 'Saving…' : 'Save context, retry & time caps'}
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}

export default AgentBudgetsPage
