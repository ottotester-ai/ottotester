/**
 * `/admin/agents/prompts/:id` — single-prompt detail page.
 *
 * Moved from `/admin/prompts/:id` as part of the SuperAdmin → Agents
 * sub-nav reshape; the old URL still resolves via the redirect in
 * `App.tsx`.
 *
 * Layout:
 *   - Header strip: name, type pill, description (inline display),
 *     editable tag chips
 *   - Two-column body:
 *       Versions rail (left, 280px): version history newest-first;
 *       current row marked, hover-revealed Activate button on
 *       non-current rows
 *       Body view (right): in read mode, Monaco viewer of current
 *       (or DiffPane of current↔selected); in edit mode, Monaco
 *       editor of current with Save button → SaveVersionDialog
 *   - Comments thread: below the body view, simple author/text list
 *     with an Add form
 *
 * Reuses MonacoCodePane + DiffPane from pages/Tests/components/ —
 * they're framework-agnostic wrappers around Monaco that the script-
 * history surface already proved out.
 */
import { useEffect, useMemo, useState } from 'react'
import { Info } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import {
  Badge,
  Chip,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  TextField,
  ToggleButton,
} from '@/components/ui'
import {
  adminPromptsAPI,
  type AdminPromptCheck,
  type AdminPromptDetail,
  type AdminPromptType,
} from '@/lib/api'
import { MonacoCodePane } from '@/pages/Tests/components/MonacoCodePane'
import { DiffPane } from '@/pages/Tests/components/DiffPane'
import { SaveVersionDialog } from './SaveVersionDialog'
import { ActivateConfirmDialog, type ActivateTarget } from './ActivateConfirmDialog'
import { useConfirm } from '@/hooks/useConfirm'
import { useToast } from '@/hooks/useToast'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate, formatLocalDateTime } from '@/lib/utils'

const TYPE_LABEL: Record<AdminPromptType, string> = {
  planner: 'Planner', generator: 'Generator', healer: 'Healer',
  analyzer: 'Analyzer', auditor: 'Auditor', scanner: 'Scanner',
  proposer: 'Proposer', refiner: 'Refiner', dedupJudge: 'Deduper', shared: 'Shared rules',
}

const TYPE_PILL: Record<AdminPromptType, string> = {
  planner:   'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200',
  generator: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  healer:    'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-200',
  analyzer:  'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200',
  auditor:   'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200',
  scanner:   'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/40 dark:text-cyan-200',
  // Pink — distinct from the agent-loop palette; proposer is a
  // structured-output extractor, not a multi-turn agent.
  proposer:  'bg-pink-100 text-pink-800 dark:bg-pink-900/40 dark:text-pink-200',
  // Rose — the proposer's second pass, one hue over so they read as related.
  refiner:   'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200',
  // Indigo — the Deduper, a distinct hue from the agent-loop palette.
  dedupJudge:'bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-200',
  // Slate — deliberately outside the per-agent palette, because a
  // `shared` row is NOT an agent: it is a rules chunk more than one
  // agent composes, so coloring it like one would misread.
  shared:    'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100',
}

/** The history message of a version saved by "Use the current default". */
export const USE_CURRENT_DEFAULT_MESSAGE = 'Use the current default'

/** A version to make active: one already saved (`versionId`), or, for
 * "Use the current default", one saved only when the admin confirms. */
type PendingActivation = ActivateTarget & { versionId?: string }

export function PromptDetailPage() {
  const { id } = useParams<{ id: string }>()
  const tz = useUserTimezone()
  // Gate the per-comment Delete affordance behind a confirm so
  // a misclick doesn't silently drop a thread.
  const confirm = useConfirm()
  const toast = useToast()
  const [data, setData] = useState<AdminPromptDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null)
  const [editMode, setEditMode] = useState(false)
  const [draftBody, setDraftBody] = useState('')

  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [activateTarget, setActivateTarget] = useState<PendingActivation | null>(null)
  const [activating, setActivating] = useState(false)
  // The body view shows the active text beside the current default.
  const [comparingDefault, setComparingDefault] = useState(false)
  // The current default was saved but making it active failed: "Try again"
  // activates this same version rather than saving another.
  const [notActive, setNotActive] = useState<{ version: number; versionId: string } | null>(null)
  // What the checks found in the version just saved. Stays until closed.
  const [saveCheck, setSaveCheck] = useState<{ version: number; check: AdminPromptCheck } | null>(null)

  const [newTag, setNewTag] = useState('')
  const [tagSaving, setTagSaving] = useState(false)
  const [newComment, setNewComment] = useState('')
  const [commentPosting, setCommentPosting] = useState(false)
  const [opError, setOpError] = useState<string | null>(null)

  async function reload(): Promise<void> {
    if (!id) return
    setLoading(true)
    try {
      const d = await adminPromptsAPI.get(id)
      setData(d)
      setLoadError(null)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Failed to load')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
    setSelectedVersionId(null)
    setEditMode(false)
    setComparingDefault(false)
    setNotActive(null)
    setSaveCheck(null)
  }, [id])

  // Active version is the one Prompt.activeVersionId points to.
  const activeVersion = useMemo(() => {
    if (!data) return null
    return data.versions.find(v => v._id === data.prompt.activeVersionId) ?? null
  }, [data])

  const selectedVersion = useMemo(() => {
    if (!data || !selectedVersionId) return null
    return data.versions.find(v => v._id === selectedVersionId) ?? null
  }, [data, selectedVersionId])

  // Seed the edit draft with the current active body whenever we
  // enter edit mode or the active version changes underneath.
  useEffect(() => {
    if (editMode) setDraftBody(activeVersion?.body ?? '')
  }, [editMode, activeVersion])

  /** Show what the save check found, after every path that saves a
   * version, until closed. A prompt no checked agent reads has nothing to
   * show. */
  function showSaveCheck(saved: { version: number; check?: AdminPromptCheck }): void {
    if (saved.check && saved.check.status !== 'not checked') {
      setSaveCheck({ version: saved.version, check: saved.check })
    }
  }

  async function handleSaveVersion(input: { commitMessage: string; details?: string; publish: boolean }): Promise<void> {
    if (!id) return
    // Defense-in-depth: the Save button is already disabled when
    // the draft is blank, but a stale state or programmatic call
    // shouldn't be able to write an empty body. Same trim semantics
    // the button's disabled check uses.
    if (draftBody.trim().length === 0) {
      setOpError('Body cannot be empty.')
      return
    }
    setSaving(true)
    setOpError(null)
    try {
      const fullMessage = input.details ? `${input.commitMessage}\n\n${input.details}` : input.commitMessage
      const newVersion = await adminPromptsAPI.createVersion(id, {
        body: draftBody,
        commitMessage: fullMessage,
      })
      showSaveCheck(newVersion)
      if (input.publish) {
        await adminPromptsAPI.activate(id, newVersion._id)
      }
      setSaveDialogOpen(false)
      setEditMode(false)
      setSelectedVersionId(null)
      await reload()
    } catch (e) {
      setOpError(e instanceof Error ? e.message : 'Save failed')
    } finally {
      setSaving(false)
    }
  }

  async function handleActivate(): Promise<void> {
    if (!id || !activateTarget) return
    const target = activateTarget
    setActivating(true)
    setOpError(null)
    let versionId = target.versionId
    if (!versionId) {
      // "Use the current default": saved only now that the admin confirmed,
      // so Cancel leaves nothing behind.
      try {
        const saved = await adminPromptsAPI.createVersion(id, {
          body: data?.currentDefault ?? '',
          commitMessage: USE_CURRENT_DEFAULT_MESSAGE,
        })
        versionId = saved._id
        showSaveCheck(saved)
      } catch (e) {
        setOpError(e instanceof Error ? e.message : 'Save failed')
        setActivating(false)
        return
      }
    }
    try {
      await adminPromptsAPI.activate(id, versionId)
      setActivateTarget(null)
      setSelectedVersionId(null)
      if (target.pending) {
        setComparingDefault(false)
        toast({ variant: 'success', title: 'Now using the current default' })
      }
      await reload()
    } catch (e) {
      if (target.pending) {
        // Saved, not active: say so, and let "Try again" activate it.
        setActivateTarget(null)
        setNotActive({ version: target.version, versionId })
        await reload()
      } else {
        setOpError(e instanceof Error ? e.message : 'Activate failed')
      }
    } finally {
      setActivating(false)
    }
  }

  async function handleRetryActivate(): Promise<void> {
    if (!id || !notActive) return
    setActivating(true)
    try {
      await adminPromptsAPI.activate(id, notActive.versionId)
      setNotActive(null)
      setComparingDefault(false)
      toast({ variant: 'success', title: 'Now using the current default' })
      await reload()
    } catch {
      // The box stays, and says the same thing.
    } finally {
      setActivating(false)
    }
  }

  async function handleAddTag(): Promise<void> {
    if (!id || !data) return
    const t = newTag.trim()
    if (!t) return
    setTagSaving(true)
    setOpError(null)
    try {
      const next = [...data.prompt.tags, t]
      const updated = await adminPromptsAPI.updateTags(id, next)
      setData({ ...data, prompt: updated })
      setNewTag('')
    } catch (e) {
      setOpError(e instanceof Error ? e.message : 'Tag update failed')
    } finally {
      setTagSaving(false)
    }
  }

  async function handleRemoveTag(tag: string): Promise<void> {
    if (!id || !data) return
    setTagSaving(true)
    setOpError(null)
    try {
      const next = data.prompt.tags.filter(t => t !== tag)
      const updated = await adminPromptsAPI.updateTags(id, next)
      setData({ ...data, prompt: updated })
    } catch (e) {
      setOpError(e instanceof Error ? e.message : 'Tag update failed')
    } finally {
      setTagSaving(false)
    }
  }

  async function handleAddComment(): Promise<void> {
    if (!id || !data) return
    const text = newComment.trim()
    if (!text) return
    setCommentPosting(true)
    setOpError(null)
    try {
      const c = await adminPromptsAPI.addComment(id, text)
      setData({ ...data, prompt: { ...data.prompt, comments: [...data.prompt.comments, c] } })
      setNewComment('')
    } catch (e) {
      setOpError(e instanceof Error ? e.message : 'Comment post failed')
    } finally {
      setCommentPosting(false)
    }
  }

  async function handleRemoveComment(commentId: string): Promise<void> {
    if (!id || !data) return
    const ok = await confirm({
      title: 'Delete this comment?',
      description: 'The comment is permanently removed from the thread.',
      confirmLabel: 'Delete comment',
      destructive: true,
    })
    if (!ok) return
    setOpError(null)
    try {
      await adminPromptsAPI.removeComment(id, commentId)
      setData({
        ...data,
        prompt: { ...data.prompt, comments: data.prompt.comments.filter(c => c.id !== commentId) },
      })
    } catch (e) {
      setOpError(e instanceof Error ? e.message : 'Comment delete failed')
    }
  }

  if (loading && !data) {
    return <p className="text-sm text-muted-foreground">Loading prompt…</p>
  }
  if (loadError && !data) {
    return <p className="text-sm text-destructive" role="alert">{loadError}</p>
  }
  if (!data) return null

  const { prompt, versions } = data
  // The code default, when this edited prompt differs from it.
  const currentDefault = data.currentDefault ?? null
  const showDefault = comparingDefault && currentDefault !== null && activeVersion !== null && !editMode
  // A shared block's agents; null for an agent's own prompt. Read from
  // `data`, not `prompt`, so a tag edit (which replaces `prompt`) keeps it.
  const usedBy = data.usedBy ?? null
  // Agents whose prompt couldn't be built, so may be missing from usedBy.
  const usedByUnread = data.usedByUnread ?? []

  return (
    <div className="space-y-4 max-w-full">
      <div className="text-xs text-muted-foreground">
        <Link to="/admin" className="hover:text-foreground">Global Admin</Link>
        {' · '}
        <Link to="/admin/models" className="hover:text-foreground">AI Models</Link>
        {' · '}
        <Link to="/admin/models/prompts" className="hover:text-foreground">Prompts</Link>
        {' · '}
        <span className="font-mono">{prompt.name}</span>
      </div>

      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold font-mono flex items-center gap-2">
            {prompt.name}
            <span className={`text-xs font-sans font-semibold px-2 py-0.5 rounded ${TYPE_PILL[prompt.type]}`}>
              {TYPE_LABEL[prompt.type]}
            </span>
          </h1>
          {prompt.description && (
            <p className="text-sm text-muted-foreground mt-1">{prompt.description}</p>
          )}
          {usedBy && (
            <div className="flex flex-wrap items-center gap-2 mt-3 text-xs text-muted-foreground">
              <span className="uppercase tracking-wider font-semibold">Used by</span>
              {usedBy.length === 0 ? (
                <span className="italic">No agents</span>
              ) : (
                <>
                  {usedBy.map(agent => (
                    // A label, not a button: a plain Chip.
                    <Chip key={agent} className="px-2 py-0.5 text-[11px] text-foreground hover:bg-transparent">
                      {TYPE_LABEL[agent]}
                    </Chip>
                  ))}
                  <span>· Activating a new version changes what each of these agents is told.</span>
                </>
              )}
              {usedByUnread.length > 0 && (
                <span className="italic">· Couldn't read: {usedByUnread.map(a => TYPE_LABEL[a]).join(', ')}</span>
              )}
            </div>
          )}
        </div>
        <div className="flex gap-2 items-center">
          {!editMode && (
            <Button onPress={() => { setEditMode(true); setSelectedVersionId(null) }}>
              Edit body
            </Button>
          )}
          {editMode && (
            <>
              <Button variant="outline" onPress={() => setEditMode(false)} disabled={saving}>Cancel</Button>
              <Button
                onPress={() => setSaveDialogOpen(true)}
                disabled={
                  saving
                  || draftBody === (activeVersion?.body ?? '')
                  || draftBody.trim().length === 0
                }
              >
                Save new version
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs uppercase tracking-wider text-muted-foreground font-semibold">Tags</span>
        {prompt.tags.length === 0 && (
          <span className="text-xs text-muted-foreground italic">none</span>
        )}
        {prompt.tags.map(t => (
          <span key={t} className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded bg-muted">
            {t}
            <Button
              variant="bare"
              type="button"
              onPress={() => void handleRemoveTag(t)}
              disabled={tagSaving}
              className="text-muted-foreground hover:text-destructive"
              aria-label={`Remove tag ${t}`}
            >×</Button>
          </span>
        ))}
        <TextField
          aria-label="New tag"
          value={newTag}
          onChange={setNewTag}
          onKeyDown={(e) => { if (e.key === 'Enter') void handleAddTag() }}
          placeholder="+ add tag"
          fieldClassName="w-32"
          className="h-7 text-xs"
        />
      </div>

      {opError && (
        <p className="text-sm text-destructive" role="alert">{opError}</p>
      )}

      {currentDefault !== null && !editMode && (
        <div role="note" className="flex flex-wrap items-start gap-2.5 rounded-md border border-blue-300 bg-blue-50 px-3.5 py-3 text-sm dark:border-blue-800 dark:bg-blue-950/40">
          <Info aria-hidden="true" className="mt-px h-[18px] w-[18px] flex-none text-blue-700 dark:text-blue-300" />
          <p className="flex-1 min-w-[16rem] text-muted-foreground">
            <span className="font-medium text-foreground">Your prompt differs from the current default.</span>{' '}
            This prompt was edited here, so the updates we ship don't replace it. Compare the two to see what's different.
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onPress={() => { setComparingDefault(c => !c); setSelectedVersionId(null) }}
            >
              {comparingDefault ? 'Hide comparison' : 'Compare'}
            </Button>
            <Button
              size="sm"
              disabled={notActive !== null}
              onPress={() => setActivateTarget({ version: prompt.nextVersion, commitMessage: USE_CURRENT_DEFAULT_MESSAGE, pending: true })}
            >
              Use the current default
            </Button>
          </div>
        </div>
      )}

      {notActive && (
        <div role="alert" className="rounded-md border border-warning bg-warning/10 px-3.5 py-3 text-sm">
          <div className="flex items-center gap-2">
            <span className="font-medium">v{notActive.version} was saved, but it isn't active yet.</span>
            <Button variant="outline" size="sm" className="ml-auto" onPress={() => void handleRetryActivate()} disabled={activating}>
              Try again
            </Button>
          </div>
          <p className="mt-1 text-muted-foreground">
            The agents still use v{activeVersion?.version ?? '?'}. v{notActive.version} is in the version list.
          </p>
        </div>
      )}

      {saveCheck && <SaveCheckBox version={saveCheck.version} check={saveCheck.check} onClose={() => setSaveCheck(null)} />}

      <div className="grid grid-cols-[280px_1fr] gap-4 min-h-[480px]">
        {/* Versions rail */}
        <Card className="overflow-hidden flex flex-col">
          <CardHeader className="py-3">
            <CardTitle className="text-sm">Versions ({versions.length})</CardTitle>
          </CardHeader>
          <CardContent className="flex-1 overflow-y-auto p-2 space-y-1">
            {versions.length === 0 && (
              <p className="text-xs text-muted-foreground italic p-2">No versions yet.</p>
            )}
            {versions.map(v => {
              const isCurrent = v._id === prompt.activeVersionId
              const isSelected = v._id === selectedVersionId
              return (
                <div key={v._id} className="relative group">
                  <ToggleButton
                    pressed={isSelected}
                    insetFocus
                    onPressedChange={() => {
                      if (editMode) return
                      setComparingDefault(false)
                      setSelectedVersionId(prev => prev === v._id ? null : v._id)
                    }}
                    aria-current={isCurrent ? 'true' : undefined}
                    disabled={editMode}
                    className={`block w-full text-left px-2 py-2 rounded-md border-2 ${
                      isSelected
                        ? 'border-primary bg-primary/5'
                        : isCurrent
                          ? 'border-emerald-500/40 bg-emerald-500/5'
                          : 'border-transparent hover:bg-muted'
                    } ${editMode ? 'opacity-50 cursor-not-allowed' : ''}`}
                  >
                    <div className="flex items-baseline gap-1.5">
                      <span className="text-xs font-mono font-semibold">v{v.version}</span>
                      <span className="text-xs flex-1 truncate" title={v.commitMessage}>
                        {v.commitMessage.split('\n')[0]}
                      </span>
                    </div>
                    <div className="text-[10px] text-muted-foreground mt-1 flex items-center gap-1 flex-wrap">
                      <span>{formatDate(v.createdAt, tz)}</span>
                      {isCurrent && <span className="text-emerald-600 dark:text-emerald-400">· active</span>}
                      {!isCurrent && v.activatedAt && v.expiredAt && (
                        <span>· active {formatDate(v.activatedAt, tz)} → {formatDate(v.expiredAt, tz)}</span>
                      )}
                      {!isCurrent && !v.activatedAt && (
                        <span className="italic">· never active</span>
                      )}
                    </div>
                  </ToggleButton>
                  {!isCurrent && !editMode && (
                    <Button
                      variant="bare"
                      type="button"
                      onPress={() => setActivateTarget({ version: v.version, commitMessage: v.commitMessage, versionId: v._id })}
                      aria-label={`Activate v${v.version}`}
                      className={`absolute right-2 bottom-2 text-[10px] px-2 py-0.5 rounded border bg-background hover:bg-muted ${
                        isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                      }`}
                    >
                      Activate
                    </Button>
                  )}
                </div>
              )
            })}
          </CardContent>
        </Card>

        {/* Body view */}
        <div className="border rounded-md overflow-hidden bg-card flex flex-col min-h-[480px]">
          <div className="px-3 py-1 border-b text-[10px] uppercase tracking-wider text-muted-foreground font-semibold flex items-center gap-2">
            <span>
              {editMode
                ? 'Editing body'
                : showDefault
                  ? `Comparing v${activeVersion?.version ?? '?'} (current) ↔ current default`
                  : selectedVersion ? `Comparing v${selectedVersion.version} ↔ v${activeVersion?.version ?? '?'} (current)` : 'Active body'}
              {activeVersion && !editMode && !selectedVersion && !showDefault && (
                <span className="ml-2 font-normal normal-case text-foreground/80">v{activeVersion.version}</span>
              )}
            </span>
          </div>
          <div className="flex-1 min-h-0">
            {editMode ? (
              <MonacoCodePane
                value={draftBody}
                onChange={setDraftBody}
                readOnly={false}
                language="markdown"
              />
            ) : showDefault && activeVersion && currentDefault !== null ? (
              <DiffPane
                original={activeVersion.body}
                modified={currentDefault}
                originalLabel={`v${activeVersion.version} · current`}
                modifiedLabel="Current default"
                language="markdown"
              />
            ) : selectedVersion && activeVersion ? (
              <DiffPane
                original={activeVersion.body}
                modified={selectedVersion.body}
                originalLabel={`v${activeVersion.version} · current`}
                modifiedLabel={`v${selectedVersion.version} · selected`}
                language="markdown"
              />
            ) : activeVersion ? (
              <MonacoCodePane value={activeVersion.body} readOnly language="markdown" />
            ) : (
              <p className="text-sm text-muted-foreground italic p-4">No active version.</p>
            )}
          </div>
        </div>
      </div>

      {/* Comments */}
      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm">
            Comments ({prompt.comments.length})
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {prompt.comments.length === 0 && (
            <p className="text-xs text-muted-foreground italic">No comments yet.</p>
          )}
          {prompt.comments.map(c => (
            <div key={c.id} className="border rounded-md p-3 bg-muted/20 group">
              <div className="flex items-center gap-2 text-xs">
                {/* Who wrote the version: a tag, on a span. */}
                <Chip className="px-2 py-0.5 font-mono text-[10px] font-normal hover:bg-transparent">
                  {c.authorUserId.slice(0, 8)}
                </Chip>
                <span className="text-muted-foreground">{formatLocalDateTime(c.createdAt, tz)}</span>
                <Button
                  variant="bare"
                  type="button"
                  onPress={() => void handleRemoveComment(c.id)}
                  className="ml-auto text-muted-foreground hover:text-destructive opacity-0 group-hover:opacity-100"
                  aria-label="Delete comment"
                >Delete</Button>
              </div>
              <p className="text-sm mt-1 whitespace-pre-wrap">{c.text}</p>
            </div>
          ))}
          <div className="flex gap-2 items-start pt-2 border-t">
            <TextField
              multiline
              aria-label="New comment"
              value={newComment}
              onChange={setNewComment}
              placeholder="Add a comment…"
              rows={2}
              fieldClassName="flex-1"
              className="text-sm"
            />
            <Button
              onPress={() => void handleAddComment()}
              disabled={commentPosting || !newComment.trim()}
            >
              Post
            </Button>
          </div>
        </CardContent>
      </Card>

      <SaveVersionDialog
        open={saveDialogOpen}
        onOpenChange={setSaveDialogOpen}
        nextVersionPreview={prompt.nextVersion}
        onSubmit={handleSaveVersion}
        saving={saving}
      />
      <ActivateConfirmDialog
        open={activateTarget !== null}
        onOpenChange={(o) => !activating && !o && setActivateTarget(null)}
        target={activateTarget}
        currentVersion={activeVersion?.version ?? null}
        onConfirm={handleActivate}
        activating={activating}
      />

    </div>
  )
}

/** What the checks found in the version just saved. Saving already
 * worked; this only warns, and stays until closed. A check that couldn't
 * finish says so, rather than showing nothing. */
function SaveCheckBox({ version, check, onClose }: { version: number; check: AdminPromptCheck; onClose: () => void }) {
  if (check.status === 'not checked') return null
  if (check.status === 'checked' && check.warnings.length === 0) return null
  return (
    <div role="alert" className="rounded-md border border-warning bg-warning/10 px-3.5 py-3 text-sm">
      <div className="flex items-center gap-2">
        {check.status === 'checked' ? (
          <>
            <Badge variant="statusWarn">{check.warnings.length} warning{check.warnings.length === 1 ? '' : 's'}</Badge>
            <span className="font-medium">Saved as v{version}. Some of its text may be wrong.</span>
          </>
        ) : (
          <>
            <Badge variant="statusOff">Not checked</Badge>
            <span className="font-medium">Saved as v{version}. Its text couldn't be checked this time.</span>
          </>
        )}
        <Button variant="bare" type="button" onPress={onClose} aria-label="Close" className="ml-auto text-muted-foreground hover:text-foreground">×</Button>
      </div>
      {check.status === 'checked' ? (
        <ul className="mt-2 space-y-1.5">
          {check.warnings.map(w => (
            <li key={`${w.check}|${w.phrase}`} className="flex gap-2">
              <span className="w-14 flex-none font-mono text-xs text-muted-foreground">Line {w.line}</span>
              <span>{w.message}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-muted-foreground">The save worked. Save again in a minute to check it.</p>
      )}
    </div>
  )
}
