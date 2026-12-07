/**
 * CopyTestsDialog — copy tests, with their scripts, from this variant to
 * another variant of the same app.
 *
 * Opened from the Tests page's all-tests icons. The tester picks where to
 * copy and which tests; the dialog asks the server what the copy would do
 * and shows it before anything changes: new and replaced tests, the tests
 * only the target has, what comes along, and anything that blocks the copy.
 * A production target asks for its name to be typed, through the shared
 * `TypedConfirmDialog`.
 *
 * The server works the copy out, not this dialog. Every change of target,
 * tests or sign-in choice asks again, so what the dialog shows is what
 * Copy does.
 *
 * When the target lacks a login or a Test Data copy the tests need, the
 * dialog offers the Test Data import from the source (the same one the
 * Test Data page runs), then asks again. A production source asks for its
 * name first, since its passwords would spread to the target.
 *
 * Follows `NewSuiteDialog`: local state only, reset on close, one call on
 * the action button.
 */
import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Link2, Plus, Repeat, ShieldCheck } from 'lucide-react'
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  SearchableSelect,
  type SearchableSelectOption,
  Checkbox,
  RadioGroup,
  Radio,
  SearchField,
  SPLIT_PANEL_CLASS,
  useSplitDisclosure,
} from '@/components/ui'
import { TypedConfirmDialog } from '@/components/ConfirmDialog'
import { testCasesAPI, testDataAPI, CopyTestsError, type CopyBlock, type CopyPreview } from '@/lib/api'
import { importMessage } from '@/lib/importTestDataMessage'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import type { PlanTestCase, TestSuite, Variant } from '@/types'

export interface CopyTestsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  applicationId: string
  /** The variant the tests come from: the one the page shows. */
  source: Pick<Variant, 'id' | 'name'>
  /** Every variant of the app. The source is left out of the list. */
  variants: Variant[]
  cases: PlanTestCase[]
  suites: TestSuite[]
  /** May import Test Data into the target. Without it, the dialog names
   * what is missing but offers no import. */
  canImportTestData: boolean
  /** May change credentials, so an import copies logins too. */
  canCopyCredentials: boolean
  /** After a copy lands, with what the page's message needs. */
  onCopied: (copy: { copyId: string; added: number; replaced: number; target: Variant }) => void
}

/** "1 test", "24 tests"; or with another noun, "3 new tests". */
function count(n: number, noun = 'test'): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

function tests(n: number): string {
  return count(n)
}

/** "Admin", "Admin and Shopper", "Admin, Shopper and Reviewer". */
function inWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** A sign-in helper: a setup step that signs a role in, with no Provides
 * label. The picker lists tests; helpers come along on their own. */
function isSignInHelper(c: PlanTestCase): boolean {
  return c.type === 'fixture' && Boolean(c.role) && !c.stateId
}

export function CopyTestsDialog({
  open,
  onOpenChange,
  applicationId,
  source,
  variants,
  cases,
  suites,
  canImportTestData,
  canCopyCredentials,
  onCopied,
}: CopyTestsDialogProps) {
  const tz = useUserTimezone()
  const [targetId, setTargetId] = useState('')
  const [mode, setMode] = useState<'all' | 'pick'>('all')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')
  const [replaceHelpers, setReplaceHelpers] = useState(false)
  const [preview, setPreview] = useState<CopyPreview | null>(null)
  const [checking, setChecking] = useState(false)
  const [showOnlyOnTarget, setShowOnlyOnTarget] = useState(false)
  // The Show / Hide button and its list sit apart inside a sentence, so
  // they're linked through useSplitDisclosure.
  const onlyOnTargetList = useSplitDisclosure<HTMLUListElement>({
    expanded: showOnlyOnTarget,
    onExpandedChange: setShowOnlyOnTarget,
  })
  const [confirming, setConfirming] = useState(false)
  const [copying, setCopying] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmingImport, setConfirmingImport] = useState(false)
  const [importing, setImporting] = useState(false)
  /** What the last import copied, in words, until the target changes. */
  const [imported, setImported] = useState<{ title: string; description: string; stopped: boolean } | null>(null)
  /** Bumped after an import, so the copy is checked again. */
  const [checkAgain, setCheckAgain] = useState(0)

  const targets = useMemo(() => variants.filter(v => v.id !== source.id), [variants, source.id])
  const sourceIsProduction = variants.find(v => v.id === source.id)?.status === 'production'
  const target = targets.find(v => v.id === targetId) ?? null
  const pickable = useMemo(() => cases.filter(c => !isSignInHelper(c)), [cases])

  function reset() {
    setTargetId('')
    setMode('all')
    setPicked(new Set())
    setSearch('')
    setReplaceHelpers(false)
    setPreview(null)
    setShowOnlyOnTarget(false)
    setConfirming(false)
    setError(null)
    setConfirmingImport(false)
    setImported(null)
  }

  function handleOpenChange(next: boolean) {
    if (!next) reset()
    onOpenChange(next)
  }

  // Ask the server what this copy would do whenever its inputs change.
  const pickedKey = [...picked].sort().join(',')
  useEffect(() => {
    if (!open || !targetId || (mode === 'pick' && picked.size === 0)) {
      setPreview(null)
      return
    }
    let cancelled = false
    setChecking(true)
    setError(null)
    const handle = setTimeout(() => {
      testCasesAPI.previewCopy(applicationId, source.id, targetId, {
        ...(mode === 'pick' ? { testCaseIds: [...picked] } : {}),
        replaceSignInHelpers: replaceHelpers,
      })
        .then(p => { if (!cancelled) setPreview(p) })
        .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not check the copy') })
        .finally(() => { if (!cancelled) setChecking(false) })
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(handle)
    }
    // `pickedKey` stands for `picked`, so a new Set with the same tests
    // doesn't ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, applicationId, source.id, targetId, mode, pickedKey, replaceHelpers, checkAgain])

  // An import's message is about one target; picking another clears it.
  useEffect(() => { setImported(null) }, [targetId])

  const variantOptions: SearchableSelectOption[] = targets.map(v => ({
    value: v.id,
    label: v.name,
    searchText: `${v.name} ${v.status} ${v.baseUrl ?? ''}`,
    trailing: (
      <span className="flex items-center gap-2 min-w-0">
        {v.status && <Badge variant={v.status as never} className="text-[10px] px-1.5 py-0">{v.status}</Badge>}
        <span className="font-mono text-[11px] text-muted-foreground truncate">{v.baseUrl}</span>
      </span>
    ),
  }))

  // The picker, grouped by suite as the sidebar groups it. A test in two
  // suites shows under each; ticking it in one ticks it in both.
  const comesAlong = useMemo(() => {
    const m = new Map<string, number>()
    for (const c of preview?.comingAlong ?? []) if (c.kind === 'prerequisite') m.set(c.sourceId, c.neededBy)
    return m
  }, [preview])
  const groups = useMemo(() => {
    const q = search.trim().toLowerCase()
    const shown = pickable.filter(c => !q || c.name.toLowerCase().includes(q))
    const out: Array<{ key: string; label: string; cases: PlanTestCase[] }> = []
    const inSuite = new Set<string>()
    for (const s of suites) {
      const members = shown.filter(c => s.testCaseIds.includes(c.id))
      for (const c of members) inSuite.add(c.id)
      if (members.length > 0) out.push({ key: s.id, label: s.name, cases: members })
    }
    const rest = shown.filter(c => !inSuite.has(c.id))
    if (rest.length > 0) out.push({ key: '(no suite)', label: '(no suite)', cases: rest })
    return out
  }, [pickable, suites, search])

  const shownIds = useMemo(() => [...new Set(groups.flatMap(g => g.cases.map(c => c.id)))], [groups])

  function toggle(id: string) {
    setPicked(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function runCopy(confirmName?: string) {
    if (!target || !preview) return
    setCopying(true)
    setError(null)
    try {
      const result = await testCasesAPI.copyTo(applicationId, source.id, target.id, {
        ...(mode === 'pick' ? { testCaseIds: [...picked] } : {}),
        replaceSignInHelpers: replaceHelpers,
        ...(confirmName ? { confirmName } : {}),
      })
      onCopied({ ...result, target })
      handleOpenChange(false)
    } catch (e) {
      setConfirming(false)
      if (e instanceof CopyTestsError && e.code === 'historyNotSaved') {
        setPreview(null)
        setError(`${target.name}'s tests couldn't be saved to version history, so nothing was copied. Try again in a minute.`)
      } else if (e instanceof CopyTestsError && e.blocks && preview) {
        setPreview({ ...preview, blocks: e.blocks })
      } else {
        setError(e instanceof Error ? e.message : 'Could not copy the tests')
      }
    } finally {
      setCopying(false)
    }
  }

  /** Import the source's Test Data into the target, the same import the
   * Test Data page runs, then check the copy again. An import that
   * stopped partway still returns what it copied, so its message is shown
   * either way. */
  async function runImport(confirmName?: string) {
    if (!target) return
    setImporting(true)
    setError(null)
    try {
      const result = await testDataAPI.importFrom(target.id, source.id, confirmName)
      setImported({ ...importMessage(result, source.name, target.name), stopped: Boolean(result.stoppedAt) })
      setConfirmingImport(false)
      setCheckAgain(n => n + 1)
    } catch (e) {
      setConfirmingImport(false)
      setError(e instanceof Error ? e.message : 'Could not import the Test Data')
    } finally {
      setImporting(false)
    }
  }

  const blocks = preview?.blocks ?? []
  const missing = blocks.filter(b => b.kind === 'missingLogin' || b.kind === 'missingDataSet')
  const otherBlocks = blocks.filter(b => b.kind !== 'missingLogin' && b.kind !== 'missingDataSet')
  const copyCount = preview?.copyCount ?? (mode === 'all' ? pickable.length : picked.size)
  const canCopy = Boolean(target && preview && !checking && blocks.length === 0 && preview.copyCount > 0 && !copying && !importing)
  const targetName = target?.name ?? ''
  // The import copies sets for anyone who may change Test Data, and logins
  // only for someone who may also change credentials. Offer it only when
  // it would add something the copy is missing.
  const missingSet = missing.some(b => b.kind === 'missingDataSet')
  const missingLogin = missing.some(b => b.kind === 'missingLogin')
  const importHelps = canImportTestData && (missingSet || (missingLogin && canCopyCredentials))

  function blockInWords(b: CopyBlock): string {
    switch (b.kind) {
      case 'sourceNameRepeated':
        return `Two tests on ${source.name} are named ${b.name}. Rename one, then copy.`
      case 'targetNameRepeated':
        return `Two tests on ${targetName} are named ${b.name}. Rename one, then copy.`
      case 'labelHeldElsewhere':
        return `${targetName}'s test ${b.targetTestName} already provides ${b.label}, which ${source.name}'s ${b.sourceTestName} provides. Only one test in a variant can provide it. Remove the label from one, then copy.`
      case 'runGoing':
        return `A run is going on ${targetName}. Copy when it finishes.`
      case 'copyGoing':
        return `Another copy into ${targetName} is still going. Copy when it finishes.`
      default:
        return ''
    }
  }

  const replacedPrerequisites = (preview?.comingAlong ?? []).filter(c => c.replaces)
  const replacedPrereqIds = new Set(replacedPrerequisites.map(c => c.sourceId))
  const replacedOthers = (preview?.replacedTests ?? []).filter(r => !replacedPrereqIds.has(r.sourceId))
  const newCount = preview?.newTests.length ?? 0
  const allNewArePicked = mode === 'pick' && preview !== null
    && newCount === preview.pickedCount && preview.newTests.every(t => picked.has(t.sourceId))

  return (
    <>
      <Dialog open={open && !confirming && !confirmingImport} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Copy Tests to another variant</DialogTitle>
            <DialogDescription>
              Copies tests and their scripts from {source.name}. Use it when the other variant now runs the same build.
            </DialogDescription>
          </DialogHeader>

          <DialogBody className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="copy-tests-target" className="text-sm">Copy to</Label>
              <SearchableSelect
                id="copy-tests-target"
                value={targetId}
                onChange={setTargetId}
                options={variantOptions}
                placeholder="Pick a variant"
                searchPlaceholder="Search variants..."
                optionClassName="font-sans"
                aria-label="Copy to"
              />
            </div>

            {target && (
              <div className="space-y-1.5">
                <RadioGroup
                  label="Which tests"
                  labelClassName="mb-1.5"
                  orientation="horizontal"
                  listClassName="items-center gap-5"
                  value={mode}
                  onChange={(v) => setMode(v as typeof mode)}
                >
                  <Radio value="all" className="cursor-pointer">
                    All tests <span className="text-xs text-muted-foreground tabular-nums">{pickable.length}</span>
                  </Radio>
                  <Radio value="pick" className="cursor-pointer">
                    Pick tests
                    {mode === 'pick' && picked.size > 0 && (
                      <span className="text-xs text-muted-foreground tabular-nums">{picked.size} picked</span>
                    )}
                  </Radio>
                </RadioGroup>
                {mode === 'pick' && (
                  <div className="border rounded-md overflow-hidden">
                    <div className="flex items-center gap-2 px-3 py-1.5 border-b">
                      <Checkbox aria-label="Pick every test shown"
                        checked={shownIds.length > 0 && shownIds.every(id => picked.has(id))}
                        indeterminate={shownIds.some(id => picked.has(id)) && !shownIds.every(id => picked.has(id))}
                        onCheckedChange={on => setPicked(prev => {
                          const next = new Set(prev)
                          for (const id of shownIds) {
                            if (on) next.add(id)
                            else next.delete(id)
                          }
                          return next
                        })} />
                      <div className="flex-1">
                        <SearchField value={search} onChange={setSearch} placeholder="Search tests..." />
                      </div>
                    </div>
                    <div className="max-h-56 overflow-y-auto divide-y">
                      {groups.map(g => (
                        <div key={g.key}>
                          <div className="px-3 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{g.label}</div>
                          {g.cases.map(c => {
                            const along = !picked.has(c.id) && comesAlong.has(c.id)
                            return (
                              <Checkbox key={`${g.key}-${c.id}`} labelClassName="flex px-3 py-1.5 hover:bg-muted/40 cursor-pointer"
                                  checked={picked.has(c.id) || along} disabled={along}
                                  onCheckedChange={() => toggle(c.id)}>
                                <span className="text-sm flex-1 truncate" title={c.name}>{c.name}</span>
                                {along && (
                                  <span className="text-[11px] text-muted-foreground">
                                    Comes along: {count(comesAlong.get(c.id) ?? 0, 'picked test')} need{comesAlong.get(c.id) === 1 ? 's' : ''} it
                                  </span>
                                )}
                              </Checkbox>
                            )
                          })}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {error && (
              <div className="border bg-destructive/10 text-destructive text-sm px-3 py-2 rounded" role="alert">{error}</div>
            )}

            {imported && (
              <div
                role="status"
                className={imported.stopped
                  ? 'border bg-destructive/10 text-destructive text-sm px-3 py-2 rounded'
                  : 'rounded-md border border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40 px-3 py-2 text-sm'}
              >
                <div className="font-semibold">{imported.title}</div>
                <div className="mt-0.5">{imported.description}</div>
              </div>
            )}

            {target && checking && !preview && (
              <p className="text-xs text-muted-foreground">Checking {targetName}…</p>
            )}

            {preview && missing.length > 0 && (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 px-3 py-2.5 text-sm space-y-2">
                <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-4 w-4" />
                  {targetName} is missing what {tests(preview.missingForTests)} need{preview.missingForTests === 1 ? 's' : ''}
                </div>
                <ul className="list-disc pl-5 space-y-1">
                  {missing.map(b => b.kind === 'missingLogin' ? (
                    <li key={`login-${b.role}`}>A login for the role <b>{b.role}</b>. {tests(b.testCount)} sign{b.testCount === 1 ? 's' : ''} in as {b.role}.</li>
                  ) : b.kind === 'missingDataSet' ? (
                    <li key={`set-${b.setName}`}>A copy of the Test Data Set <b>{b.setName}</b>. {tests(b.testCount)} read{b.testCount === 1 ? 's' : ''} it.</li>
                  ) : null)}
                </ul>
                <p>Import them from {source.name}, then change any that differ on {targetName}.</p>
                {!canImportTestData ? (
                  <p>Only someone who can change Test Data on {targetName} can import them.</p>
                ) : missingLogin && !canCopyCredentials ? (
                  <p>Logins can only be imported by someone who can change credentials.</p>
                ) : null}
                {importHelps && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={importing || checking}
                    onPress={() => (sourceIsProduction ? setConfirmingImport(true) : void runImport())}
                  >
                    {importing ? 'Importing…' : `Import Test Data from ${source.name}`}
                  </Button>
                )}
              </div>
            )}

            {preview && otherBlocks.length > 0 && (
              <ul className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 px-3 py-2.5 text-sm list-disc pl-8 space-y-1.5">
                {otherBlocks.map((b, i) => <li key={`${b.kind}-${i}`}>{blockInWords(b)}</li>)}
              </ul>
            )}

            {preview && blocks.length === 0 && preview.production && preview.schedules.length > 0 && (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 px-3 py-2.5 text-sm space-y-2">
                <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-4 w-4" />
                  {targetName} runs these tests on a schedule
                </div>
                <ul className="list-disc pl-5 space-y-1">
                  {preview.schedules.map(s => (
                    <li key={s.name}>
                      <b>{s.name}</b>
                      {s.nextRunAt && `, next at ${new Date(s.nextRunAt).toLocaleString(undefined, { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' })}`}
                    </li>
                  ))}
                </ul>
                <p>The next run uses the copies, which start unverified on {targetName}.</p>
              </div>
            )}

            {preview && blocks.length === 0 && (
              <div className="rounded-md border bg-muted/30 px-3 py-2.5 space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">On {targetName}</div>
                <ul className="space-y-1.5 text-sm">
                  {newCount > 0 && (
                    <li className="flex gap-2"><Plus className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span>{allNewArePicked
                        ? <><b>{count(newCount, 'new test')}</b>: the {newCount} picked.</>
                        : <><b>{count(newCount, 'new test')}</b> {newCount === 1 ? 'is' : 'are'} added.</>}
                      </span>
                    </li>
                  )}
                  {replacedOthers.length > 0 && (
                    <li className="flex gap-2"><Repeat className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span><b>{tests(replacedOthers.length)} {replacedOthers.length === 1 ? 'is' : 'are'} replaced</b> by {source.name}'s version: the ones copied from these {source.name} tests before, or else with the same name. Their earlier version is saved to each test's history first.</span>
                    </li>
                  )}
                  {replacedPrerequisites.map(c => (
                    <li key={c.sourceId} className="flex gap-2"><Repeat className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span>
                        <b>{c.replaces!.name} is replaced</b> by {source.name}'s version, since the picked tests need it to run first.
                        {c.alsoNeededOnTarget.length > 0 && (
                          <> {c.alsoNeededOnTarget.length === 1 ? 'One test' : `${c.alsoNeededOnTarget.length} tests`} only {targetName} has need{c.alsoNeededOnTarget.length === 1 ? 's' : ''} it too and get{c.alsoNeededOnTarget.length === 1 ? 's' : ''} the new version: <b>{inWords(c.alsoNeededOnTarget)}</b>.</>
                        )}
                      </span>
                    </li>
                  ))}
                  {(preview.comingAlong ?? []).filter(c => c.kind === 'signIn' && !c.replaces).map(c => (
                    <li key={c.sourceId} className="flex gap-2"><Plus className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span><b>{c.name}</b> comes along, since {targetName} has no sign-in helper for its role.</span>
                    </li>
                  ))}
                  {mode === 'all' && preview.onlyOnTarget.length > 0 && (
                    <li className="flex gap-2"><ShieldCheck className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span>
                        <b>{tests(preview.onlyOnTarget.length)} only {targetName} has</b> {preview.onlyOnTarget.length === 1 ? 'is' : 'are'} left as {preview.onlyOnTarget.length === 1 ? 'it is' : 'they are'}.{' '}
                        <Button
                          ref={onlyOnTargetList.triggerRef}
                          {...onlyOnTargetList.triggerProps}
                          variant="bare"
                          className="text-primary underline underline-offset-2"
                        >
                          {showOnlyOnTarget ? 'Hide' : 'Show'}
                        </Button>
                        <ul
                          ref={onlyOnTargetList.panelRef}
                          {...onlyOnTargetList.panelProps}
                          className={`mt-1 list-disc pl-5 text-muted-foreground ${SPLIT_PANEL_CLASS}`}
                        >
                          {showOnlyOnTarget && preview.onlyOnTarget.map(n => <li key={n}>{n}</li>)}
                        </ul>
                      </span>
                    </li>
                  )}
                  {mode === 'pick' && preview.signIn.targetHas.length > 0 && !replaceHelpers && (
                    <li className="flex gap-2"><ShieldCheck className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span>{targetName} keeps <b>its own sign-in helper{preview.signIn.targetHas.length === 1 ? '' : 's'}</b> for {inWords(preview.signIn.targetHas)}.</span>
                    </li>
                  )}
                  {mode === 'all' && (preview.signIn.roles.length > 0 || preview.data.targetCopies > 0) && (
                    <li className="flex gap-2"><Link2 className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" />
                      <span>
                        Tests
                        {preview.signIn.roles.length > 0 && <> sign in with <b>{targetName}'s logins</b> for {inWords(preview.signIn.roles)}</>}
                        {preview.signIn.roles.length > 0 && preview.data.targetCopies > 0 && ', and'}
                        {preview.data.targetCopies > 0 && <> read <b>{targetName}'s copies</b> of {preview.data.targetCopies} Test Data Set{preview.data.targetCopies === 1 ? '' : 's'}</>}
                        .
                      </span>
                    </li>
                  )}
                </ul>
                {mode === 'all' && (
                  <p className="text-xs text-muted-foreground">
                    Copied tests start unverified. Run history, fix history and Agent Memory stay with {source.name}.
                  </p>
                )}
              </div>
            )}

            {preview && preview.signIn.targetHas.length > 0 && (
              <Checkbox labelClassName="flex items-start cursor-pointer text-sm" className="mt-0.5"
                checked={replaceHelpers} onCheckedChange={setReplaceHelpers}>
                <span>
                  Also replace {targetName}'s sign-in helper{preview.signIn.targetHas.length === 1 ? '' : 's'} for {inWords(preview.signIn.targetHas)} with {source.name}'s
                  <span className="block text-xs text-muted-foreground">
                    Select this when the new build changed how people sign in. Leave it clear when {targetName} signs in differently, for example with SSO.
                  </span>
                </span>
              </Checkbox>
            )}
          </DialogBody>

          <DialogFooter>
            <Button variant="outline" onPress={() => handleOpenChange(false)} disabled={copying}>Cancel</Button>
            <Button
              disabled={!canCopy}
              onPress={() => (target?.status === 'production' ? setConfirming(true) : void runCopy())}
            >
              {copying ? 'Copying…' : `Copy ${tests(copyCount)}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {target && (
        <TypedConfirmDialog
          open={confirming}
          onClose={() => setConfirming(false)}
          title={`Copy ${tests(copyCount)} to ${targetName}?`}
          description={`${targetName}'s next scheduled run uses the copies.`}
          expectedPhrase={targetName}
          confirmLabel={`Copy ${tests(copyCount)}`}
          onConfirm={() => runCopy(targetName)}
          busy={copying}
        />
      )}

      {target && (
        <TypedConfirmDialog
          open={confirmingImport}
          onClose={() => setConfirmingImport(false)}
          title={`Import Test Data from ${source.name}?`}
          description={canCopyCredentials
            ? `${source.name}'s passwords will be copied to ${targetName}. Anyone who can change Test Data on ${targetName} can use them. Change them after the import if ${targetName} should have its own.`
            : `${source.name} is a production variant. Its Test Data Sets will be copied to ${targetName}.`}
          expectedPhrase={source.name}
          confirmLabel="Import"
          onConfirm={() => runImport(source.name)}
          busy={importing}
        />
      )}
    </>
  )
}
