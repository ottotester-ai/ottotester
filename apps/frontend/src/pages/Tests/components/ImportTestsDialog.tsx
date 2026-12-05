/**
 * ImportTestsDialog — import a variant's tests from an export: the locked
 * zip Export Tests makes, on this install or another one.
 *
 * The tester picks the variant to import into, which starts on
 * the one the page shows, and drops the export. Then they type its
 * passphrase and unlock it. Nothing inside the export is shown until the
 * server has opened it. Then the summary says what the import would do:
 * new and replaced tests, the tests only the target has, the Test Data and
 * logins added or kept, and each test held back, with its reason. An export
 * from a newer OttoTester says so. A reason the import can't go ahead is
 * worded as Copy's, with Import in place of Copy.
 *
 * The server works it all out. The file and the passphrase go again with
 * Import, since the server keeps nothing from the upload in between. Each
 * unlock is numbered, and a reply to one that is no longer the latest, after
 * Change or closing, is ignored, so one file's summary never shows for
 * another. The page mounts the dialog only while it is open, so each opening
 * starts on the variant the page shows.
 * Follows `CopyTestsDialog`: local state only, reset on close, and a
 * production target asks for its name through `TypedConfirmDialog`.
 */
import { useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Database, FileArchive, KeyRound, Lock, Plus, Repeat, ShieldCheck } from 'lucide-react'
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
  PasswordInput,
  SearchableSelect,
  type SearchableSelectOption,
} from '@/components/ui'
import { TypedConfirmDialog } from '@/components/ConfirmDialog'
import { FileDropArea } from '@/components/FileDropArea'
import { humanizeBytes } from '@/components/FileCellUploader'
import { testCasesAPI, CopyTestsError, type CopyBlock, type ImportPreview, type ImportTestsResult } from '@/lib/api'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import type { Variant } from '@/types'

export interface ImportTestsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  applicationId: string
  /** Every variant of the app; any can be imported into. */
  variants: Variant[]
  /** The variant the page shows, which Into starts on. */
  initialTargetId: string
  /** After an import lands, with what the page's message needs. */
  onImported: (result: ImportTestsResult & { target: Variant }) => void
}

/** "1 test", "24 tests"; or with another noun, "18 new tests". */
function count(n: number, noun = 'test'): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

/** Names in bold, joined in words: "<b>A</b> and <b>B</b>". */
function boldList(items: readonly string[]) {
  return items.map((n, i) => (
    <span key={n}>
      {i > 0 && (i === items.length - 1 ? ' and ' : ', ')}
      <b>{n}</b>
    </span>
  ))
}

/** "Payment cards: its script is missing" reads after a name and a colon. */
function afterColon(reason: string): string {
  return reason.charAt(0).toLowerCase() + reason.slice(1)
}

export function ImportTestsDialog({
  open,
  onOpenChange,
  applicationId,
  variants,
  initialTargetId,
  onImported,
}: ImportTestsDialogProps) {
  const tz = useUserTimezone()
  const [targetId, setTargetId] = useState(initialTargetId)
  const [file, setFile] = useState<File | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [unlocking, setUnlocking] = useState(false)
  const [wrongPassphrase, setWrongPassphrase] = useState(false)
  /** Why the file can't be imported at all: not an export, or too large. */
  const [refusal, setRefusal] = useState<string | null>(null)
  /** The file is a zip of Playwright tests: not locked, and not an export. */
  const [playwrightTests, setPlaywrightTests] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [importing, setImporting] = useState(false)
  /** The latest unlock. A reply to an earlier one is dropped. */
  const unlockAttempt = useRef(0)

  const target = variants.find(v => v.id === targetId) ?? null
  const targetName = target?.name ?? ''

  function clearFile() {
    unlockAttempt.current += 1
    setUnlocking(false)
    setFile(null)
    setPassphrase('')
    setPreview(null)
    setWrongPassphrase(false)
    setRefusal(null)
    setPlaywrightTests(false)
    setError(null)
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      // A passphrase never lingers: each opening starts fresh.
      clearFile()
      setConfirming(false)
      setTargetId(initialTargetId)
    } else {
      setTargetId(initialTargetId)
    }
    onOpenChange(next)
  }

  function pickFile(files: File[]) {
    const picked = files[0]
    if (!picked) return
    clearFile()
    setFile(picked)
    void sayIfPlaywrightTests(picked)
  }

  /** A zip of Playwright tests isn't an export, and has no passphrase to
   * type: the server says where it goes, before one is asked for. A zip
   * that isn't one, or a failed check, leaves the passphrase to do its job.
   * A server busy with other imports says so now. */
  async function sayIfPlaywrightTests(picked: File) {
    if (!target) return
    const attempt = unlockAttempt.current
    const note = await testCasesAPI.playwrightTestsNote(applicationId, target.id, picked).catch((e: unknown) => {
      if (e instanceof CopyTestsError && e.code === 'busy' && attempt === unlockAttempt.current) setError(e.message)
      return null
    })
    if (note && attempt === unlockAttempt.current) {
      setPlaywrightTests(true)
      setRefusal(note)
    }
  }

  async function unlock() {
    if (!file || !target || passphrase === '' || unlocking) return
    const attempt = ++unlockAttempt.current
    setUnlocking(true)
    setWrongPassphrase(false)
    setRefusal(null)
    setError(null)
    try {
      const result = await testCasesAPI.previewImport(applicationId, target.id, file, passphrase)
      if (attempt === unlockAttempt.current) setPreview(result)
    } catch (e) {
      if (attempt !== unlockAttempt.current) return
      if (e instanceof CopyTestsError && e.code === 'wrongPassphrase') setWrongPassphrase(true)
      else if (e instanceof CopyTestsError && (e.code === 'notAnExport' || e.code === 'tooLarge')) setRefusal(e.message)
      else setError(e instanceof Error ? e.message : 'Could not read the export')
    } finally {
      if (attempt === unlockAttempt.current) setUnlocking(false)
    }
  }

  async function runImport(confirmName?: string) {
    if (!file || !target || !preview) return
    setImporting(true)
    setError(null)
    try {
      const result = await testCasesAPI.importTests(applicationId, target.id, file, passphrase, confirmName)
      onImported({ ...result, target })
      handleOpenChange(false)
    } catch (e) {
      setConfirming(false)
      if (e instanceof CopyTestsError && e.code === 'historyNotSaved') {
        setPreview(null)
        setError(`${targetName}'s tests couldn't be saved to version history, so nothing was imported. Try again in a minute.`)
      } else if (e instanceof CopyTestsError && e.blocks) {
        setPreview({ ...preview, blocks: e.blocks })
      } else {
        setError(e instanceof Error ? e.message : 'Could not import the tests')
      }
    } finally {
      setImporting(false)
    }
  }

  const variantOptions: SearchableSelectOption[] = variants.map(v => ({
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

  /** Copy's reasons, with Import in place of Copy. */
  function blockInWords(b: CopyBlock): string {
    switch (b.kind) {
      case 'sourceNameRepeated':
        return `Two tests in the export are named ${b.name}. Rename one where it was made, export again, then import.`
      case 'targetNameRepeated':
        return `Two tests on ${targetName} are named ${b.name}. Rename one, then import.`
      case 'labelHeldElsewhere':
        return `${targetName}'s test ${b.targetTestName} already provides ${b.label}, which the export's ${b.sourceTestName} provides. Only one test in a variant can provide it. Remove the label from one, then import.`
      case 'runGoing':
        return `A run is going on ${targetName}. Import when it finishes.`
      case 'copyGoing':
        return `Another copy into ${targetName} is still going. Import when it finishes.`
      case 'missingLogin':
        return `${targetName} has no login for ${b.role}, which ${count(b.testCount)} sign in as. Add one, then import.`
      case 'missingDataSet':
        return `${targetName} has no copy of the Test Data Set ${b.setName}, which ${count(b.testCount)} read. Add it, then import.`
      default:
        return ''
    }
  }

  const blocks = preview?.blocks ?? []
  const importCount = preview?.copyCount ?? 0
  const exportCount = importCount + (preview?.heldBack.length ?? 0)
  const canImport = Boolean(target && preview && blocks.length === 0 && importCount > 0 && !importing)
  const exportedOn = useMemo(() => {
    if (!preview) return ''
    const d = new Date(preview.export.exportedAt)
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { timeZone: tz, day: 'numeric', month: 'short', year: 'numeric' })
  }, [preview, tz])

  return (
    <>
      <Dialog open={open && !confirming} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Import Tests</DialogTitle>
            <DialogDescription>
              Pick an export file from another app, workspace or OttoTester install. Its tests, Test Data and logins are
              added here. Nothing already here is deleted. To add your own Playwright tests, use Add existing tests on the
              Proposed tab.
            </DialogDescription>
          </DialogHeader>

          <DialogBody className="space-y-4">
            {!file ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="import-tests-target" className="text-sm">Into</Label>
                  <SearchableSelect
                    id="import-tests-target"
                    value={targetId}
                    onChange={setTargetId}
                    options={variantOptions}
                    placeholder="Pick a variant"
                    searchPlaceholder="Search variants..."
                    optionClassName="font-sans"
                    aria-label="Into"
                  />
                </div>
                <FileDropArea
                  multiple={false}
                  accept=".zip,application/zip"
                  title="Drop the export here, or"
                  linkText="choose a file"
                  onFiles={pickFile}
                />
              </>
            ) : (
              <div className="flex items-center gap-3 rounded-md border px-3 py-2">
                {preview || playwrightTests
                  ? <FileArchive className="h-5 w-5 flex-none text-muted-foreground" aria-hidden="true" />
                  : <Lock className="h-5 w-5 flex-none text-muted-foreground" aria-hidden="true" />}
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold truncate">{file.name}</div>
                  <div className="text-xs text-muted-foreground truncate">
                    {preview
                      ? [preview.export.applicationName, preview.export.variantName, count(exportCount), exportedOn].filter(Boolean).join(' · ')
                      : `${humanizeBytes(file.size)} · ${playwrightTests ? 'Playwright tests' : 'locked'}`}
                  </div>
                </div>
                <button type="button" className="text-sm text-primary underline-offset-2 hover:underline" onClick={clearFile} disabled={importing}>
                  Change
                </button>
              </div>
            )}

            {file && !preview && !refusal && (
              <div className="space-y-1">
                <Label htmlFor="import-passphrase">Passphrase</Label>
                <div className="flex items-center gap-2">
                  <div className="flex-1">
                    <PasswordInput
                      id="import-passphrase"
                      value={passphrase}
                      onChange={(e) => {
                        setPassphrase(e.target.value)
                        setWrongPassphrase(false)
                      }}
                      autoComplete="off"
                      revealLabel="passphrase"
                      aria-invalid={wrongPassphrase || undefined}
                      aria-describedby={wrongPassphrase ? 'import-passphrase-error' : undefined}
                      className={wrongPassphrase ? 'border-destructive' : undefined}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void unlock()
                      }}
                      autoFocus
                    />
                  </div>
                  <Button variant="outline" onClick={() => void unlock()} disabled={passphrase === '' || unlocking}>
                    {unlocking ? 'Unlocking…' : 'Unlock'}
                  </Button>
                </div>
                {wrongPassphrase && (
                  <p id="import-passphrase-error" className="text-xs text-destructive">Wrong passphrase.</p>
                )}
              </div>
            )}

            {refusal && (
              <div className="border bg-destructive/10 text-destructive text-sm px-3 py-2 rounded" role="alert">{refusal}</div>
            )}
            {error && (
              <div className="border bg-destructive/10 text-destructive text-sm px-3 py-2 rounded" role="alert">{error}</div>
            )}

            {preview && (
              <p className="flex items-center gap-1.5 text-sm text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Unlocked.
              </p>
            )}

            {preview?.export.madeByNewer && (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 px-3 py-2.5 text-sm">
                <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-4 w-4" aria-hidden="true" /> Made by a newer OttoTester
                </div>
                <div className="mt-0.5">Anything this install doesn't know about is left out.</div>
              </div>
            )}

            {preview && blocks.length > 0 && (
              <ul className="rounded-md border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 px-3 py-2.5 text-sm list-disc pl-8 space-y-1.5">
                {blocks.map((b, i) => <li key={`${b.kind}-${i}`}>{blockInWords(b)}</li>)}
              </ul>
            )}

            {preview && blocks.length === 0 && (
              <div className="rounded-md border bg-muted/30 px-3 py-2.5 space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">On {targetName}</div>
                <ul className="space-y-1.5 text-sm">
                  {preview.newTests.length > 0 && (
                    <li className="flex gap-2"><Plus className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" aria-hidden="true" />
                      <span><b>{count(preview.newTests.length, 'new test')}</b></span>
                    </li>
                  )}
                  {preview.replacedTests.length > 0 && (
                    <li className="flex gap-2"><Repeat className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" aria-hidden="true" />
                      <span><b>{count(preview.replacedTests.length)} replaced.</b> Their old versions stay in history.</span>
                    </li>
                  )}
                  {preview.onlyOnTarget.length > 0 && (
                    <li className="flex gap-2"><ShieldCheck className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" aria-hidden="true" />
                      <span><b>{count(preview.onlyOnTarget.length)} only {targetName} has</b> {preview.onlyOnTarget.length === 1 ? 'stays as it is' : 'stay as they are'}.</span>
                    </li>
                  )}
                  {(preview.sets.added.length > 0 || preview.sets.kept.length > 0) && (
                    <li className="flex gap-2"><Database className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" aria-hidden="true" />
                      <span>
                        {preview.sets.added.length > 0 && (
                          <>Test Data {boldList(preview.sets.added)} {preview.sets.added.length === 1 ? 'is' : 'are'} added. </>
                        )}
                        {preview.sets.kept.length > 0 && (
                          <>{preview.sets.added.length === 0 && 'Test Data '}{boldList(preview.sets.kept)} {preview.sets.kept.length === 1 ? 'stays as' : 'stay as'} {targetName} has {preview.sets.kept.length === 1 ? 'it' : 'them'}.</>
                        )}
                      </span>
                    </li>
                  )}
                  {(preview.logins.added.length > 0 || preview.logins.kept.length > 0) && (
                    <li className="flex gap-2"><KeyRound className="h-3.5 w-3.5 mt-1 flex-none text-muted-foreground" aria-hidden="true" />
                      <span>
                        {preview.logins.added.length > 0 && (
                          <>Login {boldList(preview.logins.added)} {preview.logins.added.length === 1 ? 'is' : 'are'} added. </>
                        )}
                        {preview.logins.kept.length > 0 && (
                          <>{preview.logins.added.length === 0 && 'Login '}{boldList(preview.logins.kept)} {preview.logins.kept.length === 1 ? 'stays as' : 'stay as'} {targetName} has {preview.logins.kept.length === 1 ? 'it' : 'them'}.</>
                        )}
                      </span>
                    </li>
                  )}
                  {preview.heldBack.length > 0 && (
                    <li className="flex gap-2"><AlertTriangle className="h-3.5 w-3.5 mt-1 flex-none text-amber-600" aria-hidden="true" />
                      <span>
                        <b>{count(preview.heldBack.length)} held back.</b>{' '}
                        {preview.heldBack.map(h => `${h.name}: ${afterColon(h.reason)}`).join(' ')}
                      </span>
                    </li>
                  )}
                </ul>
              </div>
            )}
          </DialogBody>

          <DialogFooter>
            <Button variant="outline" onClick={() => handleOpenChange(false)} disabled={importing}>Cancel</Button>
            <Button
              disabled={!canImport}
              onClick={() => (target?.status === 'production' ? setConfirming(true) : void runImport())}
            >
              {importing ? 'Importing…' : preview ? `Import ${count(importCount)}` : 'Import'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {target && (
        <TypedConfirmDialog
          open={confirming}
          onClose={() => setConfirming(false)}
          title={`Import ${count(importCount)} into ${targetName}?`}
          description={`${targetName}'s next scheduled run uses the imported tests.`}
          expectedPhrase={targetName}
          confirmLabel={`Import ${count(importCount)}`}
          onConfirm={() => runImport(targetName)}
          busy={importing}
        />
      )}
    </>
  )
}

