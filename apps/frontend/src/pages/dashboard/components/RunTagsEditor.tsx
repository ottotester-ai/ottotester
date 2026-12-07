/**
 * Run-level tag editor.
 *
 * Read mode shows the run's tags as key:value chips. Edit mode is a
 * list of key/value input rows with add/remove; Save PATCHes the run
 * via `testRunsAPI.updateTags` and invalidates the cached run so the
 * panel re-renders from the server-normalized result.
 *
 * Tags are normalized server-side (trim, lowercase keys, drop empties)
 * — the editor sends what the user typed and renders back whatever the
 * server stored.
 */
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Tag, Pencil, Plus, X } from 'lucide-react'
import { Button, Chip, TextField, Card, CardContent } from '@/components/ui'
import { testRunsAPI } from '@/lib/api'
import { toUserMessage } from '@/lib/userMessage'

interface RunTagsEditorProps {
  runId: string
  /** Current tags from the run document; undefined / empty when none. */
  tags: Record<string, string> | undefined
}

interface TagRow {
  key: string
  value: string
}

function toRows(tags: Record<string, string> | undefined): TagRow[] {
  return Object.entries(tags ?? {}).map(([key, value]) => ({ key, value }))
}

export function RunTagsEditor({ runId, tags }: RunTagsEditorProps) {
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [rows, setRows] = useState<TagRow[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const entries = Object.entries(tags ?? {})

  function startEdit() {
    const seeded = toRows(tags)
    setRows(seeded.length > 0 ? seeded : [{ key: '', value: '' }])
    setError(null)
    setEditing(true)
  }

  function updateRow(idx: number, patch: Partial<TagRow>) {
    setRows(prev => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)))
  }

  async function save() {
    setSaving(true)
    setError(null)
    // Build the map from non-empty rows; the server re-normalizes.
    const next: Record<string, string> = {}
    for (const r of rows) {
      const k = r.key.trim()
      const v = r.value.trim()
      if (k && v) next[k] = v
    }
    try {
      await testRunsAPI.updateTags(runId, next)
      await queryClient.invalidateQueries({ queryKey: ['test-run', runId] })
      setEditing(false)
    } catch (e) {
      setError(
        toUserMessage(
          e,
          "Couldn't save the run tags. Try again — if the problem continues, check your connection.",
        ),
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Tag className="h-4 w-4" />
            Tags
          </h2>
          {!editing && (
            <Button variant="outline" size="sm" onClick={startEdit}>
              <Pencil className="h-3.5 w-3.5 mr-1" />
              Edit
            </Button>
          )}
        </div>

        {!editing ? (
          entries.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 mt-3">
              {entries.map(([k, v]) => (
                <Chip key={k} asChild className="font-mono hover:bg-transparent">
                  <span>
                    <span className="text-muted-foreground">{k}</span>
                    <span className="mx-1 opacity-50">:</span>
                    <span>{v}</span>
                  </span>
                </Chip>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground mt-2">
              No tags yet. A <code className="text-xs">release</code> tag scopes
              this run into release comparisons.
            </p>
          )
        ) : (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-muted-foreground">
              Keys: lowercase letters, digits,{' '}
              <code className="text-[11px]">-</code> and{' '}
              <code className="text-[11px]">_</code>, starting with a letter
              or digit.
            </p>
            {rows.map((row, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <TextField
                  aria-label={`Tag ${idx + 1} key`}
                  value={row.key}
                  onChange={v => updateRow(idx, { key: v })}
                  placeholder="key (e.g. release)"
                  fieldClassName="flex-1 min-w-0"
                  className="font-mono text-xs"
                />
                <TextField
                  aria-label={`Tag ${idx + 1} value`}
                  value={row.value}
                  onChange={v => updateRow(idx, { value: v })}
                  placeholder="value (e.g. v2.3.0)"
                  fieldClassName="flex-1 min-w-0"
                  className="font-mono text-xs"
                />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setRows(prev => prev.filter((_, i) => i !== idx))}
                  title="Remove tag"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setRows(prev => [...prev, { key: '', value: '' }])}
            >
              <Plus className="h-3.5 w-3.5 mr-1" />
              Add tag
            </Button>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <div className="flex items-center gap-2 pt-1">
              <Button size="sm" onClick={save} disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => { setEditing(false); setError(null) }}
                disabled={saving}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
