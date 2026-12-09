/**
 * AddExistingTestsDialog — add a team's existing Playwright tests as a
 * source of proposed tests: a zip of the suite's folder, read (never run)
 * to say how many tests it holds, then the choice of whether each test
 * file or each test becomes one proposed test.
 *
 * The counts come from the server's preview, which reads the zip and
 * saves nothing; Add sends the same zip with the choice. When some tests
 * may be missing, or missing checks, it says so before anything is added,
 * in the words the zip's row would use (`SourceCheckMessage`).
 *
 * One instance, held by the Tests page, so the Sources row's button and
 * the empty state's link open the same dialog. Its label and tooltip are
 * in `lib/existingTests.ts`, so the button's words live in one place.
 */
import { useRef, useState } from 'react'
import { ExternalLink, FileArchive, Loader2 } from 'lucide-react'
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
  RadioGroup,
  Radio,
} from '@/components/ui'
import { FileDropArea } from '@/components/FileDropArea'
import { SourceCheckMessage } from '@/components/SourceCheckMessage'
import { useToast } from '@/hooks/useToast'
import { applicationsAPI, type ExistingTestsPreview } from '@/lib/api'
import type { ProposePer } from '@/types'
import { ADD_EXISTING_TESTS_BETA_NOTE, ADD_EXISTING_TESTS_LABEL } from '@/lib/existingTests'
import { DOCS_BASE_URL } from '@/help/HelpPanel'

/** The help section on what makes a zip import cleanly. */
const IMPORT_TIPS_URL = `${DOCS_BASE_URL}/reference-docs/#tips-for-a-clean-import`

/** The choice selected when the window opens: the first one it lists. */
const DEFAULT_PER: ProposePer = 'file'

function Code({ children }: { children: string }) {
  return <code className="rounded bg-muted px-1 font-mono text-[0.85em]">{children}</code>
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

function fileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

export function AddExistingTestsDialog({
  open,
  onOpenChange,
  appId,
  onAdded,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  appId: string
  /** Called once the tests are added, so the page can show the new source. */
  onAdded: () => void | Promise<void>
}) {
  const toast = useToast()
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ExistingTestsPreview | null>(null)
  const [per, setPer] = useState<ProposePer>(DEFAULT_PER)
  const [reading, setReading] = useState(false)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The zip whose preview may be shown. A preview that comes back for a zip
  // already replaced (Change, or another drop) is ignored, so Add never
  // sends one zip with another's counts.
  const current = useRef<File | null>(null)

  function reset() {
    current.current = null
    setFile(null)
    setPreview(null)
    setPer(DEFAULT_PER)
    setReading(false)
    setAdding(false)
    setError(null)
  }

  function handleOpenChange(next: boolean) {
    if (adding) return
    if (!next) reset()
    onOpenChange(next)
  }

  async function pickFile(files: File[]) {
    const picked = files[0]
    if (!picked) return
    current.current = picked
    setFile(picked)
    setPreview(null)
    setError(null)
    setReading(true)
    try {
      const read = await applicationsAPI.previewExistingTests(appId, picked)
      if (current.current === picked) setPreview(read)
    } catch (err) {
      if (current.current === picked) setError(err instanceof Error ? err.message : "Couldn't read the zip. Try again.")
    } finally {
      if (current.current === picked) setReading(false)
    }
  }

  async function add() {
    if (!file || !preview) return
    setAdding(true)
    setError(null)
    try {
      await applicationsAPI.addExistingTests(appId, file, per)
      toast({ title: `Added ${file.name}`, description: 'Its proposed tests appear as it is read.', variant: 'success' })
      await onAdded()
      reset()
      onOpenChange(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't add the tests. Try again.")
      setAdding(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          {/* The badge is a block, so it sits beside the heading, not in it. */}
          <div className="flex items-center gap-2">
            <DialogTitle>{ADD_EXISTING_TESTS_LABEL}</DialogTitle>
            <Badge variant="statusOff">Beta</Badge>
          </div>
          <DialogDescription>
            Upload your Playwright tests, and OttoTester proposes a test for each one, and keeps its checks where it
            can. Your code is read, never run.
          </DialogDescription>
          <p className="text-xs text-muted-foreground">{ADD_EXISTING_TESTS_BETA_NOTE}</p>
        </DialogHeader>

        <DialogBody className="space-y-4">
          {!file ? (
            <>
              <FileDropArea
                multiple={false}
                accept=".zip,application/zip"
                title="Drop a zip of your Playwright tests here, or"
                linkText="choose a file"
                detail={
                  <>
                    Zip the folder that holds your tests and the code they use, with your{' '}
                    <Code>playwright.config</Code>, <Code>tsconfig.json</Code> and <Code>package.json</Code>. Leave out{' '}
                    <Code>node_modules</Code>. Files like <Code>.env</Code> are left out for you.
                  </>
                }
                onFiles={(files) => void pickFile(files)}
              />
              <a
                href={IMPORT_TIPS_URL}
                target="_blank"
                rel="noreferrer"
                className="block text-sm text-primary hover:underline"
              >
                Tips for a clean import
                <ExternalLink className="ml-0.5 inline h-3 w-3 align-[-1px]" aria-hidden="true" />
              </a>
            </>
          ) : (
            <div className="flex items-center gap-3 rounded-md border px-3 py-2">
              <FileArchive className="h-5 w-5 flex-none text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold">{file.name}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {fileSize(file.size)}
                  {preview && <> · {count(preview.testFiles, 'test file')} · {count(preview.tests, 'test')}</>}
                  {reading && <> · Reading the zip…</>}
                </div>
              </div>
              <Button variant="bare"
                type="button"
                className="text-sm text-primary underline-offset-2 hover:underline"
                onPress={reset}
                disabled={adding}
              >
                Change
              </Button>
            </div>
          )}

          {reading && (
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Reading the zip…
            </p>
          )}

          {error && (
            <div className="rounded border bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
              {error}
            </div>
          )}

          {preview?.needsCheck && (
            <div
              role="status"
              className="rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
            >
              <SourceCheckMessage
                className="[&>strong]:text-inherit"
                cantPropose={{ tests: preview.cantPropose, of: preview.tests }}
                next="Then press Change."
              />
            </div>
          )}

          {preview && (
            <div className="space-y-1.5">
              <RadioGroup
                label="Propose one test for"
                labelClassName="mb-0"
                className="space-y-1.5"
                value={per}
                onChange={(v) => setPer(v as typeof per)}
                disabled={adding}
              >
                {([
                  ['file', 'Each test file', `${count(preview.perFile, 'proposed test')}. The tests in one file stay together in one proposed test.`, null, ''],
                  ['block', 'Each test', `${count(preview.perBlock, 'proposed test')}. Every `, 'test(...)', ' in your files becomes its own proposed test.'],
                ] as const).map(([value, label, before, code, after]) => (
                  <Radio
                    key={value}
                    value={value}
                    circleClassName="mt-0.5"
                    className="cursor-pointer items-start rounded-md border px-3 py-2 data-[selected]:border-primary data-[selected]:bg-primary/5"
                  >
                    <span>
                      <span className="block text-sm font-semibold">{label}</span>
                      <span className="block text-xs text-muted-foreground">
                        {before}
                        {code && <Code>{code}</Code>}
                        {after}
                      </span>
                    </span>
                  </Radio>
                ))}
              </RadioGroup>
            </div>
          )}
        </DialogBody>

        <DialogFooter>
          <Button variant="outline" onPress={() => handleOpenChange(false)} disabled={adding}>
            Cancel
          </Button>
          <Button onPress={() => void add()} disabled={!preview || preview.perFile === 0 || adding}>
            {adding ? 'Adding…' : 'Add'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
