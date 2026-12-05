/**
 * `/api/admin/rag` — Global Admin RAG inspector.
 *
 * Three endpoints, all behind `requireSession + requireSuperadmin`:
 *
 *   POST  /query           run all four retrievers (top-K, dense,
 *                          lexical, hybrid) side-by-side for an
 *                          ad-hoc (variant, agent, query) tuple.
 *                          Bypasses `HINT_RETRIEVAL_MODE` so the
 *                          inspector still works on an install where
 *                          mode would have skipped RAG.
 *
 *   GET   /sample-queries  list recent verbatim queries the agents
 *                          actually emitted, read from the
 *                          `hintRetrievals` BI collection. Feeds the
 *                          "Recent agent searches" list so an operator
 *                          doesn't have to invent a query — they pick
 *                          one the agent really ran and re-run all
 *                          four retrievers against today's index.
 *
 *   GET   /config          resolve what this install uses RIGHT NOW:
 *                          the current `HINT_RETRIEVAL_MODE`
 *                          and `HINT_RETRIEVER`. Powers the live
 *                          status chip on the inspector page so the
 *                          page header never has to hardcode claims
 *                          like "this install serves top-K"
 *                          that rot when env values rotate.
 *
 * Read-only — no writes other than the audit row each inspector
 * query emits.
 *
 * Auth: identical to `routes/admin/prompts.ts` — `requireSession`
 * threads the session cookie, `requireSuperadmin` enforces the
 * cross-org tier (Global Admin).
 */
import { Router } from 'express'
import {
  requireSession,
  requireSuperadmin,
} from '@server/infrastructure/auth/middleware.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as workspaceRepo from '@server/domain/workspaces/workspaceRepository.js'
import * as hintRepo from '@server/domain/hints/hintRepository.js'
import { getHintRetriever, resolveRetrieverKind, type HintRetrieverKind } from '@server/domain/hints/retrieval/retrieverFactory.js'
import { rrfFuse } from '@server/domain/hints/retrieval/HybridHintRetriever.js'
import { buildHintQueryText } from '@server/domain/hints/retrieval/queryBuilder.js'
import { resolveRetrievalMode, type HintRetrievalMode } from '@server/domain/hints/retrieval/mode.js'
import type { ScoredHint } from '@server/domain/hints/retrieval/types.js'

/** Over-fetch factor for the lexical retriever, mirroring what
 * `HybridHintRetriever` applies internally. Pulled to the inspector
 * for two reasons: (a) the fused `hybrid` column is computed here
 * from the dense + lexical results via `rrfFuse`, so we need the
 * same candidate pool size hybrid would have seen; (b) the hybrid
 * column's contribution chips need to look up every hit's lexical
 * rank/score, and lexical hits beyond `k` are still candidates for
 * the fused output — fetching only `k` would have shown "LX —" for
 * those even though lexical contributed. */
const LEXICAL_OVERFETCH = 4
import { getHintRetrievalRepository } from '@server/infrastructure/bi/hintRetrievalRepository.js'
import {
  auditedAction,
  AUDIT_ACTIONS,
  AUDIT_TARGET_TYPES,
} from '@server/infrastructure/audit/index.js'

const router = Router()

router.use(requireSession, requireSuperadmin)

const AGENT_KINDS = ['generator', 'healer'] as const
type AgentKind = (typeof AGENT_KINDS)[number]

const K_DEFAULT = 10
const K_MAX = 50
const SAMPLE_LIMIT_DEFAULT = 20
const SAMPLE_LIMIT_MAX = 100

function isAgentKind(v: unknown): v is AgentKind {
  return typeof v === 'string' && (AGENT_KINDS as readonly string[]).includes(v)
}

// ── Inspector self-config ─────────────────────────────────────────

/** GET /config — resolves what this install's hint retrieval is doing
 * right now: which `HINT_RETRIEVAL_MODE` and which `HINT_RETRIEVER`.
 *
 * Powers the live status chip on the inspector page so the page never
 * has to hardcode claims like "this install serves top-K" —
 * that kind of copy rots silently the moment env values rotate.
 * Both resolvers read env at call time (not cached at module load),
 * so the chip reflects fresh state on every page load.
 *
 * Read-only diagnostic about the inspector's own context — no audit
 * row needed. The inspector's `POST /query` already audits per-variant
 * usage; this endpoint reveals process configuration, not tenant data.
 */
router.get('/config', (_req, res) => {
  try {
    // Disable HTTP caching unconditionally — this endpoint exists
    // specifically to defeat staleness; a browser/intermediary cache
    // would undermine the fresh-on-load contract the status chip
    // depends on. `no-store` is the
    // strongest signal: don't store at any layer, always re-validate
    // against the origin.
    res.set('Cache-Control', 'no-store')
    const mode: HintRetrievalMode = resolveRetrievalMode()
    const retriever: HintRetrieverKind = resolveRetrieverKind()
    res.json({ mode, retriever })
  } catch (err) {
    console.error('[admin/rag GET /config] failed:', err)
    res.status(500).json({ error: 'failed to resolve retrieval config' })
  }
})

// ── Sample-query picker ───────────────────────────────────────────

/** GET /sample-queries — recent retrieval samples for the inspector's
 * "Recent agent searches" list. All filters optional. Sorted by
 * createdAt desc (newest first) so the operator sees recent activity
 * by default. Returns the compact shape the picker needs, not the
 * full IHintRetrieval row. */
router.get('/sample-queries', async (req, res) => {
  try {
    const variantId = typeof req.query.variantId === 'string' ? req.query.variantId : undefined
    const agentPhaseRaw = typeof req.query.agentPhase === 'string' ? req.query.agentPhase : undefined
    if (agentPhaseRaw !== undefined && !isAgentKind(agentPhaseRaw)) {
      return res.status(400).json({ error: `agentPhase must be one of: ${AGENT_KINDS.join(', ')}` })
    }
    const limitRaw = req.query.limit
    let limit = SAMPLE_LIMIT_DEFAULT
    if (typeof limitRaw === 'string') {
      const n = Number(limitRaw)
      if (!Number.isInteger(n) || n < 1 || n > SAMPLE_LIMIT_MAX) {
        return res.status(400).json({ error: `limit must be an integer in [1, ${SAMPLE_LIMIT_MAX}]` })
      }
      limit = n
    }

    const rows = await getHintRetrievalRepository().findForFilter({
      ...(variantId ? { variantId } : {}),
      ...(agentPhaseRaw ? { agentPhase: agentPhaseRaw } : {}),
      limit,
    })

    res.json({
      samples: rows.map((r) => ({
        id: r._id,
        variantId: r.variantId,
        agentPhase: r.agentPhase,
        queryText: r.queryText,
        runId: r.runId,
        createdAt: r.createdAt,
        // Hint-count signal: 0 means RAG was skipped (mode=topk)
        // OR RAG failed. UI can disambiguate via `ragSkipped` if we
        // surface it later; for v1 we leave it implicit.
        ragHitCount: r.ragIds.length,
        topkHitCount: r.topkIds.length,
      })),
    })
  } catch (err) {
    console.error('[admin/rag GET /sample-queries] failed:', err)
    res.status(500).json({ error: 'failed to load sample queries' })
  }
})

// ── Inspector query ───────────────────────────────────────────────

/** Per-hit display shape. Normalized across all four columns so the
 * frontend renders them uniformly — the only column-specific bit is
 * the score label + the optional hybrid contribution chips. */
interface HitDisplay {
  hintId: string
  rank: number
  /** Which retriever produced the score and what scale it's on.
   * Drives the label the UI shows ("confirms: 42" vs "cosine: 0.87"
   * vs "textScore: 12.4" vs "rrf: 0.031"). */
  scoreLabel: 'confirms' | 'cosine' | 'textScore' | 'rrf'
  scoreValue: number
  category?: string
  pattern?: string
  antipattern?: string
  element?: string
  selector?: string
  sourceRunId?: string
  /** Hybrid-only — what the dense retriever contributed (score + rank)
   * to this hit's fused score. Absent on non-hybrid columns; present
   * with `score: undefined` when the dense retriever didn't surface
   * this hit at all. */
  denseContribution?: { score?: number; rank?: number }
  /** Hybrid-only — what the lexical retriever contributed. */
  lexicalContribution?: { score?: number; rank?: number }
}

/** Map a top-K hint row (no scores from the retriever — sort key was
 * confirmationCount) to a HitDisplay. */
function mapTopkHit(hint: { _id: string; category?: string; pattern?: string; antipattern?: string; element?: string; selector?: string; sourceRunId?: string; confirmationCount: number }, rank: number): HitDisplay {
  return {
    hintId: hint._id,
    rank,
    scoreLabel: 'confirms',
    scoreValue: hint.confirmationCount,
    category: hint.category,
    pattern: hint.pattern,
    antipattern: hint.antipattern,
    element: hint.element,
    selector: hint.selector,
    sourceRunId: hint.sourceRunId,
  }
}

/** Map a ScoredHint from dense/lexical/hybrid to a HitDisplay. */
function mapScoredHit(sh: ScoredHint, scoreLabel: 'cosine' | 'textScore' | 'rrf', scoreValue: number, extras?: Pick<HitDisplay, 'denseContribution' | 'lexicalContribution'>): HitDisplay {
  const h = sh.hint as unknown as { _id: string; category?: string; pattern?: string; antipattern?: string; element?: string; selector?: string; sourceRunId?: string }
  return {
    hintId: h._id,
    rank: sh.rank,
    scoreLabel,
    scoreValue,
    category: h.category,
    pattern: h.pattern,
    antipattern: h.antipattern,
    element: h.element,
    selector: h.selector,
    sourceRunId: h.sourceRunId,
    ...extras,
  }
}

/** POST /query — the inspector's core. Runs all four retrievers in
 * parallel against today's hint index and returns normalized results
 * for the four-column UI.
 *
 * Body: { variantId, agentKind, queryText, k? }. `k` defaults to 10
 * and is capped at 50. Hybrid internally over-fetches lexical by 4×;
 * the response surfaces top-k from each column. */
router.post('/query', async (req, res) => {
  try {
    const body = req.body as { variantId?: unknown; agentKind?: unknown; queryText?: unknown; k?: unknown }

    if (typeof body.variantId !== 'string' || !body.variantId.trim()) {
      return res.status(400).json({ error: 'variantId is required' })
    }
    if (!isAgentKind(body.agentKind)) {
      return res.status(400).json({ error: `agentKind must be one of: ${AGENT_KINDS.join(', ')}` })
    }
    if (typeof body.queryText !== 'string' || !body.queryText.trim()) {
      return res.status(400).json({ error: 'queryText is required' })
    }
    let k = K_DEFAULT
    if (body.k !== undefined) {
      if (typeof body.k !== 'number' || !Number.isInteger(body.k) || body.k < 1 || body.k > K_MAX) {
        return res.status(400).json({ error: `k must be an integer in [1, ${K_MAX}]` })
      }
      k = body.k
    }

    const variantId = body.variantId
    const agentKind = body.agentKind
    const queryText = body.queryText.trim()

    // Resolve variant + app + workspace names for the response header.
    // Variant lookup is required for both validation (404 on bad id)
    // and naming; app + workspace are best-effort (missing names just
    // surface as undefined in the response — operator still sees the
    // results columns).
    const variant = await variantRepo.findById(variantId)
    if (!variant) {
      return res.status(404).json({ error: `variant '${variantId}' not found` })
    }
    const [application, workspace] = await Promise.all([
      applicationRepo.findById(variant.applicationId),
      variant.workspaceId ? workspaceRepo.getWorkspaceByIdIncludingDeleted(variant.workspaceId) : Promise.resolve(null),
    ])

    // Build the expanded query via the same helper the agents use.
    // The `stage` field on `BuildHintQueryTextOpts` is currently
    // documentation-only (the function body doesn't branch on it) but
    // we pass the operator-selected agent kind anyway so future
    // stage-aware logic plugs in without a route change.
    const expandedQuery = buildHintQueryText({
      stage: agentKind,
      lines: [{ value: queryText }],
    })

    // Three parallel retrieval calls (NOT four — we compute the
    // hybrid column locally via `rrfFuse` to avoid running the dense
    // retriever twice). Deliberately bypasses `HINT_RETRIEVAL_MODE`
    // (which would short-circuit to topk-only) by going
    // through the factory directly. The inspector's purpose is
    // "what WOULD each retriever return?" not "what does the active
    // mode return."
    //
    // Lexical is over-fetched by 4× (matching what `HybridHintRetriever`
    // applies internally) so the hybrid fusion sees the same candidate
    // pool size and the contribution-chip lookup map covers every
    // hit hybrid might surface. The lexical *display* column is sliced
    // to k below; the over-fetched pool is for fusion + lookup only.
    const [topkRaw, denseResults, lexicalResultsOverfetched] = await Promise.all([
      hintRepo.findActiveForVariant(variantId, k),
      getHintRetriever({ kind: 'dense' }).query({ variantId, queryText: expandedQuery, k }),
      getHintRetriever({ kind: 'lexical' }).query({
        variantId,
        queryText: expandedQuery,
        k: k * LEXICAL_OVERFETCH,
      }),
    ])
    const hybridResults = rrfFuse(denseResults, lexicalResultsOverfetched, k)

    // Build per-retriever lookup indexes from dense + lexical so the
    // hybrid column can stamp each hit's contribution (which rank +
    // what score did the underlying retriever assign?). The lexical
    // index uses the FULL over-fetched pool so a hybrid hit that came
    // from lexical rank > k still gets its real lexical contribution
    // surfaced (the bug the chips would otherwise show as "LX —").
    // Missing entries get `{score: undefined, rank: undefined}` — the
    // UI renders that as "—" only when the retriever genuinely didn't
    // see the hit.
    const denseByHint = new Map(denseResults.map((sh) => [sh.hint._id, sh]))
    const lexicalByHint = new Map(lexicalResultsOverfetched.map((sh) => [sh.hint._id, sh]))

    // The lexical display column is the top-k slice of the over-fetched
    // pool — operators only want to see the top results, not the
    // 30-deep candidate pool fusion considers.
    const lexicalResults = lexicalResultsOverfetched.slice(0, k)

    const results = {
      topk: topkRaw.map((h, i) => mapTopkHit(h as unknown as Parameters<typeof mapTopkHit>[0], i + 1)),
      dense: denseResults.map((sh) =>
        mapScoredHit(sh, 'cosine', sh.denseScore ?? 0),
      ),
      lexical: lexicalResults.map((sh) =>
        mapScoredHit(sh, 'textScore', sh.lexicalScore ?? 0),
      ),
      hybrid: hybridResults.map((sh) => {
        const denseEntry = denseByHint.get(sh.hint._id)
        const lexicalEntry = lexicalByHint.get(sh.hint._id)
        return mapScoredHit(sh, 'rrf', sh.finalScore, {
          denseContribution: {
            score: denseEntry?.denseScore,
            rank: denseEntry?.rank,
          },
          lexicalContribution: {
            score: lexicalEntry?.lexicalScore ?? undefined,
            rank: lexicalEntry?.rank,
          },
        })
      }),
    }

    const response = {
      variant: {
        id: variant._id,
        name: variant.name,
        applicationId: variant.applicationId,
        applicationName: application?.name,
        workspaceId: variant.workspaceId,
        workspaceName: workspace?.name,
      },
      expandedQuery,
      results,
    }

    // Audit the inspector query so an operator who consults the audit
    // log can answer "who looked at what variant when". Best-effort —
    // the actual response is already computed.
    await auditedAction(
      {
        action: AUDIT_ACTIONS.rag.inspector_query,
        actorUserId: req.user!.id,
        targetType: AUDIT_TARGET_TYPES.variant,
        targetId: variantId,
        meta: {
          agentKind,
          queryText,
          kRequested: k,
          variantName: variant.name,
          applicationName: application?.name,
          via: req.originalUrl,
        },
      },
      async () => response,
      () => ({
        topkCount: results.topk.length,
        denseCount: results.dense.length,
        lexicalCount: results.lexical.length,
        hybridCount: results.hybrid.length,
      }),
    )

    res.json(response)
  } catch (err) {
    console.error('[admin/rag POST /query] failed:', err)
    res.status(500).json({ error: 'failed to run inspector query' })
  }
})

export default router
