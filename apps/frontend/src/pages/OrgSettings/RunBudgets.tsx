/**
 * Org Settings → Run budgets.
 *
 * Owner+admin surface for tuning the three iteration caps the agent
 * pipeline applies per phase. The Run budgets navigation tab is gated
 * behind the `runBudgets.configure` plan feature, so it stays hidden
 * unless an install turns it on. Opening its address without the
 * feature lands on the organization's first visible tab instead (the
 * org settings wrapper does that). If the read or a save is still refused
 * for the plan, say because the plan changed while the page was open, the
 * page shows one plain sentence and no form.
 *
 * Reads via orgsAPI.getSettings (server get-or-creates the doc, so
 * the form always renders with populated values), writes via
 * updateRunBudgets. Form validates each value is a whole number above 0
 * before submit; the server validates again.
 *
 * Each "Default N" is the server's `defaults`, what runs use when the
 * org sets nothing. The page holds no copy of those numbers: a copy
 * showed the built-ins while runs used the server's setting. Until the
 * read answers, the inputs are empty, so a failed read cannot be saved
 * as if it were the defaults.
 */
import { useEffect, useState, type FormEvent } from 'react'
import { Button, NumberField } from '@/components/ui'
import { orgsAPI, type OrgWithRole, type RunBudgets } from '@/lib/api'
import { toUserMessage } from '@/lib/userMessage'
import { useCanI } from '@/hooks/useCanI'
import { GENERATOR_STEPS_PER_SCRIPT_LABEL, HEALER_STEPS_PER_HEAL_LABEL, PLANNER_STEPS_PER_TEST_LABEL } from '@ottotester/shared-types'

interface DraftBudgets {
  iterationsPerTestCase: string
  iterationsPerScript: string
  iterationsPerHeal: string
}

function toDraft(b: RunBudgets): DraftBudgets {
  return {
    iterationsPerTestCase: String(b.iterationsPerTestCase),
    iterationsPerScript: String(b.iterationsPerScript),
    iterationsPerHeal: String(b.iterationsPerHeal),
  }
}

// Regex match before Number() — `parseInt("1.9")` truncates to 1 and
// `parseInt("1e2")` reads "1", so the admin would silently save a
// budget different from what they typed. Require a clean digit string.
/** Each budget's box. */
const FIELD_IDS: Record<keyof DraftBudgets, string> = {
  iterationsPerTestCase: 'run-budget-test-case',
  iterationsPerScript: 'run-budget-script',
  iterationsPerHeal: 'run-budget-heal',
}

/** Each budget's visible label, so an error names the box a person sees. */
const FIELD_LABELS: Record<keyof DraftBudgets, string> = {
  iterationsPerTestCase: PLANNER_STEPS_PER_TEST_LABEL,
  iterationsPerScript: GENERATOR_STEPS_PER_SCRIPT_LABEL,
  iterationsPerHeal: HEALER_STEPS_PER_HEAL_LABEL,
}

function parseDraft(d: DraftBudgets): { ok: true; value: RunBudgets } | { ok: false; field: keyof DraftBudgets; error: string } {
  const fields: Array<keyof DraftBudgets> = [
    'iterationsPerTestCase',
    'iterationsPerScript',
    'iterationsPerHeal',
  ]
  const out: Partial<RunBudgets> = {}
  for (const f of fields) {
    const raw = d[f].trim()
    if (!/^\d+$/.test(raw)) {
      return { ok: false, field: f, error: `${FIELD_LABELS[f]} must be a whole number above 0` }
    }
    const n = Number(raw)
    if (!Number.isInteger(n) || n <= 0) {
      return { ok: false, field: f, error: `${FIELD_LABELS[f]} must be a whole number above 0` }
    }
    out[f] = n
  }
  return { ok: true, value: out as RunBudgets }
}

/** The code the server answers with when the org's plan does not include
 * this setting. Matched, never shown. */
const PLAN_REFUSAL = 'plan-feature-not-entitled'

/** The form before a read answers, and after one fails: empty, so the
 * save refuses it rather than storing numbers nobody chose. */
const EMPTY_DRAFT: DraftBudgets = {
  iterationsPerTestCase: '',
  iterationsPerScript: '',
  iterationsPerHeal: '',
}

export function OrgRunBudgets({ org }: { org: OrgWithRole }) {
  const canEdit = useCanI('org.writeSettings', org._id)
  const canRead = useCanI('org.readSettings', org._id)
  const [draft, setDraft] = useState<DraftBudgets>(EMPTY_DRAFT)
  const [defaults, setDefaults] = useState<RunBudgets | null>(null)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** A box the save refused, and why. Shown under that box. */
  const [fieldError, setFieldError] = useState<{ field: keyof DraftBudgets; message: string } | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  // The read was refused because this org's plan does not include Run
  // budgets. The tab is hidden then, so this is reached only if the plan
  // changed while the page was open.
  const [notInPlan, setNotInPlan] = useState(false)

  useEffect(() => {
    let cancelled = false
    // Reset before the permission check, so a refusal for one org is never
    // shown for the next.
    setNotInPlan(false)
    if (!canRead) {
      setLoading(false)
      return
    }
    // Cleared first, so a read for another org that fails cannot leave
    // the previous org's numbers in the form to be saved here.
    setDraft(EMPTY_DRAFT)
    setDefaults(null)
    setError(null)
    setLoading(true)
    orgsAPI
      .getSettings(org._id)
      .then(s => {
        if (cancelled) return
        setDraft(toDraft(s.runBudgets))
        setDefaults(s.defaults)
        setLoading(false)
      })
      .catch(err => {
        if (cancelled) return
        if ((err as { code?: string }).code === PLAN_REFUSAL) {
          setNotInPlan(true)
          setLoading(false)
          return
        }
        setError(
          toUserMessage(
            err,
            "Couldn't load the run budgets. Refresh — if the problem continues, check your connection.",
          ),
        )
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [org._id, canRead])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    const parsed = parseDraft(draft)
    if (!parsed.ok) {
      setFieldError({ field: parsed.field, message: parsed.error })
      document.getElementById(FIELD_IDS[parsed.field])?.focus()
      return
    }
    setFieldError(null)
    setSubmitting(true)
    try {
      const updated = await orgsAPI.updateRunBudgets(org._id, parsed.value)
      setDraft(toDraft(updated.runBudgets))
      setDefaults(updated.defaults)
      setSavedAt(Date.now())
    } catch (err) {
      // The plan changed while the page was open: same sentence as a read
      // refused for the plan, never the server's code.
      if ((err as { code?: string }).code === PLAN_REFUSAL) {
        setNotInPlan(true)
        return
      }
      setError(
        toUserMessage(
          err,
          "Couldn't save the run budgets. Try again — if the problem continues, check your connection.",
        ),
      )
    } finally {
      setSubmitting(false)
    }
  }

  if (!canRead) {
    return (
      <p className="text-sm text-muted-foreground">
        Only owners and admins can view run budgets.
      </p>
    )
  }

  if (notInPlan) {
    return (
      <p className="text-sm text-muted-foreground">
        Run budgets aren't part of your organization's plan.
      </p>
    )
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6 max-w-md">
      <div className="space-y-2">
        <NumberField
          label={PLANNER_STEPS_PER_TEST_LABEL}
          id="run-budget-test-case"
          // The draft holds the number as text; the save checks it.
          value={draft.iterationsPerTestCase === '' ? undefined : Number(draft.iterationsPerTestCase)}
          onChange={n => {
            setDraft(d => ({ ...d, iterationsPerTestCase: n === undefined ? '' : String(n) }))
            if (fieldError?.field === 'iterationsPerTestCase') setFieldError(null)
          }}
          errorMessage={fieldError?.field === 'iterationsPerTestCase' ? fieldError.message : undefined}
          disabled={!canEdit || submitting || loading}
          className="w-32"
        />
        <p className="text-xs text-muted-foreground">
          Total planner budget = this × test cases requested, or twice that when a Create Tests template plans prerequisite tests automatically.{defaults && ` Default ${defaults.iterationsPerTestCase}.`}
        </p>
      </div>

      <div className="space-y-2">
        <NumberField
          label={GENERATOR_STEPS_PER_SCRIPT_LABEL}
          id="run-budget-script"
          // The draft holds the number as text; the save checks it.
          value={draft.iterationsPerScript === '' ? undefined : Number(draft.iterationsPerScript)}
          onChange={n => {
            setDraft(d => ({ ...d, iterationsPerScript: n === undefined ? '' : String(n) }))
            if (fieldError?.field === 'iterationsPerScript') setFieldError(null)
          }}
          errorMessage={fieldError?.field === 'iterationsPerScript' ? fieldError.message : undefined}
          disabled={!canEdit || submitting || loading}
          className="w-32"
        />
        <p className="text-xs text-muted-foreground">
          Iteration budget per generated test script.{defaults && ` Default ${defaults.iterationsPerScript}.`}
        </p>
      </div>

      <div className="space-y-2">
        <NumberField
          label={HEALER_STEPS_PER_HEAL_LABEL}
          id="run-budget-heal"
          // The draft holds the number as text; the save checks it.
          value={draft.iterationsPerHeal === '' ? undefined : Number(draft.iterationsPerHeal)}
          onChange={n => {
            setDraft(d => ({ ...d, iterationsPerHeal: n === undefined ? '' : String(n) }))
            if (fieldError?.field === 'iterationsPerHeal') setFieldError(null)
          }}
          errorMessage={fieldError?.field === 'iterationsPerHeal' ? fieldError.message : undefined}
          disabled={!canEdit || submitting || loading}
          className="w-32"
        />
        <p className="text-xs text-muted-foreground">
          Iteration budget per heal attempt.{defaults && ` Default ${defaults.iterationsPerHeal}.`}
        </p>
      </div>

      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {savedAt && !error && <p className="text-sm text-success" key={savedAt}>Saved.</p>}

      {canEdit && (
        <div className="flex gap-2">
          <Button type="submit" disabled={submitting || loading}>
            {submitting ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      )}
      {!canEdit && !loading && (
        <p className="text-xs text-muted-foreground">
          Only owners and admins can change run budgets.
        </p>
      )}
    </form>
  )
}
