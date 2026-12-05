/**
 * `/api/admin/prompts` — superadmin-only management surface for the
 * agent-prompt store. Wraps `domain/prompts/promptRepository`
 * with HTTP + audit; nothing here is exposed to customer-facing
 * surfaces (by a settled decision that operator-tier knobs live
 * in the superadmin tier, not in the Settings page).
 *
 * Endpoints:
 *
 *   GET    /                       — list (optional `?type=`); a shared
 *                                     block's row says which agents use it
 *   GET    /:id                    — prompt + version list (newest first),
 *                                     plus `usedBy` for a shared block, and
 *                                     `currentDefault` when an edited
 *                                     prompt differs from its default
 *   GET    /:id/versions/:vid      — one version's body
 *   POST   /                       — create new Prompt + seed v1 + activate
 *   POST   /:id/versions           — save new version (NOT activated),
 *                                     with `check`: the agent instructions
 *                                     checks run on the saved text
 *   POST   /:id/activate           — flip the active pointer
 *   PATCH  /:id/tags               — replace tag array
 *   POST   /:id/comments           — add comment
 *   DELETE /:id/comments/:cid      — remove comment
 *
 * Every write fires an audit row via `auditedAction`. The audit log
 * is the authoritative chronology of activation windows; the
 * `activatedAt` / `expiredAt` columns on PromptVersion are a
 * UI-convenience denormalization (see promptRepository.ts JSDoc).
 *
 * Auth: `requireSession + requireSuperadmin` mounted at module scope
 * (matches `admin/pricing.ts` and `admin/orgs.ts` patterns). The
 * frontend's `RequireSuperadmin` route wrapper is UX defense-in-depth.
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import * as promptRepo from '@server/domain/prompts/promptRepository.js'
import { PROMPT_TYPES, type PromptType } from '@server/db/models/Prompt.js'
import { sharedBlockUsers, type SharedBlockAgent, type SharedBlockUsers } from '@server/application/agents/prompts/sharedRuleKeys.js'
import { checkSavedPrompt } from '@server/application/agents/prompts/instructionChecks.js'
import { startLoadingBrowserTools } from '@server/infrastructure/playwright/browserToolList.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

/** The agents that use a shared block, read from the code that builds each
 * agent's prompt (`sharedBlockUsers`). `null` for an agent's own prompt,
 * which nothing else includes; an empty list for a shared prompt no
 * agent's code includes, such as one an admin created by hand. */
function usedByOf(type: PromptType, name: string, found: SharedBlockUsers | null): SharedBlockAgent[] | null {
  return type === 'shared' ? found?.users.get(name) ?? [] : null
}

/** For a shared block, the agents whose prompt couldn't be built, so may
 * use it without being listed (an edited prompt with a broken token).
 * `null` for an agent's own prompt. */
function usedByUnreadOf(type: PromptType, found: SharedBlockUsers | null): SharedBlockAgent[] | null {
  return type === 'shared' ? found?.unread ?? [] : null
}

function isPromptType(v: unknown): v is PromptType {
  return typeof v === 'string' && (PROMPT_TYPES as readonly string[]).includes(v)
}

// ── Reads ──────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
  try {
    const typeRaw = req.query.type
    const type = typeof typeRaw === 'string' ? typeRaw : undefined
    if (type !== undefined && !isPromptType(type)) {
      return res.status(400).json({ error: `unknown type '${type}'` })
    }
    const rows = await promptRepo.list({ type })

    // Enrich each row with the ACTIVE VERSION NUMBER + comment count;
    // strip the comments array. Two reasons:
    //   - The UI's "Active vN" label can't be derived from
    //     `nextVersion - 1` because that's wrong after rollback (we
    //     keep incrementing nextVersion even when activating an
    //     older version). The active version number has to come
    //     from `PromptVersion.findById(activeVersionId).version`.
    //   - The list response shouldn't carry full comment payloads
    //     since the list page only renders a count; payload size
    //     scales with N prompts × M comments otherwise.
    // One batched Mongo read for all active versions, then map.
    const activeIds = rows.map(r => r.activeVersionId).filter((v): v is string => Boolean(v))
    const activeVersions = await promptRepo.findVersionsByIds(activeIds)
    const versionByVersionId = new Map(activeVersions.map(v => [v._id, v.version]))
    // Builds each agent's prompt, so only when a shared row is listed.
    const found = rows.some(r => r.type === 'shared') ? await sharedBlockUsers() : null

    const lightweight = rows.map(r => ({
      _id: r._id,
      name: r.name,
      type: r.type,
      description: r.description,
      activeVersionId: r.activeVersionId,
      activeVersion: r.activeVersionId ? versionByVersionId.get(r.activeVersionId) ?? null : null,
      nextVersion: r.nextVersion,
      tags: r.tags,
      commentCount: r.comments.length,
      usedBy: usedByOf(r.type, r.name, found),
      usedByUnread: usedByUnreadOf(r.type, found),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }))
    res.json({ prompts: lightweight })
  } catch (err) {
    console.error('[admin/prompts GET] failed:', err)
    res.status(500).json({ error: 'failed to list prompts' })
  }
})

router.get('/:id', async (req, res) => {
  try {
    const prompt = await promptRepo.findById(String(req.params.id))
    if (!prompt) return res.status(404).json({ error: 'prompt not found' })
    const versions = await promptRepo.listVersions(prompt._id)
    // Beside `prompt`, not inside it: the screen replaces its copy of
    // `prompt` with what a tag edit returns, and this would be lost.
    const found = prompt.type === 'shared' ? await sharedBlockUsers() : null
    // The save checks need the browser tool list. Opening a prompt is the
    // first sign a save may follow, so loading starts here, in the
    // background, once (`browserToolList.ts`).
    startLoadingBrowserTools()
    res.json({
      prompt,
      versions,
      usedBy: usedByOf(prompt.type, prompt.name, found),
      usedByUnread: usedByUnreadOf(prompt.type, found),
      currentDefault: await promptRepo.differingDefault(prompt),
    })
  } catch (err) {
    console.error('[admin/prompts GET /:id] failed:', err)
    res.status(500).json({ error: 'failed to fetch prompt' })
  }
})

router.get('/:id/versions/:versionId', async (req, res) => {
  try {
    const version = await promptRepo.findVersionById(String(req.params.versionId))
    if (!version || version.promptId !== String(req.params.id)) {
      return res.status(404).json({ error: 'version not found for this prompt' })
    }
    res.json(version)
  } catch (err) {
    console.error('[admin/prompts GET /:id/versions/:vid] failed:', err)
    res.status(500).json({ error: 'failed to fetch version' })
  }
})

// ── Writes ─────────────────────────────────────────────────────────

/** Create a new prompt + seed v1 + activate it in one operation —
 * matches the mockup's "Create + publish v1" button. Body:
 *   { name, type, description?, tags?, initialBody, commitMessage }
 * `commitMessage` is required because every write to the prompt
 * store carries an operator-supplied "why" (mirrors the manual-save
 * dialog). If publish=false were ever added, the seed
 * version would still be created but not activated — for v1 we
 * always activate. */
router.post('/', async (req, res) => {
  try {
    const body = req.body as {
      name?: unknown
      type?: unknown
      description?: unknown
      tags?: unknown
      initialBody?: unknown
      commitMessage?: unknown
    }
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return res.status(400).json({ error: 'name is required' })
    }
    if (!isPromptType(body.type)) {
      return res.status(400).json({ error: 'type must be one of: ' + PROMPT_TYPES.join(', ') })
    }
    if (typeof body.initialBody !== 'string' || !body.initialBody) {
      return res.status(400).json({ error: 'initialBody is required' })
    }
    if (typeof body.commitMessage !== 'string' || !body.commitMessage.trim()) {
      return res.status(400).json({ error: 'commitMessage is required' })
    }
    const description = typeof body.description === 'string' ? body.description : undefined
    const tags = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string') : undefined

    // Create the Prompt OUTSIDE auditedAction first so we can pass
    // the real `_id` as `targetId`. `auditedAction`'s captureAfter
    // populates the audit row's `after` field but can't mutate the
    // context (see infrastructure/audit/auditedAction.ts) — so a
    // hardcoded targetId='' would write a forensically-useless row.
    // The prompt-create is also the only step here that can fail
    // for bad-input reasons (duplicate name); doing it first means
    // a 4xx response surfaces cleanly without a half-written audit
    // row. The audit row that follows tags the COMPLETE creation
    // (prompt + v1 + activation) as a single `prompt.created`
    // event because that's what an operator did from their POV.
    const prompt = await promptRepo.create({
      name: body.name as string,
      type: body.type as PromptType,
      description,
      tags,
    })
    const created = await auditedAction(
      {
        action: AUDIT_ACTIONS.prompt.created,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.prompt,
        targetId: prompt._id,
        meta: { name: prompt.name, type: prompt.type, via: req.originalUrl },
      },
      async () => {
        const v1 = await promptRepo.createVersion({
          promptId: prompt._id,
          body: body.initialBody as string,
          authorUserId: req.user!.id,
          commitMessage: body.commitMessage as string,
        })
        const published = await promptRepo.publishVersion({
          promptId: prompt._id,
          versionId: v1._id,
        })
        return { prompt: published.prompt, version: published.version }
      },
      (out) => ({ promptId: out.prompt._id, name: out.prompt.name, version: out.version.version }),
    )
    res.status(201).json(created)
  } catch (err) {
    const status = (err as { _httpStatus?: number })?._httpStatus ?? 500
    const message = err instanceof Error ? err.message : String(err)
    if (status >= 500) console.error('[admin/prompts POST] failed:', err)
    res.status(status).json({ error: message })
  }
})

/** Save a new version (NOT activated). Body: { body, commitMessage }. */
router.post('/:id/versions', async (req, res) => {
  try {
    const promptId = String(req.params.id)
    const body = req.body as { body?: unknown; commitMessage?: unknown }
    if (typeof body.body !== 'string' || !body.body) {
      return res.status(400).json({ error: 'body is required' })
    }
    if (typeof body.commitMessage !== 'string' || !body.commitMessage.trim()) {
      return res.status(400).json({ error: 'commitMessage is required' })
    }

    const prompt = await promptRepo.findById(promptId)
    if (!prompt) return res.status(404).json({ error: 'prompt not found' })

    const version = await auditedAction(
      {
        action: AUDIT_ACTIONS.prompt.version_created,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.prompt,
        targetId: promptId,
        meta: { name: prompt.name, via: req.originalUrl },
      },
      async () => promptRepo.createVersion({
        promptId,
        body: body.body as string,
        authorUserId: req.user!.id,
        commitMessage: body.commitMessage as string,
      }),
      (v) => ({ version: v.version, versionId: v._id }),
    )
    // The version is saved whatever the checks find; they only warn. The
    // version's own fields stay at the top level, as before, so a client
    // that reads only them is unaffected.
    const check = await checkSavedPrompt(prompt, body.body as string)
    res.status(201).json({ ...version, check })
  } catch (err) {
    console.error('[admin/prompts POST /:id/versions] failed:', err)
    res.status(500).json({ error: 'failed to save version' })
  }
})

/** Activate a version (publish). Body: { versionId }. */
router.post('/:id/activate', async (req, res) => {
  try {
    const promptId = String(req.params.id)
    const body = req.body as { versionId?: unknown }
    if (typeof body.versionId !== 'string' || !body.versionId) {
      return res.status(400).json({ error: 'versionId is required' })
    }

    const before = await promptRepo.findById(promptId)
    if (!before) return res.status(404).json({ error: 'prompt not found' })
    const beforeActive = before.activeVersionId
      ? await promptRepo.findVersionById(before.activeVersionId)
      : null

    const result = await auditedAction(
      {
        action: AUDIT_ACTIONS.prompt.published,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.prompt,
        targetId: promptId,
        meta: { name: before.name, via: req.originalUrl },
        before: { activeVersion: beforeActive?.version ?? null, activeVersionId: before.activeVersionId ?? null },
      },
      async () => promptRepo.publishVersion({
        promptId,
        versionId: body.versionId as string,
      }),
      (r) => ({ activeVersion: r.version.version, activeVersionId: r.version._id }),
    )
    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // 409 is for the CAS race ONLY — a client that retries gets a
    // chance to succeed once the other publisher's pointer is
    // settled. "Does not belong" means the caller supplied a
    // versionId that's tied to a different prompt entirely; retry
    // would loop forever. That's bad input (400), not a conflict.
    if (msg.includes('concurrent publish detected')) {
      return res.status(409).json({ error: msg })
    }
    if (msg.includes('does not belong')) {
      return res.status(400).json({ error: msg })
    }
    console.error('[admin/prompts POST /:id/activate] failed:', err)
    res.status(500).json({ error: 'failed to activate version' })
  }
})

/** Replace the tag array. Body: { tags: string[] }. */
router.patch('/:id/tags', async (req, res) => {
  try {
    const promptId = String(req.params.id)
    const body = req.body as { tags?: unknown }
    if (!Array.isArray(body.tags) || !body.tags.every(t => typeof t === 'string')) {
      return res.status(400).json({ error: 'tags must be an array of strings' })
    }

    const before = await promptRepo.findById(promptId)
    if (!before) return res.status(404).json({ error: 'prompt not found' })

    const updated = await auditedAction(
      {
        action: AUDIT_ACTIONS.prompt.tags_updated,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.prompt,
        targetId: promptId,
        meta: { name: before.name, via: req.originalUrl },
        before: { tags: before.tags },
      },
      async () => promptRepo.updateTags(promptId, body.tags as string[]),
      (p) => ({ tags: p.tags }),
    )
    res.json(updated)
  } catch (err) {
    console.error('[admin/prompts PATCH /:id/tags] failed:', err)
    res.status(500).json({ error: 'failed to update tags' })
  }
})

/** Add a comment. Body: { text: string }. */
router.post('/:id/comments', async (req, res) => {
  try {
    const promptId = String(req.params.id)
    const body = req.body as { text?: unknown }
    if (typeof body.text !== 'string' || !body.text.trim()) {
      return res.status(400).json({ error: 'text is required' })
    }

    const prompt = await promptRepo.findById(promptId)
    if (!prompt) return res.status(404).json({ error: 'prompt not found' })

    const comment = await auditedAction(
      {
        action: AUDIT_ACTIONS.prompt.comment_added,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.prompt,
        targetId: promptId,
        meta: { name: prompt.name, via: req.originalUrl },
      },
      async () => promptRepo.addComment({
        promptId,
        authorUserId: req.user!.id,
        text: body.text as string,
      }),
      (c) => ({ commentId: c.id }),
    )
    res.status(201).json(comment)
  } catch (err) {
    console.error('[admin/prompts POST /:id/comments] failed:', err)
    res.status(500).json({ error: 'failed to add comment' })
  }
})

/** Remove a comment by its UUID. Idempotent on missing comment id;
 * 404 on missing prompt id. */
router.delete('/:id/comments/:commentId', async (req, res) => {
  try {
    const promptId = String(req.params.id)
    const commentId = String(req.params.commentId)
    const prompt = await promptRepo.findById(promptId)
    if (!prompt) return res.status(404).json({ error: 'prompt not found' })

    await auditedAction(
      {
        action: AUDIT_ACTIONS.prompt.comment_removed,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.prompt,
        targetId: promptId,
        meta: { name: prompt.name, commentId, via: req.originalUrl },
      },
      async () => promptRepo.removeComment(promptId, commentId),
      () => ({ commentId }),
    )
    res.json({ ok: true })
  } catch (err) {
    console.error('[admin/prompts DELETE /:id/comments/:cid] failed:', err)
    res.status(500).json({ error: 'failed to remove comment' })
  }
})

export default router
