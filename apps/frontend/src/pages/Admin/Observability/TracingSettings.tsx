/**
 * The tracing settings on Global Admin → Observability: the "Send traces
 * to" choice and one card per tracing tool.
 *
 * Nothing here names a tool or a field. The choices, each card, its
 * fields, labels, help lines, and which fields are required or secret all
 * come from the server, which reads each tool's adapter settings list, so
 * a new tracing tool gets its card with no change here.
 *
 * Secrets are write-only: the server never sends one back, so a saved
 * secret shows only that it is set, with Replace and Remove.
 *
 * Its own file because the page's other parts (the status line, the
 * recent runs list) are read-only, and these are forms with their own
 * state and saves.
 */
import { useEffect, useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  PasswordInput,
  TextField,
  RadioGroup,
  Radio,
} from '@/components/ui'
import { cn } from '@/lib/utils'
import {
  adminObservabilityAPI,
  type TracingFieldView,
  type TracingSaveInput,
  type TracingSaveReply,
  type TracingSettingSource,
  type TracingSettingsView,
  type TracingTestReply,
  type TracingToolView,
} from '@/lib/api'
import { Provenance, type ProvenanceSource } from '../components/Provenance'

/** The value of "Send traces to" that turns tracing off. */
const OFF = 'off'

/** The shared source line takes Runtime Config's tier names. */
function tier(source: TracingSettingSource): ProvenanceSource {
  return source === 'saved' ? 'doc' : source === 'file' ? 'env' : 'unset'
}

/** One line under a form: green when it went well, red when not. */
function ResultLine({ result }: { result: { ok: boolean; message: string } | null }) {
  if (!result) return null
  return (
    <p
      role="status"
      className={cn(
        'rounded-md px-2.5 py-2 text-[13px]',
        result.ok ? 'bg-success/10 text-success' : 'bg-destructive/10 text-destructive',
      )}
    >
      {result.message}
    </p>
  )
}

// ── Send traces to ────────────────────────────────────────────

export function SendTracesToCard({
  settings,
  setting,
  onSaved,
}: {
  settings: TracingSettingsView
  /** The settings-file name that picks the tool (`TRACING_TOOL`). */
  setting: string
  onSaved: (reply: TracingSaveReply) => void
}) {
  const { choice } = settings
  const [picked, setPicked] = useState(choice.value)
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)
  useEffect(() => setPicked(choice.value), [choice.value, choice.source])

  const save = useMutation({
    mutationFn: (input: TracingSaveInput) => adminObservabilityAPI.saveTracing(input),
    onSuccess: (reply) => {
      setResult({ ok: true, message: reply.message })
      onSaved(reply)
    },
    onError: (err) => setResult({ ok: false, message: err instanceof Error ? err.message : "Couldn't save, so nothing changed." }),
  })

  const options = [
    { value: OFF, label: 'Off', detail: 'No traces are sent anywhere.' },
    ...settings.tools.map((t) => ({ value: t.id, label: t.label, detail: `Uses the ${t.label} settings below.` })),
  ]

  return (
    <Card role="region" aria-label="Send traces to">
      <CardHeader className="flex flex-row flex-wrap items-baseline gap-x-3 gap-y-1 space-y-0">
        <CardTitle className="text-lg">Send traces to</CardTitle>
        <span className="text-xs text-muted-foreground">One tool at a time. A change applies at once, with no restart.</span>
      </CardHeader>
      <CardContent className="space-y-4">
        <RadioGroup
          aria-label="Send traces to"
          listClassName="gap-2.5"
          value={picked}
          onChange={(v) => setPicked(v as typeof picked)}
          disabled={save.isPending}
        >
          {options.map((o) => (
            <Radio key={o.value} value={o.value} className="items-start cursor-pointer text-base" circleClassName="mt-1">
              <span>
                {o.label}
                <span className="block text-xs text-muted-foreground">{o.detail}</span>
              </span>
            </Radio>
          ))}
        </RadioGroup>
        <Provenance label="Currently" source={tier(choice.source)}>
          {choice.value}
        </Provenance>
        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <Button type="button" disabled={save.isPending} onPress={() => save.mutate({ tool: picked })}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          {choice.source === 'saved' && (
            <Button type="button" variant="ghost" disabled={save.isPending} onPress={() => save.mutate({ tool: null })}>
              Use the settings file
            </Button>
          )}
          <span className="text-xs text-muted-foreground">
            {choice.fileValue ? (
              <>
                The settings file says <code>{`${setting}=${choice.fileValue}`}</code>.
              </>
            ) : (
              <>
                The settings file leaves <code>{setting}</code> empty.
              </>
            )}
          </span>
        </div>
        <ResultLine result={result} />
      </CardContent>
    </Card>
  )
}

// ── One tool's card ───────────────────────────────────────────

/** What the card does with a saved secret before Save. */
type SecretMode = 'keep' | 'replace' | 'remove'

interface FieldDraft {
  text: string
  mode: SecretMode
}

function initialDrafts(tool: TracingToolView): Record<string, FieldDraft> {
  const drafts: Record<string, FieldDraft> = {}
  for (const f of tool.fields) drafts[f.name] = { text: f.secret ? '' : (f.saved ?? ''), mode: 'keep' }
  return drafts
}

/** Only the fields changed on the card: a string to use, or null for
 * cleared or removed. A field left out keeps what is saved. */
function changedValues(tool: TracingToolView, drafts: Record<string, FieldDraft>): Record<string, string | null> {
  const changed: Record<string, string | null> = {}
  for (const f of tool.fields) {
    const d = drafts[f.name]
    if (!d) continue
    if (f.secret) {
      if (d.mode === 'remove') changed[f.name] = null
      else if (d.text.trim() !== '') changed[f.name] = d.text.trim()
      continue
    }
    const now = d.text.trim()
    if (now !== (f.saved ?? '')) changed[f.name] = now === '' ? null : now
  }
  return changed
}

function withArticle(label: string): string {
  return /^[aeiou]/i.test(label) ? `An ${label.toLowerCase()}` : `A ${label.toLowerCase()}`
}

export function ToolSettingsCard({
  tool,
  onSaved,
}: {
  tool: TracingToolView
  onSaved: (reply: TracingSaveReply) => void
}) {
  // Reset the drafts whenever what the server holds changes (after a save).
  const signature = useMemo(() => JSON.stringify(tool.fields.map((f) => [f.name, f.saved, f.source])), [tool])
  const [drafts, setDrafts] = useState(() => initialDrafts(tool))
  // Keyed on what the server holds, not the object, so a reload that
  // changes nothing keeps what the person is typing.
  useEffect(() => setDrafts(initialDrafts(tool)), [signature])
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)

  const setDraft = (name: string, patch: Partial<FieldDraft>) =>
    setDrafts((prev) => ({ ...prev, [name]: { ...(prev[name] ?? { text: '', mode: 'keep' }), ...patch } }))

  const fail = (err: unknown) => setResult({ ok: false, message: err instanceof Error ? err.message : 'Something went wrong. Try again.' })
  const save = useMutation({
    mutationFn: () => adminObservabilityAPI.saveTracing({ tools: { [tool.id]: changedValues(tool, drafts) } }),
    onSuccess: (reply) => {
      setResult({ ok: true, message: reply.message })
      // Reset this card from what the server now holds. The signature
      // above cannot see a replaced secret (its source stays "saved"), so
      // without this the typed secret would stay on screen and be sent
      // again with the next save. Other cards keep their unsaved edits.
      const saved = reply.settings.tools.find((t) => t.id === tool.id)
      if (saved) setDrafts(initialDrafts(saved))
      onSaved(reply)
    },
    onError: fail,
  })
  const testConnection = useMutation<TracingTestReply>({
    mutationFn: () => adminObservabilityAPI.testConnection(tool.id, changedValues(tool, drafts)),
    onSuccess: setResult,
    onError: fail,
  })
  const testTrace = useMutation<TracingTestReply>({
    mutationFn: () => adminObservabilityAPI.sendTestTrace(tool.id, changedValues(tool, drafts)),
    onSuccess: setResult,
    onError: fail,
  })
  const busy = save.isPending || testConnection.isPending || testTrace.isPending

  return (
    <Card role="region" aria-label={tool.label}>
      <CardHeader className="flex flex-row flex-wrap items-baseline gap-x-3 gap-y-1 space-y-0">
        <CardTitle className="text-lg">{tool.label}</CardTitle>
        <Badge variant={tool.inUse ? 'statusOk' : 'statusOff'}>
          {tool.inUse ? '● Traces go here' : 'Not in use'}
        </Badge>
      </CardHeader>
      <CardContent className="space-y-5">
        <p className="text-xs text-muted-foreground">
          A value saved here replaces the one in the server's settings file. Clear a field to go back to the file.
        </p>
        {tool.fields.map((f) => (
          <SettingField
            key={f.name}
            toolId={tool.id}
            field={f}
            draft={drafts[f.name] ?? { text: '', mode: 'keep' }}
            disabled={busy}
            onChange={(patch) => setDraft(f.name, patch)}
          />
        ))}
        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <Button type="button" disabled={busy} onPress={() => save.mutate()}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onPress={() => testConnection.mutate()}>
            {testConnection.isPending ? 'Testing…' : 'Test connection'}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onPress={() => testTrace.mutate()}>
            {testTrace.isPending ? 'Sending…' : 'Send test trace'}
          </Button>
          <span className="text-xs text-muted-foreground">Testing uses the values above and saves nothing.</span>
        </div>
        <ResultLine result={result} />
        {!tool.inUse && (
          <p className="rounded-md border bg-muted px-2.5 py-2 text-[13px] text-muted-foreground">
            Traces don't go to {tool.label} now. Its settings are kept for when you choose it above.
          </p>
        )}
      </CardContent>
    </Card>
  )
}

function SettingField({
  toolId,
  field,
  draft,
  disabled,
  onChange,
}: {
  toolId: string
  field: TracingFieldView
  draft: FieldDraft
  disabled: boolean
  onChange: (patch: Partial<FieldDraft>) => void
}) {
  const id = `${toolId}-${field.name}`
  const boxLabel = (
    <>
      {field.label}
      {!field.required && <span className="font-normal text-muted-foreground">(optional)</span>}
    </>
  )
  const boxLabelClass = 'flex items-center gap-1.5'
  // A saved secret has no box; this heads the line that says it is saved.
  const label = (
    <span className={`${boxLabelClass} text-sm font-medium leading-none`}>
      {boxLabel}
    </span>
  )
  const provenance = field.secret ? (
    <Provenance label="Currently" source={tier(field.source)} secret />
  ) : (
    <Provenance label="Currently" source={tier(field.source)}>
      {field.value}
    </Provenance>
  )
  const help = <p className="text-xs text-muted-foreground">{field.help}</p>

  if (!field.secret) {
    return (
      <div className="space-y-1.5">
        <TextField
          label={boxLabel}
          labelClassName={boxLabelClass}
          id={id}
          value={draft.text}
          placeholder={field.fileValue ?? ''}
          onChange={(v) => onChange({ text: v })}
          disabled={disabled}
          description={field.help}
        />
        {provenance}
      </div>
    )
  }

  // A saved secret: shown only as set, until Replace or Remove.
  const savedHere = field.source === 'saved'
  if (savedHere && draft.mode !== 'replace') {
    const removing = draft.mode === 'remove'
    return (
      <div className="space-y-1.5">
        {label}
        <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 py-1.5 pl-2.5 pr-1.5 text-sm">
          <span className="font-mono tracking-widest text-muted-foreground" aria-hidden>
            {field.headers ? '{ ••••••• }' : '••••••••••••'}
          </span>
          <span id={id} className="flex-1 text-xs text-muted-foreground">
            {removing
              ? 'Removed when you save. The settings file applies after that.'
              : field.headers
                ? 'Headers are saved'
                : `${withArticle(field.label)} is saved`}
          </span>
          {removing ? (
            <Button type="button" size="sm" variant="outline" disabled={disabled} onPress={() => onChange({ mode: 'keep' })}>
              Undo
            </Button>
          ) : (
            <>
              <Button type="button" size="sm" variant="outline" disabled={disabled} onPress={() => onChange({ mode: 'replace', text: '' })}>
                Replace
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={disabled} onPress={() => onChange({ mode: 'remove', text: '' })}>
                Remove
              </Button>
            </>
          )}
        </div>
        {help}
        {provenance}
      </div>
    )
  }

  const placeholder = field.headers
    ? '{"X-Team": "qa"}'
    : savedHere
      ? `Paste the new ${field.label.toLowerCase()}`
      : field.source === 'file'
        ? 'Paste a key to use instead'
        : 'Paste a key'
  return (
    <div className="space-y-1.5">
      {field.headers ? (
        <TextField
          multiline
          label={boxLabel}
          labelClassName={boxLabelClass}
          id={id}
          value={draft.text}
          placeholder={placeholder}
          onChange={(v) => onChange({ text: v })}
          disabled={disabled}
          className="font-mono text-[13px]"
          autoComplete="off"
          description={field.help}
        />
      ) : (
        <PasswordInput
          label={boxLabel}
          labelClassName={boxLabelClass}
          id={id}
          value={draft.text}
          placeholder={placeholder}
          revealLabel={field.label.toLowerCase()}
          reMaskOnBlur
          onChange={(v) => onChange({ text: v })}
          disabled={disabled}
          autoComplete="off"
          description={field.help}
        />
      )}
      {provenance}
    </div>
  )
}
