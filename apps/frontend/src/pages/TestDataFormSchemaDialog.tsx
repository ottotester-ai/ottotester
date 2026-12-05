/**
 * Make Test Data Sets from form schema files, or update one Set from a
 * newer version of its form.
 *
 * One dialog with two modes:
 *   - `import`, opened by "Import form schema" on the Data Sets tab. It
 *     takes several JSON Schema files, says what each will become before
 *     anything is saved (a new Set, an update to the Set this variant
 *     already has for the form, or a file that can't be used), lets the
 *     tester name each new Set, and asks how the page names each field.
 *   - `update`, opened by "Update from form schema" on a Set's page. It
 *     takes one file and lists the new, gone and changed fields.
 *
 * Both modes carry "Also make a Set of rows the form should refuse": a
 * second Set beside each form's own, one row per rule the form checks,
 * each row breaking only that rule. The preview says how many rows each
 * form gets and why any rule gets none, so the tester knows before saving.
 * It starts off on import, since rows nobody asked for add tests and cost,
 * and starts selected on an update when the Set already has those rows.
 *
 * It lives in its own file, unlike the CSV upload dialog and the "Import
 * from another variant" dialog, which sit inside the one page that opens
 * them: this one serves two pages, so neither page owns it.
 *
 * The files are read in the browser and their text sent to the server,
 * the way Upload CSV works. The server reads them again on save and never
 * trusts the preview, so everything here is what the tester sees, not
 * what gets saved.
 */
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { FileDropArea } from '@/components/FileDropArea'
import {
  Badge,
  Button,
  Checkbox,
  Input,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  SearchableSelect,
  type SearchableSelectOption,
} from '@/components/ui'
import {
  testDataSetsAPI,
  type FormFieldIdPattern,
  type FormSchemaImportResult,
  type FormSchemaPreview,
  type FormSchemaPreviewForm,
  type RowsToRefusePreview,
  type RowsToRefuseProblem,
  type RowsToRefuseResult,
  type TestDataSet,
  type TestDataSetColumn,
} from '@/lib/api'
import { useToast } from '@/hooks/useToast'
import { cn } from '@/lib/utils'

type UploadedFile = { name: string; text: string }

interface ImportModeProps {
  mode: 'import'
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The variant and app the new Sets belong to: the header's selection. */
  variantId: string
  applicationId: string
  /** The variant's name, for "Local already has a Set for this form id". */
  variantName?: string
  /** Called after a save, so the page can list the Sets again. */
  onDone: () => void
}

interface UpdateModeProps {
  mode: 'update'
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The Set to update. It was made from a form schema. */
  set: TestDataSet
  /** Called after a save, so the page can read the Set again. */
  onDone: () => void
}

export type TestDataFormSchemaDialogProps = ImportModeProps | UpdateModeProps

export function TestDataFormSchemaDialog(props: TestDataFormSchemaDialogProps) {
  return props.mode === 'import' ? <ImportDialog {...props} /> : <UpdateDialog {...props} />
}

// ── Wording helpers ───────────────────────────────────────────

function plural(n: number, one: string, many = `${one}s`): string {
  return n === 1 ? one : many
}

/** "a", "a and b", "a, b and c". Past `max` names the rest are counted,
 * so a form with forty untyped fields doesn't print forty names. */
function joinNames(names: string[], max = 5): string {
  const shown = names.length > max ? names.slice(0, max) : names
  const extra = names.length - shown.length
  const parts = extra > 0 ? [...shown, `${extra} more`] : shown
  if (parts.length <= 1) return parts.join('')
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** "Version 4.0 → 4.1" style text, or the one version known. */
function versionText(from: string | undefined, to: string | undefined): string | undefined {
  if (from && to) return `${from} → ${to}`
  return to
}

/** The gray line under a file's name: where the form came from in the
 * file, and its version. */
function fileLine(form: FormSchemaPreviewForm): string {
  const parts = [form.fileName]
  if (form.foundInside) parts.push('read from inside an API response')
  if (form.action === 'update') {
    if (form.formId) parts.push(`form id ${form.formId.slice(0, 8)}…`)
    const v = versionText(form.target?.version, form.version)
    if (v) parts.push(`version ${v}`)
  } else if (form.version) {
    parts.push(`version ${form.version}`)
  } else if (!form.formName) {
    parts.push('no title or version in the file, so the name was typed here')
  }
  return parts.join(' · ')
}

/** "71 fields, 32 always required, no example rows. 30 values will be
 * made up for you to confirm." */
function countsLine(form: FormSchemaPreviewForm): string {
  const parts = [`${form.fieldCount} ${plural(form.fieldCount, 'field')}`]
  if (form.requiredCount > 0) parts.push(`${form.requiredCount} always required`)
  parts.push(
    form.exampleRowCount === 0
      ? 'no example rows'
      : `${form.exampleRowCount} example ${plural(form.exampleRowCount, 'row')}`,
  )
  let line = `${parts.join(', ')}.`
  if (form.requiredCount > 0) {
    line += form.madeUpCount > 0
      ? ` ${form.madeUpCount} ${plural(form.madeUpCount, 'value')} will be made up for you to confirm.`
      : ' Nothing to make up.'
  }
  return line
}

/** What an update to an existing Set will change, in one sentence. A
 * part that is 0 is left out. */
function updateLine(form: FormSchemaPreviewForm, variantName: string | undefined): string {
  const added = form.changes?.newFields.length ?? 0
  const gone = form.changes?.goneFields.length ?? 0
  const changed = form.changes?.changedRules.length ?? 0
  const parts: string[] = []
  if (added > 0) parts.push(`${added} new ${plural(added, 'field becomes a column', 'fields become columns')}`)
  if (gone > 0) parts.push(`${gone} ${plural(gone, 'field is', 'fields are')} gone from the form`)
  if (changed > 0) parts.push(`${changed} ${plural(changed, 'field has', 'fields have')} new rules`)
  const what = parts.length === 0
    ? 'Nothing in the form changed.'
    : parts.length === 1
      ? `${parts[0]}.`
      : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}.`
  return `${variantName || 'This variant'} already has a Set for this form id. ${what} Values you edited are kept.`
}

/** The amber lines: things to know about a form, not errors. */
function formNotes(form: FormSchemaPreviewForm): string[] {
  const notes: string[] = []
  for (const list of form.lists) {
    notes.push(
      list.maxItems !== undefined
        ? `${list.column} is a list of up to ${list.maxItems}. Only the first gets columns.`
        : `${list.column} is a list. Only the first item gets columns.`,
    )
  }
  const ids = form.blankFields.filter((f) => f.kind === 'appAssignedId').map((f) => f.column)
  if (ids.length === 1) {
    notes.push(`${ids[0]} holds an id the app gives an uploaded file. Its cells stay blank, so a test uploads its own file.`)
  } else if (ids.length > 1) {
    notes.push(`${joinNames(ids)} hold ids the app gives uploaded files. Their cells stay blank, so a test uploads its own files.`)
  }
  const files = form.blankFields.filter((f) => f.kind === 'file').map((f) => f.column)
  if (files.length === 1) {
    notes.push(`${files[0]} is a file field. Its cells stay blank, so a test uploads its own file.`)
  } else if (files.length > 1) {
    notes.push(`${joinNames(files)} are file fields. Their cells stay blank, so a test uploads its own files.`)
  }
  if (form.untypedFields.length === 1) {
    notes.push(`${form.untypedFields[0]} has no type in the schema, so it gets a text column.`)
  } else if (form.untypedFields.length > 1) {
    notes.push(`${joinNames(form.untypedFields)} have no type in the schema, so they get text columns.`)
  }
  return notes
}

/** The main button: it counts only what will happen. */
function importButtonLabel(creates: number, updates: number): string {
  if (creates > 0 && updates > 0) return `Make ${creates} ${plural(creates, 'Set')}, update ${updates}`
  if (creates > 0) return `Make ${creates} ${plural(creates, 'Set')}`
  if (updates > 0) return `Update ${updates} ${plural(updates, 'Set')}`
  return 'Make Sets'
}

/** A Set of rows to refuse that a save made new. One made again comes
 * back with its counts of rows added, removed and kept, so a result
 * without them is a new Set. */
function isNewRefusedSet(r: RowsToRefuseResult | undefined): r is RowsToRefuseResult {
  return !!r && r.kept === undefined
}

/** The message an import ends with, or null when nothing was saved. A
 * Set of rows to refuse made new counts as a Set made, so the title
 * agrees with the "Make 2 Sets" button; "from a form schema" still counts
 * the forms. */
function importToast(result: FormSchemaImportResult): { title: string; description?: string } | null {
  const forms = result.made.length
  const updated = result.updated.length
  const refused = [...result.made, ...result.updated].map((m) => m.rowsToRefuse).filter(isNewRefusedSet)
  const made = forms + refused.length
  if (made === 0 && updated === 0) return null
  const title = made > 0 && updated > 0
    ? `Made ${made} ${plural(made, 'Set')} and updated ${updated} from form schemas`
    : made > 0
      ? `Made ${made} ${plural(made, 'Set')} from ${plural(forms, 'a form schema', 'form schemas')}`
      : `Updated ${updated} ${plural(updated, 'Set')} from ${plural(updated, 'a form schema', 'form schemas')}`
  const parts: string[] = []
  if (refused.length === 1) {
    parts.push(`One holds ${refused[0].rows} ${plural(refused[0].rows, 'row')} the form should refuse.`)
  } else if (refused.length > 1) {
    const rows = refused.reduce((n, r) => n + r.rows, 0)
    parts.push(`${refused.length} hold rows the forms should refuse, ${rows} in all.`)
  }
  if (result.made.some((m) => m.madeUpCount > 0)) parts.push('Check the values marked Please confirm before a run uses them.')
  return { title, description: parts.length > 0 ? parts.join(' ') : undefined }
}

// ── Rows to refuse ────────────────────────────────────────────

const ROWS_TO_REFUSE_HELP =
  'One row per rule the form checks, each breaking only that rule. A Create Tests run can then check that the form refuses every one.'

/** "a", "a and b", "a, b, and c": the parts of one sentence. */
function joinParts(parts: string[]): string {
  if (parts.length <= 2) return parts.join(' and ')
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`
}

/** "39 required fields left empty, 5 values off their list, 47 values one
 * character too long, and 7 of the wrong shape". A rule with no rows is
 * left out. After a part about values, "7 of the wrong shape" reads on its
 * own; first in line, it says "values" itself. */
function byRuleText(byRule: RowsToRefusePreview['byRule']): string {
  const { required, notAllowed, tooLong, wrongFormat } = byRule
  const parts: string[] = []
  if (required > 0) parts.push(`${required} required ${plural(required, 'field')} left empty`)
  if (notAllowed > 0) parts.push(`${notAllowed} ${plural(notAllowed, 'value off its list', 'values off their list')}`)
  if (tooLong > 0) parts.push(`${tooLong} ${plural(tooLong, 'value')} one character too long`)
  if (wrongFormat > 0) {
    parts.push(notAllowed > 0 || tooLong > 0
      ? `${wrongFormat} of the wrong shape`
      : `${wrongFormat} ${plural(wrongFormat, 'value')} of the wrong shape`)
  }
  return joinParts(parts)
}

/** "2 added and 1 removed, and 97 kept": how a Set of rows to refuse
 * changes when it is made again. A count of 0 is left out. */
function refusedChangeText(changes: { added?: number; removed?: number; kept?: number }, keptWords: string): string {
  const moved = [
    changes.added ? `${changes.added} added` : null,
    changes.removed ? `${changes.removed} removed` : null,
  ].filter((p): p is string => p !== null).join(' and ')
  const kept = changes.kept ? `${changes.kept} ${keptWords}` : ''
  return moved && kept ? `${moved}, and ${kept}` : moved || kept
}

/** What happens to a Set's rows to refuse when it is updated and already
 * has them: "Its rows are made again from version 4.1's rules: 2 added
 * and 1 removed, and 97 kept with your edits. Rows you added yourself
 * stay." */
function remadeText(
  changes: NonNullable<RowsToRefusePreview['changes']>,
  version: string | undefined,
  subject: string,
): string {
  const rules = version ? `version ${version}'s rules` : "the form's rules"
  const counts = refusedChangeText(changes, 'kept with your edits')
  return `${subject} made again from ${rules}${counts ? `: ${counts}` : ''}. Rows you added yourself stay.`
}

/** The amber lines under a form's rows to refuse: rules that get no row,
 * and why. Things to know, not errors: the rows made still cover every
 * other rule. A field can be skipped for more than one rule, so fields
 * are named once. */
function rowsToRefuseNotes(preview: RowsToRefusePreview): string[] {
  const notes: string[] = []
  const unique = (list: string[]) => [...new Set(list)]
  const noAnswer = unique(preview.skipped.filter((s) => s.why === 'answerNotRecorded').map((s) => s.column))
  if (noAnswer.length > 0) {
    notes.push(
      `${noAnswer.length} ${plural(noAnswer.length, 'field gets', 'fields get')} no "left empty" row: the form doesn't say which answer makes ${joinNames(noAnswer, 2)} required.`,
    )
  }
  const twoRules = preview.skipped.filter((s) => s.why === 'breaksTwoRules')
  if (twoRules.length > 0) {
    const fields = unique(twoRules.map((s) => s.column))
    notes.push(
      `${twoRules.length} ${plural(twoRules.length, 'rule gets', 'rules get')} no row, since any value that breaks ${twoRules.length === 1 ? 'it' : 'one'} would also break another rule of its field: ${joinNames(fields, 2)}.`,
    )
  }
  if (preview.leftOut > 0) {
    const rules = preview.rows + preview.leftOut
    notes.push(
      `The limit is ${preview.limit} ${plural(preview.limit, 'row')}, so ${preview.leftOut} of the form's ${rules} rules get none. Always-required fields came first.`,
    )
  }
  return notes
}

/** "Also makes <b>SF-424: should be refused</b>, with 98 rows: 39 required
 * fields left empty, ...". The name is the one the server gives the second
 * Set: the main Set's name and ": should be refused". */
function AlsoMakesLine({ setName, preview }: { setName: string; preview: RowsToRefusePreview }) {
  const breakdown = byRuleText(preview.byRule)
  return (
    <span className="text-foreground">
      Also makes <b>{setName}: should be refused</b>, with {preview.rows} {plural(preview.rows, 'row')}
      {breakdown ? `: ${breakdown}` : ''}.
    </span>
  )
}

/** A form's rows to refuse, as the preview says them: a line, then the
 * amber notes. When the first row already breaks a rule, no rows can be
 * made, so the box saying which cell to fix stands in for both. */
function RowsToRefuseDetails({ preview, line }: { preview: RowsToRefusePreview; line: ReactNode }) {
  if (preview.problem) return <Notice title={preview.problem.title} detail={preview.problem.detail} />
  return (
    <>
      {line}
      {rowsToRefuseNotes(preview).map((note) => (
        <span key={note} className="text-xs text-amber-700 dark:text-amber-400">{note}</span>
      ))}
    </>
  )
}

/** The checkbox, with its help text under the label. */
function RowsToRefuseCheckbox({
  checked,
  onChange,
  help,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  help: string
}) {
  return (
    <label className="flex items-start gap-2 text-sm cursor-pointer">
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} className="mt-0.5" />
      <span>
        <span className="font-medium">Also make a Set of rows the form should refuse</span>
        <span className="block text-xs text-muted-foreground mt-0.5">{help}</span>
      </span>
    </label>
  )
}

/** Whether saving this form, with the box selected, makes a new Set of
 * rows to refuse: the first row breaks no rule, and the Set doesn't have
 * one already (that one is made again, as part of the update). */
function makesNewRefusedSet(form: FormSchemaPreviewForm): boolean {
  return !!form.rowsToRefuse && !form.rowsToRefuse.problem && !(form.action === 'update' && form.hasRowsToRefuse)
}

/** What a new field gets, on the update list. */
function newFieldText(field: NonNullable<FormSchemaPreviewForm['changes']>['newFields'][number]): string {
  if (field.filled === 'madeUp') return 'Required. Gets a made-up value, marked Please confirm.'
  if (field.filled === 'example') return "Gets the form's example value."
  if (field.required === 'someAnswers') return 'Required for some answers. Stays blank.'
  if (field.required === 'always') return 'Required. Stays blank.'
  return 'Optional. Stays blank.'
}

/** "Added 2 columns, and 1 is no longer in the form. Values you edited
 * were kept." A part that is 0 is left out. */
function updateResultText(added: number, gone: number): string {
  const kept = 'Values you edited were kept.'
  if (added > 0 && gone > 0) {
    return `Added ${added} ${plural(added, 'column')}, and ${gone} ${plural(gone, 'is', 'are')} no longer in the form. ${kept}`
  }
  if (added > 0) return `Added ${added} ${plural(added, 'column')}. ${kept}`
  if (gone > 0) return `${gone} ${plural(gone, 'column is', 'columns are')} no longer in the form. ${kept}`
  return `Nothing changed in the form. ${kept}`
}

/** What an update did to the Set's rows to refuse, as a sentence to add
 * to its message, or '' when it did nothing to them. */
function refusedUpdateText(r: RowsToRefuseResult | undefined): string {
  if (!r) return ''
  if (isNewRefusedSet(r)) return ` Also made ${r.name}, with ${r.rows} ${plural(r.rows, 'row')} the form should refuse.`
  const counts = refusedChangeText(r, 'kept')
  return ` Its rows to refuse were made again${counts ? `: ${counts}` : ''}.`
}

/** A message's first sentence and the rest, so a notice can lead with
 * what happened and follow with what to do. */
function splitFirstSentence(message: string): [string, string] {
  const at = message.indexOf('. ')
  if (at < 0) return [message, '']
  return [message.slice(0, at + 1), message.slice(at + 2)]
}

/**
 * An example of a field's id on the page, for "fields named like
 * contact_person--first_name": the first column whose page id holds a
 * `--`, which shows the path, else the first page id at all. Undefined
 * when no column has a page id.
 */
export function formFieldIdExample(columns: TestDataSetColumn[]): string | undefined {
  const ids = columns.map((c) => c.formField?.pageId).filter((id): id is string => !!id)
  return ids.find((id) => id.includes('--')) ?? ids[0]
}

/** The line under a Set's name on its page: the form it came from, and
 * how its fields are named on the page. */
export function formSchemaSourceLine(set: TestDataSet): string | undefined {
  const form = set.formSchema
  if (!form) return undefined
  const head = `From a form schema${form.version ? `, version ${form.version}` : ''}`
  if (form.fieldIdPattern === 'none') return `${head} · OttoTester finds each field by its label`
  const example = formFieldIdExample(set.columns)
  return example ? `${head} · fields named like ${example}` : head
}

const PATTERN_CHOICES: Array<{ value: FormFieldIdPattern; label: string; example: string }> = [
  { value: 'none', label: 'Let OttoTester find each field', example: 'by its label, as a Create Tests run does today' },
  { value: 'doubleDash', label: 'Field path joined with --', example: 'contact_person--first_name' },
  { value: 'rootUnderscore', label: 'Field path joined with _ after root_', example: 'root_contact_person_first_name (react-jsonschema-form)' },
  { value: 'dot', label: 'Field path joined with .', example: 'contact_person.first_name' },
  { value: 'lastPart', label: 'Last part of the path only', example: 'first_name' },
]

const PATTERN_OPTIONS: SearchableSelectOption[] = PATTERN_CHOICES.map((c) => ({
  value: c.value,
  label: c.label,
  searchText: c.example,
  trailing: <span className="font-mono text-[11px] text-muted-foreground font-normal">{c.example}</span>,
}))

async function readFiles(list: File[]): Promise<UploadedFile[]> {
  return Promise.all(list.map(async (f) => ({ name: f.name, text: await f.text() })))
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ── Pieces both modes use ─────────────────────────────────────

/** A file that will be left out, with the server's reason. */
function RefusedCard({ fileName, reason }: { fileName: string; reason: string }) {
  return (
    <div className="rounded-md border border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40 p-3 grid gap-1 text-sm min-w-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="font-semibold break-all">{fileName}</span>
        <Badge variant="statusBad">Can't use</Badge>
      </div>
      <span className="text-xs text-red-700 dark:text-red-400">{reason}</span>
    </div>
  )
}

/** An amber notice: what happened, in bold, then what to do. Given one
 * message, its first sentence is the bold part; a server answer that
 * already comes in two parts (`title`, `detail`) is shown as it is. */
function Notice({ message, title, detail }: { message?: string; title?: string; detail?: string }) {
  const [lead, rest] = message !== undefined ? splitFirstSentence(message) : [title ?? '', detail ?? '']
  return (
    <div role="alert" className="rounded border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40 p-3 text-sm">
      <div className="font-medium text-amber-800 dark:text-amber-300">{lead}</div>
      {rest && <div className="text-muted-foreground mt-0.5">{rest}</div>}
    </div>
  )
}

// ── Import mode (Data Sets tab) ───────────────────────────────

function ImportDialog({ open, onOpenChange, variantId, applicationId, variantName, onDone }: ImportModeProps) {
  const toast = useToast()
  const [files, setFiles] = useState<UploadedFile[]>([])
  // The files as last sent, read by `addFiles` so two quick adds don't
  // each start from a stale list.
  const filesRef = useRef<UploadedFile[]>([])
  const [preview, setPreview] = useState<FormSchemaPreview | null>(null)
  const [names, setNames] = useState<Record<number, string>>({})
  const [pattern, setPattern] = useState<FormFieldIdPattern>('none')
  // "Also make a Set of rows the form should refuse": off until asked
  // for, since those rows add tests and cost.
  const [makeRefused, setMakeRefused] = useState(false)
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Each preview request gets a number; only the latest one's answer is
  // shown, so a slow earlier answer can't replace a newer list.
  const requestRef = useRef(0)

  useEffect(() => {
    if (!open) {
      requestRef.current++
      filesRef.current = []
      setFiles([])
      setPreview(null)
      setNames({})
      setPattern('none')
      setMakeRefused(false)
      setReading(false)
      setError(null)
    }
  }, [open])

  /** Add files to the end of the list and read the whole list again, so
   * a form that uses a file added later is read with it. */
  async function addFiles(picked: File[]) {
    if (picked.length === 0) return
    setError(null)
    let added: UploadedFile[]
    try {
      added = await readFiles(picked)
    } catch (err) {
      setError(errorText(err))
      return
    }
    const before = filesRef.current
    const next = [...before, ...added]
    filesRef.current = next
    setFiles(next)
    const request = ++requestRef.current
    setReading(true)
    try {
      const result = await testDataSetsAPI.previewFormSchemas({ variantId, applicationId, files: next })
      if (request !== requestRef.current) return
      setPreview(result)
      // A name the tester already typed stays; a new form starts at its
      // suggested name.
      setNames((prev) => {
        const out = { ...prev }
        for (const f of result.forms) {
          if (f.action === 'create' && out[f.fileIndex] === undefined) out[f.fileIndex] = f.suggestedSetName
        }
        return out
      })
    } catch (err) {
      if (request !== requestRef.current) return
      // The files that couldn't be read are taken back off the list, so
      // "add fewer files at a time" can be followed.
      filesRef.current = before
      setFiles(before)
      setError(errorText(err))
    } finally {
      if (request === requestRef.current) setReading(false)
    }
  }

  const forms = preview?.forms ?? []
  const creates = forms.filter((f) => f.action === 'create')
  const updates = forms.filter((f) => f.action === 'update' && !f.problem)
  const anyUpdate = forms.some((f) => f.action === 'update')
  const ready = !reading && !saving && creates.length + updates.length > 0
  // The button counts the second Sets too, so it reads "Make 2 Sets" for
  // one form. A form whose first row breaks a rule gets none.
  const newRefused = makeRefused ? [...creates, ...updates].filter(makesNewRefusedSet).length : 0

  // Every file in the order it was added: forms, refusals and the files
  // a form uses.
  const entries = [
    ...forms.map((form) => ({ fileIndex: form.fileIndex, key: `form-${form.fileIndex}`, kind: 'form' as const, form })),
    ...(preview?.refused ?? []).map((r) => ({ fileIndex: r.fileIndex, key: `refused-${r.fileIndex}`, kind: 'refused' as const, refused: r })),
    ...(preview?.supporting ?? []).map((s) => ({ fileIndex: s.fileIndex, key: `supporting-${s.fileIndex}`, kind: 'supporting' as const, supporting: s })),
  ].sort((a, b) => a.fileIndex - b.fileIndex)

  async function handleSave() {
    if (!preview || !ready) return
    const sendNames: Record<number, string> = {}
    for (const f of creates) {
      const name = (names[f.fileIndex] ?? f.suggestedSetName).trim()
      if (name) sendNames[f.fileIndex] = name
    }
    // An update with a problem is left out: with no expected time for
    // its Set, the server saves nothing for it.
    const expected: Record<string, string> = {}
    for (const f of updates) if (f.target) expected[f.target.setId] = f.target.updatedAt
    const leftOut = new Set(forms.filter((f) => f.problem).map((f) => f.fileIndex))
    setSaving(true)
    setError(null)
    try {
      const result = await testDataSetsAPI.importFormSchemas({
        variantId,
        applicationId,
        files: filesRef.current,
        fieldIdPattern: pattern,
        names: sendNames,
        expected,
        makeRowsToRefuse: makeRefused,
      })
      onOpenChange(false)
      const done = importToast(result)
      if (done) toast({ title: done.title, description: done.description, variant: 'success' })
      for (const f of result.failed) {
        if (!leftOut.has(f.fileIndex)) toast({ title: f.fileName, description: f.message, variant: 'error' })
      }
      // A form whose own Set was saved but whose rows to refuse weren't:
      // said per file, like a file that failed, since the dialog is closed.
      for (const p of result.rowsToRefuseProblems ?? []) {
        toast({ title: p.fileName, description: `${p.title} ${p.detail}`, variant: 'error' })
      }
      onDone()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onOpenChange(false) }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Make Test Data from form schemas</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-4">
          {files.length === 0 ? (
            <FileDropArea
              multiple
              accept=".json,application/json"
              title="Drop JSON Schema files here, or"
              linkText="choose files"
              detail="One Set per form. You can add several at once."
              onFiles={(picked) => void addFiles(picked)}
            />
          ) : (
            <div
              className="grid gap-2"
              onDragOver={(e: DragEvent) => e.preventDefault()}
              onDrop={(e: DragEvent) => {
                e.preventDefault()
                void addFiles(Array.from(e.dataTransfer.files))
              }}
            >
              {entries.map((entry) => {
                if (entry.kind === 'refused') {
                  return <RefusedCard key={entry.key} fileName={entry.refused.fileName} reason={entry.refused.reason} />
                }
                if (entry.kind === 'supporting') {
                  return (
                    <p key={entry.key} className="text-xs text-muted-foreground">
                      {entry.supporting.fileName} is used by {joinNames(entry.supporting.usedBy)}.
                    </p>
                  )
                }
                return (
                  <FormCard
                    key={entry.key}
                    form={entry.form}
                    name={names[entry.form.fileIndex] ?? entry.form.suggestedSetName}
                    onName={(value) => setNames((prev) => ({ ...prev, [entry.form.fileIndex]: value }))}
                    variantName={variantName}
                    makeRefused={makeRefused}
                  />
                )
              })}
              {reading && <p className="text-xs text-muted-foreground">Reading the files…</p>}
              <label className="text-xs text-primary cursor-pointer hover:underline w-fit">
                Add more files
                <input
                  type="file"
                  accept=".json,application/json"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const picked = Array.from(e.target.files ?? [])
                    e.target.value = ''
                    void addFiles(picked)
                  }}
                />
              </label>
            </div>
          )}

          {error && <p className="text-sm text-destructive">{error}</p>}

          <div>
            <label htmlFor="form-schema-field-ids" className="block text-sm font-medium mb-1">
              How the page names each field
            </label>
            <SearchableSelect
              id="form-schema-field-ids"
              value={pattern}
              onChange={(v) => setPattern(v as FormFieldIdPattern)}
              options={PATTERN_OPTIONS}
              optionClassName="font-sans"
              aria-label="How the page names each field"
            />
            <p className="text-xs text-muted-foreground mt-1">
              Pick a pattern if the form's fields carry an id or test id made from the schema. OttoTester then fills each field by that id.
            </p>
            {anyUpdate && (
              <p className="text-xs text-muted-foreground mt-1">An existing Set keeps the choice it was made with.</p>
            )}
          </div>

          {/* Under the naming choice, since both apply to every file. */}
          <RowsToRefuseCheckbox checked={makeRefused} onChange={setMakeRefused} help={ROWS_TO_REFUSE_HELP} />
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => void handleSave()} disabled={!ready}>
            {saving ? 'Saving…' : importButtonLabel(creates.length + newRefused, updates.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** One form the import read: a new Set to name, or the Set it updates.
 * With "Also make a Set of rows the form should refuse" selected, it also
 * says what that second Set will hold, after the form's own counts and
 * notes. */
function FormCard({
  form,
  name,
  onName,
  variantName,
  makeRefused,
}: {
  form: FormSchemaPreviewForm
  name: string
  onName: (value: string) => void
  variantName?: string
  makeRefused: boolean
}) {
  const isUpdate = form.action === 'update'
  // An update that can't be saved is left out, like a refused file.
  const blocked = isUpdate && !!form.problem
  const notes = blocked ? [] : formNotes(form)
  const refused = makeRefused && !blocked ? form.rowsToRefuse : undefined
  // The second Set is named after the main one: the name typed here for
  // a new Set, the existing Set's name for an update.
  const mainName = isUpdate ? (form.target?.setName ?? form.suggestedSetName) : (name.trim() || form.suggestedSetName)
  const refusedLine = !refused
    ? null
    : isUpdate && form.hasRowsToRefuse && refused.changes
      ? <span className="text-foreground">{remadeText(refused.changes, form.version, 'Its rows to refuse are')}</span>
      : <AlsoMakesLine setName={mainName} preview={refused} />
  return (
    <div
      className={cn(
        'rounded-md border p-3 grid gap-1 text-sm min-w-0',
        blocked && 'border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40',
      )}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {isUpdate ? (
          <span className="font-semibold">{form.target?.setName ?? form.suggestedSetName}</span>
        ) : (
          <Input
            value={name}
            onChange={(e) => onName(e.target.value)}
            aria-label={`Name of the new Set from ${form.fileName}`}
            className="h-8 flex-1 min-w-[200px]"
          />
        )}
        {blocked ? (
          <Badge variant="statusBad">Can't use</Badge>
        ) : isUpdate ? (
          <Badge variant="statusWarn">Updates its Set</Badge>
        ) : (
          <Badge variant="statusOk">New Set</Badge>
        )}
      </div>
      <span className="font-mono text-[11px] text-muted-foreground break-all">{fileLine(form)}</span>
      {blocked ? (
        <span className="text-xs text-red-700 dark:text-red-400">{form.problem}</span>
      ) : (
        <span className="text-muted-foreground">{isUpdate ? updateLine(form, variantName) : countsLine(form)}</span>
      )}
      {notes.map((note) => (
        <span key={note} className="text-xs text-amber-700 dark:text-amber-400">{note}</span>
      ))}
      {refused && <RowsToRefuseDetails preview={refused} line={refusedLine} />}
    </div>
  )
}

// ── Update mode (a Set's page) ────────────────────────────────

function UpdateDialog({ open, onOpenChange, set, onDone }: UpdateModeProps) {
  const toast = useToast()
  const [file, setFile] = useState<UploadedFile | null>(null)
  const [preview, setPreview] = useState<FormSchemaPreview | null>(null)
  const [reading, setReading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // "Also make a Set of rows the form should refuse". Set from each
  // preview: selected when the Set already has rows to refuse, so an
  // update keeps them in step unless the tester clears it.
  const [makeRefused, setMakeRefused] = useState(false)
  // After an update that was saved but whose rows to refuse weren't made:
  // the cell to fix. The dialog stays open to say it.
  const [refusedProblem, setRefusedProblem] = useState<RowsToRefuseProblem | null>(null)
  const requestRef = useRef(0)

  useEffect(() => {
    if (!open) {
      requestRef.current++
      setFile(null)
      setPreview(null)
      setReading(false)
      setError(null)
      setMakeRefused(false)
      setRefusedProblem(null)
    }
  }, [open])

  async function pick(picked: File[]) {
    const first = picked[0]
    if (!first) return
    setError(null)
    setRefusedProblem(null)
    let read: UploadedFile
    try {
      read = { name: first.name, text: await first.text() }
    } catch (err) {
      setError(errorText(err))
      return
    }
    setFile(read)
    setPreview(null)
    const request = ++requestRef.current
    setReading(true)
    try {
      const result = await testDataSetsAPI.previewFormSchemas({
        variantId: set.variantId ?? '',
        applicationId: set.applicationId ?? '',
        files: [read],
        setId: set._id,
      })
      if (request !== requestRef.current) return
      setPreview(result)
      setMakeRefused(!result.differentForm && !!result.forms[0]?.hasRowsToRefuse)
    } catch (err) {
      if (request !== requestRef.current) return
      setFile(null)
      setError(errorText(err))
    } finally {
      if (request === requestRef.current) setReading(false)
    }
  }

  const form = preview && !preview.differentForm ? preview.forms[0] : undefined
  const canUpdate = !!form && !!file && !form.problem && !reading && !saving
  const pattern = set.formSchema?.fieldIdPattern ?? 'none'
  const example = formFieldIdExample(set.columns)
  const from = form?.target?.version ?? set.formSchema?.version
  const changes = form?.changes
  const refused = form?.rowsToRefuse
  // With rows to refuse already, the help says how they change; the
  // "Also makes" line is only for a Set that gets them for the first time.
  const remade = form?.hasRowsToRefuse && refused?.changes ? refused.changes : undefined

  async function handleUpdate() {
    if (!form || !file || !canUpdate) return
    setSaving(true)
    setError(null)
    setRefusedProblem(null)
    try {
      const result = await testDataSetsAPI.importFormSchemas({
        variantId: set.variantId ?? '',
        applicationId: set.applicationId ?? '',
        files: [file],
        setId: set._id,
        expected: { [set._id]: form.target?.updatedAt ?? set.updatedAt },
        fieldIdPattern: pattern,
        names: {},
        makeRowsToRefuse: makeRefused,
      })
      const updated = result.updated[0]
      if (!updated) {
        setError(result.failed[0]?.message ?? result.refused[0]?.reason ?? 'Nothing was updated.')
        setFile(null)
        setPreview(null)
        return
      }
      toast({
        title: updated.version ? `Updated to version ${updated.version}` : 'Updated from the form schema',
        description: updateResultText(updated.added, updated.gone) + refusedUpdateText(updated.rowsToRefuse),
        variant: 'success',
      })
      onDone()
      const problem = result.rowsToRefuseProblems?.[0]
      if (problem) {
        // The update itself was saved, so the file is cleared like after
        // any answer that needs a new try; the notice says what to fix.
        setRefusedProblem({ title: problem.title, detail: problem.detail })
        setFile(null)
        setPreview(null)
        return
      }
      onOpenChange(false)
    } catch (err) {
      // A refusal from the server (the Set changed, a type changed, a
      // different form) comes back with its message. Every one of them
      // asks for the file again, so the drop area comes back under it.
      setError(errorText(err))
      setFile(null)
      setPreview(null)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onOpenChange(false) }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Update this Set from a form schema</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-4">
          {error && <Notice message={error} />}
          {refusedProblem && <Notice title={refusedProblem.title} detail={refusedProblem.detail} />}
          {preview?.differentForm && <Notice message={preview.differentForm} />}
          {preview?.refused.map((r) => (
            <RefusedCard key={r.fileIndex} fileName={r.fileName} reason={r.reason} />
          ))}

          {form && file ? (
            <>
              <div className="rounded-md border p-3 grid gap-1 text-sm min-w-0">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-semibold">{set.name}</span>
                  {from && form.version && <Badge variant="statusWarn">Version {from} → {form.version}</Badge>}
                </div>
                <span className="font-mono text-[11px] text-muted-foreground break-all">{file.name}</span>
              </div>
              {changes && (
                <>
                  <ChangeGroup
                    title={`New fields (${changes.newFields.length})`}
                    items={changes.newFields.map((f) => ({ column: f.column, text: newFieldText(f) }))}
                  />
                  <ChangeGroup
                    title={`No longer in the form (${changes.goneFields.length})`}
                    items={changes.goneFields.map((column) => ({
                      column,
                      text: 'Its column stays, marked "Not in the form", so tests that read it keep working. Delete it once no test needs it.',
                    }))}
                  />
                  <ChangeGroup
                    title={`Rules changed (${changes.changedRules.length})`}
                    items={changes.changedRules.map((r) => ({ column: r.column, text: r.changes.join(' ') }))}
                  />
                </>
              )}
              {/* An update that can't be saved makes no rows to refuse
                  either, so the box is shown only when it can. */}
              {!form.problem && (
                <div className="grid gap-1 text-sm">
                  <RowsToRefuseCheckbox
                    checked={makeRefused}
                    onChange={setMakeRefused}
                    help={remade ? remadeText(remade, form.version, 'Its rows are') : ROWS_TO_REFUSE_HELP}
                  />
                  {makeRefused && refused && (
                    <div className="grid gap-1 ml-6">
                      <RowsToRefuseDetails
                        preview={refused}
                        line={remade ? null : <AlsoMakesLine setName={set.name} preview={refused} />}
                      />
                    </div>
                  )}
                </div>
              )}
              {form.problem ? (
                <Notice message={form.problem} />
              ) : (
                <p className="text-xs text-muted-foreground">
                  {pattern === 'none'
                    ? 'Values you edited are kept. OttoTester still finds each field by its label.'
                    : example
                      ? `Values you edited are kept. Fields named the same way as before: ${example}.`
                      : 'Values you edited are kept.'}
                </p>
              )}
            </>
          ) : reading ? (
            <p className="text-xs text-muted-foreground">Reading the file…</p>
          ) : (
            <FileDropArea
              multiple={false}
              accept=".json,application/json"
              title="Drop a JSON Schema file here, or"
              linkText="choose a file"
              onFiles={(picked) => void pick(picked)}
            />
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          {!form?.problem && (
            <Button onClick={() => void handleUpdate()} disabled={!canUpdate}>
              {saving ? 'Updating…' : 'Update'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** One list on the update: a heading with its count, then each column
 * and what happens to it. Hidden when empty. */
function ChangeGroup({ title, items }: { title: string; items: Array<{ column: string; text: string }> }) {
  if (items.length === 0) return null
  return (
    <div className="grid gap-1">
      <div className="text-sm font-semibold">{title}</div>
      <ul className="list-disc pl-5 space-y-1 text-sm">
        {items.map((item) => (
          <li key={item.column}>
            {item.column} <span className="text-muted-foreground">{item.text}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
