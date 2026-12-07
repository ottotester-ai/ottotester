/**
 * "New prompt" modal — list page's "+ New prompt" button. Captures
 * name + type + optional description + optional tags + initial body
 * + commit message. The POST hits a single endpoint that creates the
 * Prompt row, seeds v1 with the supplied body + message, AND
 * activates v1 — see `routes/admin/prompts.ts` POST `/`. On success
 * the parent navigates to the new prompt's detail page.
 */
import { useEffect, useState } from 'react'
import { Button, Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Select, TextField } from '@/components/ui'
import { adminPromptsAPI, ADMIN_PROMPT_TYPES, type AdminPromptType } from '@/lib/api'

const TYPE_LABEL: Record<AdminPromptType, string> = {
  planner: 'Planner', generator: 'Generator', healer: 'Healer',
  analyzer: 'Analyzer', auditor: 'Auditor', scanner: 'Scanner',
  proposer: 'Proposer', refiner: 'Refiner', dedupJudge: 'Deduper', shared: 'Shared rules',
}

export interface NewPromptDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: (promptId: string) => void
}

export function NewPromptDialog({ open, onOpenChange, onCreated }: NewPromptDialogProps) {
  const [name, setName] = useState('')
  const [type, setType] = useState<AdminPromptType>('planner')
  const [description, setDescription] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [body, setBody] = useState('')
  const [commitMessage, setCommitMessage] = useState('initial seed')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Reset every open so a re-open after success doesn't show stale state.
  useEffect(() => {
    if (open) {
      setName('')
      setType('planner')
      setDescription('')
      setTagsInput('')
      setBody('')
      setCommitMessage('initial seed')
      setError(null)
    }
  }, [open])

  const tags = tagsInput
    .split(',')
    .map(t => t.trim())
    .filter(Boolean)

  const canSubmit =
    name.trim().length > 0 &&
    body.trim().length > 0 &&
    commitMessage.trim().length > 0 &&
    !submitting

  async function handleSubmit(): Promise<void> {
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      const out = await adminPromptsAPI.create({
        name: name.trim(),
        type,
        description: description.trim() || undefined,
        tags: tags.length > 0 ? tags : undefined,
        initialBody: body,
        commitMessage: commitMessage.trim(),
      })
      onCreated(out.prompt._id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create prompt')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !submitting && onOpenChange(o)}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>New prompt</DialogTitle>
          <DialogDescription>Creates the prompt + seeds v1 + activates it.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <TextField
              label={
                <>
                  Name <span className="text-destructive" aria-hidden="true">*</span>
                </>
              }
              id="prompt-name"
              value={name}
              onChange={setName}
              placeholder="e.g. planner.system"
              autoFocus
            />
            <div className="space-y-1">
              <Select
                label={<>Type <span className="text-destructive">*</span></>}
                labelClassName="mb-1"
                id="prompt-type"
                value={type}
                onChange={(v) => setType(v as AdminPromptType)}
                options={ADMIN_PROMPT_TYPES.map(t => ({ value: t, label: TYPE_LABEL[t] }))}
              />
            </div>
          </div>
          <TextField
            label="Description (optional)"
            id="prompt-description"
            value={description}
            onChange={setDescription}
            placeholder="What this prompt is for"
          />
          <TextField
            label="Tags (comma-separated, optional)"
            id="prompt-tags"
            value={tagsInput}
            onChange={setTagsInput}
            placeholder="experimental, wave-3"
          />
          <TextField
            multiline
            label={
              <>
                Body (v1) <span className="text-destructive" aria-hidden="true">*</span>
              </>
            }
            id="prompt-body"
            value={body}
            onChange={setBody}
            placeholder="The initial prompt text..."
            rows={8}
            className="font-mono text-sm"
          />
          <TextField
            label={
              <>
                Commit message <span className="text-destructive" aria-hidden="true">*</span>
              </>
            }
            id="prompt-commit"
            value={commitMessage}
            onChange={setCommitMessage}
          />
          {error && (
            <p className="text-sm text-destructive" role="alert">{error}</p>
          )}
        </DialogBody>
        <DialogFooter>
          <span className="mr-auto text-xs text-muted-foreground self-center">* required</span>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>Cancel</Button>
          <Button onClick={() => void handleSubmit()} disabled={!canSubmit}>
            {submitting ? 'Creating…' : 'Create + publish v1'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
