/**
 * Scanner agent prompts.
 *
 * Two prompts because the scan is two LLM calls now:
 *
 *   Call 1: structured page understanding → { applicationSummary, applicationDomain }
 *           Cheap, JSON-shaped, derived from the raw page text.
 *
 *   Call 2: focused usage-context inference → applicationUsageContext (string only)
 *           Stricter directive prompt — reads Call 1's output as context
 *           and produces a dense usage-context for downstream
 *           test-planning agents. Single-output-only keeps the
 *           directive tight.
 *
 * Why split: a single 3-field JSON output diluted the usage-context's
 * anti-UI / anti-mode-prescription guards because the model was
 * also juggling applicationSummary's "describe what the app does" intent.
 * Splitting lets each prompt do one thing well.
 *
 * Lazy backfill (inferUsageContextFromScan in scanner.ts) calls only
 * the usage-context prompt, supplying the cached scan as context —
 * Call 1 already ran when the variant was first created.
 *
 * The THREE one-liner system prompts (Call 1, Call 1 retry,
 * Call 2) that previously lived as inline string literals at each
 * `callLlm({ systemPrompt: ... })` site in `scanner.ts` are now fetched
 * from `promptRepo.getActive(name)` at runtime so operators can edit
 * them via /admin/prompts without a deploy. The three remain separate
 * Mongo rows because the scanner's three-call architecture is
 * deliberate (see module header above) — collapsing them would
 * re-introduce the attention-spread problem that motivated the split.
 *
 * All three system prompts are zero-token bodies — no `{{...}}`
 * interpolation, no applicationContext prefix.
 *
 * The three user prompts below
 * (`buildScanLlmPrompt`, `buildScanLlmRetryPrompt`,
 * `buildUsageContextLlmPrompt`) are ALSO runtime-managed now. Each
 * has its editorial prose lifted into a Mongo chunk
 * (`scanner.classify.user` / `scanner.classify_with_search.user` /
 * `scanner.usage_context.user`) with `{{token}}` markers for the
 * per-call data the agent code still formats inline (URL, page text,
 * search snippets, application-context lines). Operator edits the
 * editorial prose via /admin/prompts; runtime composes prose +
 * formatted data via `interpolate`. The retry chunk holds ONLY the
 * extra appended prose — `buildScanLlmRetryPrompt` fetches both the
 * classify chunk and the retry chunk in parallel and concatenates,
 * so an operator edit to `scanner.classify.user` flows into the
 * retry output without duplication.
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, interpolate, type ComposedPrompt } from './promptComposer.js'
import { buildUntrustedTextBlock, quoteOutsideText } from './untrustedText.js'

// Re-export ComposedPrompt for the scanner runner that imports the
// build functions from here. The canonical home is `promptComposer.ts`;
// this is a convenience re-export so the runner only needs one import
// path.
export type { ComposedPrompt }

// ── System prompts — runtime-managed via promptRepo ───────────────

/** Verbatim copy of the scanner Call 1 system prompt as it shipped
 * before it became editable in the admin UI. Registered as the
 * code-bundled fallback for
 * `scanner.classify.system` — if Mongo is unreachable or hasn't been
 * seeded yet, `promptRepo.getActive(...)` returns this body and the
 * agent runs unchanged. */
const DEFAULT_SCANNER_CLASSIFY_SYSTEM_PROMPT =
  'You are a web application classifier. Use the submitScan tool to return structured results.'

/** Verbatim copy of the scanner Call 1 retry system prompt as it
 * shipped before it became editable in the admin UI. Fired only when
 * the first Call 1 returned
 * empty fields AND a search provider returned snippets — the prompt
 * reframes the task as "grounded in the supplied search snippets" so
 * the model treats the snippets as authoritative grounding rather
 * than optional context. */
const DEFAULT_SCANNER_CLASSIFY_WITH_SEARCH_SYSTEM_PROMPT =
  'You are a web application classifier. Use the submitScan tool to return structured results, grounded in the supplied search snippets.'

/** Verbatim copy of the scanner Call 2 system prompt as it shipped
 * before it became editable in the admin UI. Drives the focused
 * usage-context generation —
 * separate from Call 1 because attention spread across three fields
 * degraded the usage-context quality (see scanner.ts module header
 * for the split rationale). */
const DEFAULT_SCANNER_USAGE_CONTEXT_SYSTEM_PROMPT =
  'You are an expert QA strategist and product analyst. Use the submitContext tool to return the usage-context prose.'

registerPromptDefault(
  'scanner.classify.system',
  'scanner',
  DEFAULT_SCANNER_CLASSIFY_SYSTEM_PROMPT,
  { description: "Scanner's Call 1 (no-search) system prompt — frames the model as a web-app classifier using the submitScan tool." },
)
registerPromptDefault(
  'scanner.classify_with_search.system',
  'scanner',
  DEFAULT_SCANNER_CLASSIFY_WITH_SEARCH_SYSTEM_PROMPT,
  { description: "Scanner's Call 1 retry system prompt — used when the first call returns empty fields and the scanner escalates with Tavily search snippets as additional grounding." },
)
registerPromptDefault(
  'scanner.usage_context.system',
  'scanner',
  DEFAULT_SCANNER_USAGE_CONTEXT_SYSTEM_PROMPT,
  { description: "Scanner's Call 2 system prompt — focused single-purpose prompt that generates the applicationUsageContext prose via the submitContext tool. Separate from Call 1 because attention spread across three fields degraded the usage-context quality (see scanner.ts module header)." },
)

/** Build the system prompt for scanner Call 1 (no-search variant).
 * Async because the body is fetched from
 * `promptRepo.getActive('scanner.classify.system')` —
 * operator edits in the admin UI propagate to the next call without a
 * deploy. If Mongo is unreachable or the prompt hasn't been seeded,
 * the repo returns the code-bundled fallback registered above.
 *
 * Zero-token body, no compose dance — fetch and return. */
export async function buildScannerClassifySystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('scanner.classify.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** Build the system prompt for scanner Call 1 retry (with-search
 * variant). See `buildScannerClassifySystemPrompt` for the runtime-fetch
 * rationale; this builder targets `scanner.classify_with_search.system`. */
export async function buildScannerClassifyWithSearchSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('scanner.classify_with_search.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

/** Build the system prompt for scanner Call 2 (usage-context). See
 * `buildScannerClassifySystemPrompt` for the runtime-fetch rationale;
 * this builder targets `scanner.usage_context.system`. */
export async function buildScannerUsageContextSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive('scanner.usage_context.system')
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}

// ── User prompts — runtime-managed via promptRepo ──────────────────
//
// The three scanner user prompts are mostly editorial prose (task
// definitions, JSON-shape directives, rule lists, tone directives)
// with a small data-block interpolation per call. Structurally
// identical to the system prompts above and to the planner/generator
// /healer/auditor user prompts — operator-editable is the right
// default. Migrated from compiled-in template literals to Mongo
// chunks.
//
// Three chunks total, mirroring the three LLM calls in `scanner.ts`:
//
//   scanner.classify.user             — Call 1 body (no-search).
//   scanner.classify_with_search.user — ONLY the extra appended prose
//                                       for Call 1 retry. The retry
//                                       composer concatenates
//                                       `classify.body + '\n\n' + extra`
//                                       at runtime so editing the
//                                       classify prompt automatically
//                                       flows into the retry too. DRY
//                                       on the editorial side without
//                                       duplicating the base prompt in
//                                       Mongo.
//   scanner.usage_context.user        — Call 2 body.
//
// Per-token formatting (interpolated by the builders below — code
// owns the formatting because operators shouldn't have to learn the
// snippet/url/fallback conventions):
//
//   {{url}}          — raw URL string.
//   {{visibleText}}  — page text OR the literal "(empty — page
//                      content not extractable from the initial HTML)"
//                      when empty.
//   {{snippets}}     — formatted snippet list (numbered, title/url/
//                      snippet per line) OR "(no results)" when none.
//   {{contextLines}} — code-built newline-joined block of
//                      `- URL: ...`, `- Application domain: ...`,
//                      `- Application summary: ...`, plus optional
//                      `Page content (truncated):` block.

/** Verbatim copy of the scanner Call 1 user prompt as it shipped
 * before it became editable in the admin UI. `${url}` / `${visibleText}` template-literal
 * interpolations are now `{{url}}` / `{{visibleText}}` tokens that
 * `interpolate` substitutes at build time.
 *
 * The empty-page fallback ("(empty — page content not extractable
 * from the initial HTML)") stays code-side — the builder substitutes
 * the literal fallback string when `visibleText` is empty, so the
 * prompt body sees a non-empty `{{visibleText}}` value either way.
 * Keeps the operator-visible body uniform across full/empty pages. */
const DEFAULT_SCANNER_CLASSIFY_USER_PROMPT = `You are analyzing a web application. Produce a JSON object with two string fields:

1. **applicationSummary** — 2-3 sentences, max 256 chars. What the app does, what data it manages, primary user workflows. No HTML/CSS implementation talk.

2. **applicationDomain** — a short label (2-6 words) for the application's category at the abstract level. Examples: "trademark clearance search", "patent application portal", "grant management system", "medical records EHR". Empty string if you genuinely cannot tell.

Inputs:
- URL: {{url}}
- Page content (may be sparse — many modern apps are JS-rendered single-page apps whose initial HTML is a near-empty shell):

{{visibleText}}

If the page content is sparse or empty, infer applicationSummary and applicationDomain from the URL and your knowledge of well-known public services and domains. If the URL is for an internal/unknown app and the page content gives no signal, return empty strings rather than guessing.

Return ONLY a JSON object with keys applicationSummary, applicationDomain. No markdown, no commentary.`

/** ONLY the EXTRA appended prose for the Call 1 retry — NOT a full
 * standalone body. Composed at runtime by `buildScanLlmRetryPrompt`
 * as `classify.body + '\n\n' + extra.body`, so editing
 * `scanner.classify.user` automatically flows into the retry's
 * output. Keeps editorial DRY on the operator side: an operator
 * tweaking the JSON-output directive in the classify prompt doesn't
 * have to remember to mirror it into the retry version.
 *
 * `{{snippets}}` is the only token — the builder formats the
 * Tavily-shaped search-result array into the numbered title/url/
 * snippet list code-side (or substitutes "(no results)" when the
 * array is empty) so the prompt body sees a non-empty
 * `{{snippets}}` value either way. Same formatting-stays-code-side
 * rationale as `{{visibleText}}` above. */
const DEFAULT_SCANNER_CLASSIFY_WITH_SEARCH_USER_PROMPT = `The first attempt to classify this app from page text alone was inconclusive (the page is likely a JS-rendered SPA with little extractable HTML). Below are web search results for the URL's hostname; use them to identify what the app does and produce a confident JSON output. If the search results are off-topic or thin, return empty strings rather than guessing.

Search results:
{{snippets}}`

/** Verbatim copy of the scanner Call 2 user prompt as it shipped
 * before it became editable in the admin UI.
 * `${contextLines.join('\n')}` is now the single
 * `{{contextLines}}` token; the builder constructs the
 * `- URL: ...` / `- Application domain: ...` / `- Application
 * summary: ...` / optional `Page content (truncated):` block
 * code-side and passes the joined string. Keeps per-input
 * formatting (unknown/none fallbacks, conditional page-content
 * line) out of the operator-editable body. */
const DEFAULT_SCANNER_USAGE_CONTEXT_USER_PROMPT = `You are an expert QA strategist and product analyst.

Given a website, analyze it from the perspective of real stakeholders whose actions carry consequences (financial, legal, operational, or decision-making impact). Your goal is NOT to describe the UI — infer how the system is actually used in the real world and what must be true for users to trust it.

Output (~80 words, ≤500 chars): Application Usage Context.

Produce a concise application/site usage-context that:

- Identifies key stakeholders (who uses this and why it matters)
- Describes real-world intent (what users are trying to accomplish beyond UI actions)
- Encodes risk/impact (what happens if the system is wrong or incomplete)
- Captures behavioral patterns (how experts actually interact: exploration, validation, edge probing)
- Hints at high-value test focus areas implicitly — do not list test cases

Rules:
- Do NOT summarize features or UI components
- Do NOT restate navigation or page structure
- Prioritize intent, risk, and decision-making workflows
- Favor how experts think, not how novices click
- If uncertain, infer from domain conventions rather than guessing UI specifics
- Hint via what users care about (e.g., "accuracy of owner attribution," "completeness of search results"). Do NOT name specific UI controls, fields, screens, search modes, or click paths. The reader is another agent that will plan tests from this context — keep it about WHO + WHY + RISK, not WHAT to click.

Tone: Dense, precise, no fluff. Written for downstream test-planning agents. Every sentence should imply what must be tested rigorously.

Application context:
{{contextLines}}

Return ONLY the usage-context text. No JSON, no markdown, no commentary, no labels — just the prose.`

registerPromptDefault(
  'scanner.classify.user',
  'scanner',
  DEFAULT_SCANNER_CLASSIFY_USER_PROMPT,
  { description: "Scanner's Call 1 user prompt — the JSON-output directive, applicationSummary/applicationDomain schema, and per-call URL + page-content inputs. {{url}} / {{visibleText}} interpolated by the builder; the (empty — page content not extractable...) fallback for empty pages is substituted code-side." },
)
registerPromptDefault(
  'scanner.classify_with_search.user',
  'scanner',
  DEFAULT_SCANNER_CLASSIFY_WITH_SEARCH_USER_PROMPT,
  { description: "Scanner's Call 1 retry user prompt — ONLY the extra appended prose (the 'first attempt was inconclusive…search results' block + snippets). The retry builder composes the full body at runtime as `scanner.classify.user` + '\\n\\n' + this chunk, so editing the classify prompt flows into the retry automatically. {{snippets}} is interpolated by the builder; (no results) fallback when the snippet array is empty is substituted code-side." },
)
registerPromptDefault(
  'scanner.usage_context.user',
  'scanner',
  DEFAULT_SCANNER_USAGE_CONTEXT_USER_PROMPT,
  { description: "Scanner's Call 2 user prompt — the QA-strategist directive, anti-UI / anti-mode rules, and per-call applicationDomain/Summary/page-content context block. {{contextLines}} is built code-side from the input dict (URL, domain, summary, optional page content) and joined with newlines; the body sees one substituted block." },
)

/** Call 1 prompt — applicationSummary + applicationDomain. Cheap structured output.
 * Usage-context generation is deliberately NOT here.
 *
 * URL is passed alongside the page text because many real targets are
 * JS-rendered SPAs whose initial HTML is a near-empty shell (e.g.
 * `<title>SAM.gov | Search</title>` and ~16 chars of body text). The
 * model knows public domains like sam.gov, uspto.gov, grants.gov from
 * training; the URL lets it anchor on that knowledge when the page
 * content alone is too thin to classify.
 *
 * Async because the body is fetched from
 * `promptRepo.getActive('scanner.classify.user')` —
 * operator edits via /admin/prompts propagate to the next call
 * without a deploy. */
export async function buildScanLlmPrompt(url: string, visibleText: string): Promise<ComposedPrompt> {
  const active = await getActive('scanner.classify.user')
  const body = interpolate(active.body, {
    url,
    // The page's own text is outside text, quoted in the format the shared
    // rule names.
    visibleText: visibleText ? quoteOutsideText('page text', visibleText) : '(empty — page content not extractable from the initial HTML)',
  })
  return composedFrom(active, body)
}

/** Call 1 retry prompt — fired only when the first
 * attempt returned empty applicationSummary AND empty applicationDomain.
 * Re-issues the same task with web-search snippets appended as
 * additional grounding. Snippets are the top-K Tavily results for
 * `<hostname> what is this site` — designed to be enough for the
 * model to anchor on training-data knowledge of public services that
 * the bare URL alone didn't trigger.
 *
 * If snippets are off-topic or thin, the model is still instructed to
 * return empty strings rather than fabricate — the search escalation
 * trades latency for grounding, not for hallucinated certainty.
 *
 * Composition: fetches BOTH `scanner.classify.user` AND
 * `scanner.classify_with_search.user` (in parallel), interpolates
 * each with its tokens, and concatenates the bodies as
 * `classify.body + '\n\n' + extra.body`. The retry chunk holds ONLY
 * the extra appended prose, so editing the classify prompt
 * automatically flows into the retry output.
 *
 * Returns the retry chunk as the primary `(name, version, versionId)`
 * — semantically the operator-tuned chunk for retry behavior — and
 * the classify chunk's metadata in `additionalSources`. The runner
 * stamps BOTH on the retry sub-span via append-only `prompt` events
 * (one `role: 'user'` event per source), so a Phoenix trace records
 * every chunk version that contributed to the composed body and an
 * operator can join back to either chunk's version history. (An
 * earlier single-metadata version lost the classify-chunk lineage.) */
export async function buildScanLlmRetryPrompt(
  url: string,
  visibleText: string,
  searchResults: { title: string; url: string; snippet: string }[],
): Promise<ComposedPrompt> {
  const [classify, extra] = await Promise.all([
    getActive('scanner.classify.user'),
    getActive('scanner.classify_with_search.user'),
  ])
  const classifyBody = interpolate(classify.body, {
    url,
    // The page's own text is outside text, quoted in the format the shared
    // rule names.
    visibleText: visibleText ? quoteOutsideText('page text', visibleText) : '(empty — page content not extractable from the initial HTML)',
  })
  // Search results are outside text, quoted in the format the shared
  // rule names.
  const snippets = searchResults.length > 0
    ? quoteOutsideText('search results', searchResults
        .map((r, i) => `${i + 1}. ${r.title} (${r.url})\n   ${r.snippet}`)
        .join('\n'))
    : '(no results)'
  const extraBody = interpolate(extra.body, { snippets })
  return composedFrom(
    extra,
    `${classifyBody}\n\n${extraBody}`,
    [{ name: classify.name, version: classify.version, versionId: classify.versionId }],
  )
}

/** Call 2 prompt — application usage context. Output is plain text
 * (not JSON) so the directive can stay focused. The usage context
 * feeds every downstream agent's system prompt at run time, so density
 * and anti-UI/anti-mode guards matter more than schema convenience.
 *
 * `cleanedText` is optional — present for fresh scans (Call 2 sees
 * Call 1's output AND the raw page text), absent for lazy backfill
 * (Call 2 sees only the prior scan's structured fields).
 *
 * `url` lets the model anchor on training-data knowledge of public
 * domains when applicationSummary/applicationDomain are empty (SPAs,
 * unknown apps).
 *
 * Async because the body is fetched from
 * `promptRepo.getActive('scanner.usage_context.user')` —
 * operator edits via /admin/prompts propagate to the next call
 * without a deploy. The `{{contextLines}}` block (URL / domain /
 * summary / optional page-content lines) is built code-side and
 * passed as the token value so operators don't have to know the
 * unknown/none fallbacks or the conditional page-content shape. */
export async function buildUsageContextLlmPrompt(input: {
  url: string
  applicationSummary: string
  applicationDomain: string
  cleanedText?: string
}): Promise<ComposedPrompt> {
  const contextLines: string[] = [
    `- URL: ${input.url}`,
    // What the first call wrote, from the page: outside text, one section.
    quoteOutsideText('previous scan result', `Application domain: ${input.applicationDomain || '(unknown)'}\nApplication summary: ${input.applicationSummary || '(none)'}`),
  ]
  if (input.cleanedText) {
    contextLines.push('', 'Page content (truncated):', quoteOutsideText('page text', input.cleanedText))
  }
  const active = await getActive('scanner.usage_context.user')
  const body = interpolate(active.body, { contextLines: contextLines.join('\n') })
  return composedFrom(active, body)
}
