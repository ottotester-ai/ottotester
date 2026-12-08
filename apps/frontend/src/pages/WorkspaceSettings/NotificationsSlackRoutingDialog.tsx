/**
 * Per-channel Slack routing matrix editor.
 *
 * Three states:
 *
 *   - **Populated**: matrix table — one row per `SlackChannelRoutingRule`
 *     the customer added. The row label is `App / Variant`; two inline
 *     checkboxes (Generation / Replay) sit between the label and the
 *     events grid, surfacing which run types this row covers. Each
 *     event cell is a per-(row, event) toggle. ✕ on each row removes
 *     it.
 *   - **Empty**: "No routing rules yet" card with a single CTA that
 *     opens the bulk picker. The channel posts nothing until rows are
 *     added — that IS the correct default for a freshly-connected
 *     channel.
 *   - **Bulk picker**: shows every (application, variant) pair in the
 *     workspace. Each row has two run-type checkboxes (Generation,
 *     Replay). The customer ticks each pair to add and ticks the
 *     run types they want; the Add button only enables when at least
 *     one selected pair has at least one run-type checked.
 *
 * **The runType collapse.** An earlier shape made `runType` a third
 * routing-key dimension — one row per (channel, app, variant, runType)
 * quadruple. It was visually-rejected during dogfood: customers had
 * to manage two rows for every (app, variant) pair. The current shape
 * folds `runTypes` into an array on one row per pair; the matrix UI
 * exposes the array as two inline checkboxes per row.
 *
 * The no-defaults principle is load-bearing here: the picker REQUIRES
 * an explicit tick for each (app, variant) pair AND at least one run
 * type per ticked pair. New apps, new variants, and new run-type
 * combinations created after the channel was configured stay invisible
 * to this channel until the customer comes back and adds them.
 *
 * Schema-vs-display split: the schema enum values are `'discovery'`
 * and `'replay'` (matching `TestExecution.runType` exactly); the
 * customer-facing display strings are "Generation" and "Replay". The
 * `runTypeDisplayLabel()` helper in `lib/api.ts` is the single
 * translation point. UI surfaces (checkboxes, labels, error toasts)
 * use display strings; everything that crosses the wire uses schema
 * values.
 *
 * **Wizard framing**. When the dialog opens immediately after a
 * channel-add (the post-OAuth flow chains Step 1 channel-pick →
 * Step 2 routing-config), the parent passes `isWizard` and a custom
 * title prefix. The dialog then renders a "Step 2 of 2" banner and
 * the empty-state copy points explicitly at the picker; the close
 * affordance becomes "Skip — finish later" so the customer knows
 * they can come back. Steady-state opens (the customer clicked the
 * ✎ button on the steady page) use the normal framing.
 *
 * Layering: lives next to `Notifications.tsx` (the steady-state
 * surface that opens it) because it is workspace-Notifications-
 * specific and not reusable elsewhere.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Switch,
  Checkbox,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui'
import {
  slackAPI,
  applicationsAPI,
  variantsAPI,
  runTypeDisplayLabel,
  type SlackChannelRoutingRule,
  type SlackEligibleEvent,
  type SlackIntegrationSummary,
  type RunType,
} from '@/lib/api'
import type { Application, Variant } from '@/types'

/** The schema enum values the picker presents as columns. Held as a
 * tuple so the picker iterates in a stable order (Generation first,
 * then Replay — matches the schema declaration order in
 * `TestExecution.runType`). The customer-facing labels come from
 * `runTypeDisplayLabel()`. */
const RUN_TYPES: readonly RunType[] = ['discovery', 'replay']

interface Props {
  open: boolean
  workspaceId: string
  integration: SlackIntegrationSummary | null
  /** Display label for the parent Slack team — used in the dialog
   * subtitle alongside the channel pill. */
  teamName?: string
  /** True when the dialog is being opened as Step 2 of the post-OAuth
   * wizard (right after a channel was added). Switches the header
   * copy to "Step 2 of 2…" framing and changes the close affordance
   * to "Skip — finish later" so the customer knows they can come
   * back. Steady-state opens leave this `false`. */
  isWizard?: boolean
  onClose: () => void
  /** Fired after a successful save so the steady state can re-fetch
   * and re-render its chips. */
  onSaved: () => Promise<void> | void
  onToast: (
    t:
      | { kind: 'success'; message: string }
      | { kind: 'error'; message: string; detail?: string },
  ) => void
}

/** Wire shape the matrix needs once joined with apps + variants. */
interface MatrixRow {
  rule: SlackChannelRoutingRule
  appName: string
  variantName: string
}

/** One row in the bulk picker — a (app, variant) pair the customer
 * can tick to add with a per-row `runTypes` selection. */
interface AppVariantPair {
  applicationId: string
  applicationName: string
  variantId: string
  variantName: string
}

export function NotificationsSlackRoutingDialog({
  open,
  workspaceId,
  integration,
  teamName,
  isWizard,
  onClose,
  onSaved,
  onToast,
}: Props) {
  const [rules, setRules] = useState<SlackChannelRoutingRule[] | null>(null)
  const [events, setEvents] = useState<SlackEligibleEvent[] | null>(null)
  const [apps, setApps] = useState<Application[] | null>(null)
  const [variants, setVariants] = useState<Variant[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // The bulk picker auto-opens when the dialog is in wizard mode and
  // there are no rules yet — the wizard wants the customer to be one
  // click away from configuring the channel. Steady-state opens leave
  // it closed by default.
  const [pickerOpen, setPickerOpen] = useState(false)

  // Track in-flight saves per rule id. The matrix commits per-row on
  // toggle — simpler than a global save (each row is one PUT, no
  // cross-row dependency). A Set lets the matrix disable all toggles
  // while any row is mid-save, which prevents a fast-clicking user
  // from double-submitting overlapping rows.
  const [savingRules, setSavingRules] = useState<Set<string>>(new Set())

  /** Fetch the static catalogs (eligible events + workspace apps +
   * variants). These don't change across the dialog's open session,
   * so they're fetched once when the dialog opens and reused. */
  const loadStatic = useCallback(async () => {
    setLoadError(null)
    try {
      const [e, a, v] = await Promise.all([
        slackAPI.listEligibleEvents(workspaceId),
        applicationsAPI.getAll(),
        variantsAPI.getAll(),
      ])
      setEvents(e)
      setApps(a)
      setVariants(v)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load')
    }
  }, [workspaceId])

  /** Fetch the routing rules for this channel. Called on every mutating
   * action so the matrix re-renders against the server-canonical state. */
  const reloadRules = useCallback(async () => {
    if (!integration) return
    setLoadError(null)
    try {
      const r = await slackAPI.listRoutingRules(workspaceId, integration._id)
      setRules(r)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load')
    }
  }, [workspaceId, integration])

  useEffect(() => {
    if (!open) {
      setRules(null)
      setEvents(null)
      setApps(null)
      setVariants(null)
      setLoadError(null)
      setPickerOpen(false)
      setSavingRules(new Set())
      return
    }
    void loadStatic()
    void reloadRules()
  }, [open, loadStatic, reloadRules])

  // Wizard mode + no rules + ready ⇒ auto-open the picker so the
  // customer is one click away from configuring. Steady-state opens
  // leave it closed.
  useEffect(() => {
    if (!open || !isWizard) return
    if (rules === null) return
    if (rules.length === 0) {
      setPickerOpen(true)
    }
  }, [open, isWizard, rules])

  /** Joined matrix rows with friendly app + variant names. */
  const matrixRows = useMemo<MatrixRow[]>(() => {
    if (!rules || !apps || !variants) return []
    const appById = new Map(apps.map((a) => [getAppId(a), a]))
    const variantById = new Map(variants.map((v) => [getVariantId(v), v]))
    return rules.map((rule) => ({
      rule,
      appName: appById.get(rule.applicationId)?.name ?? '(deleted app)',
      variantName: variantById.get(rule.variantId)?.name ?? '(deleted variant)',
    }))
  }, [rules, apps, variants])

  /** Every (app, variant) pair in the workspace — feeds the picker.
   * One row per pair; the picker presents two run-type checkboxes
   * per row (Generation / Replay). */
  const allPairs = useMemo<AppVariantPair[]>(() => {
    if (!apps || !variants) return []
    const appById = new Map(apps.map((a) => [getAppId(a), a]))
    const out: AppVariantPair[] = []
    for (const v of variants) {
      // Exclude archived variants from the picker — they cannot
      // receive events. The backend cascades routing rules on variant
      // archive, so a stale archived variant should never appear, but
      // belt-and-braces.
      if ((v as Variant & { archivedAt?: string }).archivedAt) continue
      const app = appById.get(v.applicationId)
      if (!app) continue
      out.push({
        applicationId: v.applicationId,
        applicationName: app.name,
        variantId: getVariantId(v),
        variantName: v.name,
      })
    }
    out.sort((a, b) => {
      if (a.applicationName !== b.applicationName) {
        return a.applicationName.localeCompare(b.applicationName)
      }
      return a.variantName.localeCompare(b.variantName)
    })
    return out
  }, [apps, variants])

  /** Set of "already added" pair keys, used by the picker to dim
   * pre-existing rows. */
  const takenPairKeys = useMemo(() => {
    if (!rules) return new Set<string>()
    return new Set(rules.map((r) => `${r.applicationId}::${r.variantId}`))
  }, [rules])

  const handleToggleCell = useCallback(
    async (rule: SlackChannelRoutingRule, eventType: string) => {
      if (!integration) return
      const before = rule.events ?? {}
      const next = { ...before, [eventType]: !before[eventType] }
      setSavingRules((s) => {
        const copy = new Set(s)
        copy.add(rule._id)
        return copy
      })
      try {
        await slackAPI.updateRoutingRow(
          workspaceId,
          integration._id,
          rule._id,
          next,
        )
        await reloadRules()
      } catch (err) {
        const e = err as Error & { upgradeHint?: string }
        onToast({
          kind: 'error',
          message: 'Failed to save row',
          detail: e.upgradeHint ?? e.message,
        })
      } finally {
        setSavingRules((s) => {
          const copy = new Set(s)
          copy.delete(rule._id)
          return copy
        })
      }
    },
    [integration, workspaceId, reloadRules, onToast],
  )

  const handleToggleRunType = useCallback(
    async (rule: SlackChannelRoutingRule, runType: RunType) => {
      if (!integration) return
      const before = Array.isArray(rule.runTypes) ? rule.runTypes : []
      const isOn = before.includes(runType)
      const next = isOn
        ? before.filter((x) => x !== runType)
        : [...before, runType]
      if (next.length === 0) {
        // The schema invariant: a row's `runTypes` is always non-empty.
        // Unchecking the last run type would mean "remove this row"
        // semantically — surface a clear toast and don't fire the
        // PUT (the server would 400). The customer can use the ✕
        // remove button if that's what they want.
        onToast({
          kind: 'error',
          message: 'A row must cover at least one run type — remove the row to silence it entirely.',
        })
        return
      }
      setSavingRules((s) => {
        const copy = new Set(s)
        copy.add(rule._id)
        return copy
      })
      try {
        await slackAPI.updateRoutingRowRunTypes(
          workspaceId,
          integration._id,
          rule._id,
          next,
        )
        await reloadRules()
      } catch (err) {
        const e = err as Error & { upgradeHint?: string }
        onToast({
          kind: 'error',
          message: 'Failed to update run types',
          detail: e.upgradeHint ?? e.message,
        })
      } finally {
        setSavingRules((s) => {
          const copy = new Set(s)
          copy.delete(rule._id)
          return copy
        })
      }
    },
    [integration, workspaceId, reloadRules, onToast],
  )

  const handleRemoveRow = useCallback(
    async (rule: SlackChannelRoutingRule) => {
      if (!integration) return
      setBusy(true)
      try {
        await slackAPI.removeRoutingRow(
          workspaceId,
          integration._id,
          rule._id,
        )
        onToast({ kind: 'success', message: 'Row removed.' })
        await reloadRules()
        await onSaved()
      } catch (err) {
        onToast({
          kind: 'error',
          message: 'Failed to remove row',
          detail: err instanceof Error ? err.message : String(err),
        })
      } finally {
        setBusy(false)
      }
    },
    [integration, workspaceId, reloadRules, onSaved, onToast],
  )

  const handleAddRowsFromPicker = useCallback(
    async (
      payload: ReadonlyArray<{ pair: AppVariantPair; runTypes: RunType[] }>,
    ) => {
      if (!integration || payload.length === 0) return
      setBusy(true)
      try {
        const result = await slackAPI.addRoutingRows(
          workspaceId,
          integration._id,
          payload.map((p) => ({
            applicationId: p.pair.applicationId,
            variantId: p.pair.variantId,
            runTypes: p.runTypes,
          })),
        )
        const created = result.created.length
        const skipped = result.skipped.length
        const msg = skipped
          ? `Added ${created} row${created === 1 ? '' : 's'} (${skipped} already added).`
          : `Added ${created} row${created === 1 ? '' : 's'}.`
        onToast({ kind: 'success', message: msg })
        setPickerOpen(false)
        await reloadRules()
        await onSaved()
      } catch (err) {
        const e = err as Error & { upgradeHint?: string }
        onToast({
          kind: 'error',
          message: 'Failed to add rows',
          detail: e.upgradeHint ?? e.message,
        })
      } finally {
        setBusy(false)
      }
    },
    [integration, workspaceId, reloadRules, onSaved, onToast],
  )

  const ready = rules !== null && events !== null && apps !== null && variants !== null
  const showEmpty = ready && (rules?.length ?? 0) === 0 && !pickerOpen
  const showMatrix = ready && (rules?.length ?? 0) > 0
  const ruleCount = rules?.length ?? 0
  const channelLabel = integration?.channelName ?? ''
  const closeLabel = isWizard ? 'Skip — finish later' : 'Close'

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && savingRules.size === 0 && onClose()}
    >
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>
            {isWizard ? 'Step 2 of 2 — ' : ''}
            Choose which apps and run types post to{' '}
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
              # {channelLabel}
            </span>
          </DialogTitle>
          <DialogDescription>
            {teamName ? `${teamName} · ` : ''}
            {ruleCount === 0
              ? `This channel will not post anything until you add rows below.`
              : `${ruleCount} row${ruleCount === 1 ? '' : 's'} — only these (app, variant) pairs post to this channel, and only for the selected run types.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {isWizard && (
            <div
              role="status"
              className="mb-3 rounded border border-primary/40 bg-primary/10 px-3 py-2 text-sm"
            >
              <strong>You're almost done.</strong>{' '}
              Add at least one row below so #{channelLabel} starts receiving
              notifications. Each row covers one app, one variant, and at
              least one run type (Generation or Replay).
            </div>
          )}

          {loadError && (
            <p role="alert" className="text-sm text-destructive">
              {loadError}
            </p>
          )}
          {!loadError && !ready && (
            <p className="text-sm text-muted-foreground">Loading…</p>
          )}

          {showEmpty && (
            <div className="rounded-md border-2 border-dashed border-muted-foreground/30 p-8 text-center">
              <div
                className="mx-auto mb-3 inline-flex h-10 w-10 items-center justify-center rounded text-xl text-muted-foreground"
                aria-hidden="true"
              >
                ▦
              </div>
              <h3 className="text-sm font-semibold">No rows yet</h3>
              <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">
                This channel will not post anything until you add rows. Each
                row covers one app and one variant; select which run types
                (Generation, Replay) you want this channel to receive for
                that pair.
              </p>
              <div className="mt-4">
                <Button
                  type="button"
                  variant="default"
                  onPress={() => setPickerOpen(true)}
                  disabled={busy || allPairs.length === 0}
                >
                  + Add rows
                </Button>
              </div>
              {allPairs.length === 0 && (
                <p className="mt-3 text-xs text-muted-foreground">
                  No applications or variants exist in this workspace yet.
                </p>
              )}
            </div>
          )}

          {showMatrix && events && (
            <RoutingMatrix
              rows={matrixRows}
              events={events}
              savingRuleIds={savingRules}
              onToggle={(rule, type) => void handleToggleCell(rule, type)}
              onToggleRunType={(rule, rt) => void handleToggleRunType(rule, rt)}
              onRemove={(rule) => void handleRemoveRow(rule)}
              onAddMore={() => setPickerOpen(true)}
              busy={busy}
            />
          )}

          {pickerOpen && (
            <BulkPickerInline
              pairs={allPairs}
              takenKeys={takenPairKeys}
              busy={busy}
              onCancel={() => setPickerOpen(false)}
              onAdd={(selected) => void handleAddRowsFromPicker(selected)}
            />
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onPress={onClose} disabled={busy}>
            {closeLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ── Matrix ──────────────────────────────────────────────────────────────

function RoutingMatrix({
  rows,
  events,
  savingRuleIds,
  onToggle,
  onToggleRunType,
  onRemove,
  onAddMore,
  busy,
}: {
  rows: MatrixRow[]
  events: SlackEligibleEvent[]
  savingRuleIds: Set<string>
  onToggle: (rule: SlackChannelRoutingRule, eventType: string) => void
  onToggleRunType: (rule: SlackChannelRoutingRule, runType: RunType) => void
  onRemove: (rule: SlackChannelRoutingRule) => void
  onAddMore: () => void
  busy: boolean
}) {
  const anySaving = savingRuleIds.size > 0
  return (
    <div>
      <div className="overflow-x-auto rounded border">
        <Table aria-label="Channel routing" containerClassName="overflow-visible">
          <TableHeader className="border-0 bg-muted/40">
            <TableRow>
              <TableHead className="h-auto px-3 py-2 text-foreground">
                App and variant
              </TableHead>
              <TableHead className="h-auto px-3 py-2 text-foreground">Run types</TableHead>
              {events.map((e) => (
                <TableHead
                  key={e.type}
                  id={e.type}
                  className="h-auto px-2 py-2 text-center text-foreground"
                  title={e.description}
                >
                  <div className="text-xs leading-tight">{e.label}</div>
                  <div className="mt-0.5 text-[10px] font-normal text-muted-foreground">
                    {e.defaultOn ? 'default on' : 'opt-in'}
                  </div>
                </TableHead>
              ))}
              <TableHead className="h-auto px-2 py-2" aria-label="Remove" />
            </TableRow>
          </TableHeader>
          {/* Rows draw the line above them, the last one too. */}
          <TableBody className="[&>tr:last-child]:border-t">
            {rows.map(({ rule, appName, variantName }) => {
              const ruleRunTypes = new Set<RunType>(
                Array.isArray(rule.runTypes) ? rule.runTypes : [],
              )
              return (
                <TableRow key={rule._id} id={rule._id} className="border-b-0 border-t hover:bg-transparent">
                  <TableCell className="px-3 py-2 align-top">
                    <div className="flex items-baseline gap-1 text-sm">
                      <span className="font-semibold">{appName}</span>
                      <span className="text-muted-foreground">/</span>
                      <span>{variantName}</span>
                    </div>
                    <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                      {Object.entries(rule.events ?? {})
                        .filter(([, v]) => v)
                        .map(([k]) => k)
                        .join(' · ') || '(no events on)'}
                    </div>
                  </TableCell>
                  <TableCell className="px-3 py-2 align-middle">
                    <div className="flex flex-col gap-1">
                      {RUN_TYPES.map((rt) => {
                        const on = ruleRunTypes.has(rt)
                        return (
                          <Checkbox
                            key={rt}
                            labelClassName="cursor-pointer gap-1.5 text-xs"
                            className="h-3.5 w-3.5"
                            checked={on}
                            disabled={busy || anySaving}
                            onCheckedChange={() => onToggleRunType(rule, rt)}
                            aria-label={`Toggle ${runTypeDisplayLabel(rt)} for ${appName} / ${variantName}`}
                          >
                            <span>{runTypeDisplayLabel(rt)}</span>
                          </Checkbox>
                        )
                      })}
                    </div>
                  </TableCell>
                  {events.map((e) => {
                    const on = !!rule.events?.[e.type]
                    return (
                      <TableCell key={e.type} className="px-2 py-2 text-center align-middle">
                        <Switch
                          aria-label={`Toggle ${e.label} for ${appName} / ${variantName}`}
                          checked={on}
                          onCheckedChange={() => onToggle(rule, e.type)}
                          disabled={busy || anySaving}
                        />
                      </TableCell>
                    )
                  })}
                  <TableCell className="px-2 py-2 text-center align-middle">
                    <Button variant="bare"
                      type="button"
                      onPress={() => onRemove(rule)}
                      disabled={busy || anySaving}
                      title="Remove this row"
                      aria-label={`Remove row ${appName} / ${variantName}`}
                      className="text-destructive opacity-70 hover:opacity-100 disabled:opacity-40"
                    >
                      ✕
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
      <div className="mt-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onPress={onAddMore}
          disabled={busy || anySaving}
        >
          + Add a row
        </Button>
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        Each row stands alone. Events from any (app, variant) pair not listed
        here drop for this channel, and a run type whose checkbox is not
        selected drops too — including newly-added apps, newly-added variants,
        and any run types you haven't selected explicitly.
      </p>
    </div>
  )
}

// ── Bulk picker ─────────────────────────────────────────────────────────

function BulkPickerInline({
  pairs,
  takenKeys,
  busy,
  onCancel,
  onAdd,
}: {
  pairs: AppVariantPair[]
  takenKeys: Set<string>
  busy: boolean
  onCancel: () => void
  onAdd: (
    selected: ReadonlyArray<{ pair: AppVariantPair; runTypes: RunType[] }>,
  ) => void
}) {
  // Per-pair selection state — the customer ticks the pair (the row
  // checkbox in the leftmost column) AND ticks one or both run-type
  // boxes. A pair counts as "selected" only when at least one run
  // type is on AND the pair isn't already added.
  const [picks, setPicks] = useState<Map<string, Set<RunType>>>(new Map())

  const alreadyCount = pairs.filter((p) => takenKeys.has(keyOf(p))).length

  const togglePairRunType = useCallback((key: string, rt: RunType) => {
    setPicks((m) => {
      const next = new Map(m)
      const set = new Set(next.get(key) ?? [])
      if (set.has(rt)) set.delete(rt)
      else set.add(rt)
      if (set.size === 0) next.delete(key)
      else next.set(key, set)
      return next
    })
  }, [])

  const clear = useCallback(() => setPicks(new Map()), [])

  // The selected pairs are those that have AT LEAST ONE run type
  // ticked AND aren't already on the channel. The Add button uses
  // this same predicate so disabled-state matches what would be sent.
  const selectedPayload = useMemo<
    Array<{ pair: AppVariantPair; runTypes: RunType[] }>
  >(() => {
    const out: Array<{ pair: AppVariantPair; runTypes: RunType[] }> = []
    for (const p of pairs) {
      const k = keyOf(p)
      if (takenKeys.has(k)) continue
      const set = picks.get(k)
      if (!set || set.size === 0) continue
      out.push({ pair: p, runTypes: [...set] })
    }
    return out
  }, [pairs, takenKeys, picks])

  const handleAdd = useCallback(() => {
    onAdd(selectedPayload)
  }, [selectedPayload, onAdd])

  return (
    <div className="mt-4 rounded-md border p-4">
      <h3 className="text-sm font-semibold">
        Pick which (app, variant) pairs to add — and which run types per pair
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        Every row you add will start with the three default-on events checked
        (failed, regressed, schedule failed). You can change that per row
        after the rows are added. Select at least one run type for each pair
        you want to add.
      </p>
      <div className="mt-3 max-h-72 overflow-y-auto rounded border">
        <Table aria-label="App and variant pairs" containerClassName="overflow-visible">
          <TableHeader className="border-0 bg-muted/40 text-xs">
            <TableRow>
              <TableHead className="h-auto px-2 py-2 text-foreground">App</TableHead>
              <TableHead className="h-auto px-2 py-2 text-foreground">Variant</TableHead>
              {RUN_TYPES.map((rt) => (
                <TableHead key={rt} id={rt} className="h-auto px-2 py-2 text-center text-foreground">
                  {runTypeDisplayLabel(rt)}
                </TableHead>
              ))}
              <TableHead className="h-auto px-2 py-2" aria-label="Already added" />
            </TableRow>
          </TableHeader>
          {/* Rows draw the line above them, the last one too; the empty
              message draws none. */}
          <TableBody className={pairs.length > 0 ? '[&>tr:last-child]:border-t' : undefined}>
            {pairs.map((p) => {
              const k = keyOf(p)
              const taken = takenKeys.has(k)
              const ticked = picks.get(k) ?? new Set<RunType>()
              return (
                <TableRow
                  key={k}
                  id={k}
                  className={cn('border-b-0 border-t hover:bg-transparent', taken && 'bg-muted/30 text-muted-foreground')}
                >
                  <TableCell className="px-2 py-1.5">{p.applicationName}</TableCell>
                  <TableCell className="px-2 py-1.5">{p.variantName}</TableCell>
                  {RUN_TYPES.map((rt) => {
                    const isOn = ticked.has(rt)
                    return (
                      <TableCell key={rt} className="px-2 py-1.5 text-center">
                        <Checkbox
                          checked={taken || isOn}
                          disabled={taken || busy}
                          onCheckedChange={() => togglePairRunType(k, rt)}
                          aria-label={`Add row for ${p.applicationName} / ${p.variantName} / ${runTypeDisplayLabel(rt)}`}
                        />
                      </TableCell>
                    )
                  })}
                  <TableCell className="px-2 py-1.5 text-right text-[10px] uppercase tracking-wider">
                    {taken && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-semibold text-muted-foreground">
                        already added
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
            {pairs.length === 0 && (
              <TableRow id="none" className="border-0 hover:bg-transparent">
                <TableCell colSpan={3 + RUN_TYPES.length} className="px-4 py-6 text-center text-sm text-muted-foreground">
                  No (app, variant) pairs in this workspace yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <div className="mt-3 flex items-center justify-between text-xs">
        <div className="text-muted-foreground">
          {selectedPayload.length} pair{selectedPayload.length === 1 ? '' : 's'} selected · {alreadyCount} already in this channel
        </div>
        <div className="flex gap-2">
          {selectedPayload.length > 0 && (
            <Button variant="bare"
              type="button"
              onPress={clear}
              disabled={busy}
              className="text-muted-foreground underline hover:no-underline"
            >
              Clear selection
            </Button>
          )}
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onPress={onCancel} disabled={busy} size="sm">
          Cancel
        </Button>
        <Button
          variant="default"
          onPress={handleAdd}
          disabled={busy || selectedPayload.length === 0}
          size="sm"
        >
          {selectedPayload.length === 0
            ? 'Add rows'
            : `Add ${selectedPayload.length} row${selectedPayload.length === 1 ? '' : 's'}`}
        </Button>
      </div>
    </div>
  )
}

/** Pair-key used by the picker's dimming logic and by the matrix's
 * "already added" check. Matches the backend's intra-request dedupe
 * key exactly so the client and server agree on what counts as a
 * duplicate. `runTypes` is per-row state, not part of the row's
 * identity. */
function keyOf(p: AppVariantPair): string {
  return `${p.applicationId}::${p.variantId}`
}

/** Resolve the Application id regardless of whether the wire shape
 * carries `id` (post-normalize) or `_id`. */
function getAppId(app: Application): string {
  const a = app as Application & { _id?: string; id?: string }
  return String(a.id ?? a._id ?? '')
}

/** Same for Variant. */
function getVariantId(v: Variant): string {
  const vv = v as Variant & { _id?: string; id?: string }
  return String(vv.id ?? vv._id ?? '')
}
