/**
 * Application-context block — shared between the four agents (planner /
 * generator / healer / analyzer). Renders the variant's
 * applicationDomain + applicationUsageContext (and, for the planner
 * only, applicationSummary) at the top of each system prompt.
 *
 * Why one helper: the four agents have different generic openers, but
 * the application-context shape they consume is identical apart from
 * which fields participate. Keeping the rendering here means a single
 * place to evolve the wording when the format changes; the per-agent
 * branching below selects the right subset of fields.
 *
 * Why "context-aware opener replaces generic opener" rather than
 * "appended block": placing the context at the top of the prompt puts
 * it in scope for every later rule (the planner's existing
 * "User-supplied scope overrides this rubric" naturally extends to
 * application context too).
 *
 * Field roles per the design conversation:
 *   - applicationSummary  — WHAT features exist. Planner only; the
 *     other agents would be tempted to "test every feature listed".
 *   - applicationDomain   — short label (e.g. "trademark clearance
 *     search"). All four agents.
 *   - applicationUsageContext — 200-500 char prose: who uses it, what
 *     they value, what risks the system carries, default test posture.
 *     All four agents.
 *
 * Fallback contract: when none of the three fields has non-empty
 * content, callers render the existing generic opener verbatim — no
 * behavior change for variants that pre-date the application-context
 * feature.
 */
import { quoteOutsideText } from './untrustedText.js'

export interface ApplicationContextInputs {
  /** WHAT features the app exposes. Planner-only; describes feature
   * surface so the planner can ground its plan against real
   * capabilities. NOT included in the generator/healer/analyzer
   * blocks — those would over-anchor on "test everything listed". */
  applicationSummary?: string
  /** Short domain/category label (e.g. "trademark clearance search"). */
  applicationDomain?: string
  /** 200-500 char usage-context prose: stakeholders, real-world intent,
   * risk/impact, behavioral patterns. */
  applicationUsageContext?: string
}

/** True when at least one of the three fields has non-empty content
 * worth rendering. Empty strings count as absent. */
export function hasApplicationContext(p: ApplicationContextInputs): boolean {
  return Boolean(
    (p.applicationSummary && p.applicationSummary.trim()) ||
    (p.applicationDomain && p.applicationDomain.trim()) ||
    (p.applicationUsageContext && p.applicationUsageContext.trim())
  )
}

/** Render the application-context block with a leading framing
 * sentence keyed to the agent's role. Returns empty string when no
 * content is present — callers should branch on
 * `hasApplicationContext` and emit the generic opener instead.
 *
 * Per-agent field selection:
 *   - planner:                summary + domain + usage context
 *   - generator/healer/analyzer:        domain + usage context
 *
 * The planner gets summary because feature-grounding helps it pick
 * which areas to plan against; the other agents work at narrower
 * scopes (one test, one fix, one failure analysis) where summary
 * adds noise without informing the decision.
 */
export function renderApplicationContextBlock(
  inputs: ApplicationContextInputs,
  agentRole: 'planner' | 'generator' | 'healer' | 'analyzer',
): string {
  if (!hasApplicationContext(inputs)) return ''

  const summary = inputs.applicationSummary?.trim()
  const domain = inputs.applicationDomain?.trim()
  const usageContext = inputs.applicationUsageContext?.trim()

  // The saved fields are outside text: the scanner wrote them from the
  // app's own pages, and a person can edit them. They go in the quoting
  // format the shared rule names (`shared.untrustedText`), each in its own
  // section, and the framing below stays outside the sections.
  const lines: string[] = []
  lines.push('# Application Context')
  // Planner only: feature-surface summary. Other agents skip this
  // even when the field is populated on the variant.
  if (agentRole === 'planner' && summary) {
    lines.push('')
    lines.push(quoteOutsideText('Application Summary', summary))
  }
  if (domain) {
    lines.push('')
    lines.push(quoteOutsideText('Domain', domain))
  }
  if (usageContext) {
    lines.push('')
    lines.push(quoteOutsideText('How the app is used', usageContext))
  }
  lines.push('')
  // Per-agent framing: ties the context to the agent's job, with TWO
  // anti-overfit guards on every variant — (1) the agent-specific
  // scoping guard (don't expand cases / don't broaden heals / don't
  // make over-specific hints), and (2) the universal "do NOT
  // prescribe specific test modes" guard. The planner gets a THIRD
  // guard because it's the only agent that sees the application
  // summary, and "test every feature listed" is the load-bearing
  // failure mode for that field — the summary is grounding, not a
  // test backlog.
  switch (agentRole) {
    case 'planner':
      lines.push('Use the context above to weight which user journeys matter most when planning. App summary describes what features exist; it does NOT prescribe which areas to test — those come from per-run instructions, not from the summary. Do NOT let the context prescribe specific test modes — those come from per-run instructions, not from this context.')
      break
    case 'generator':
      lines.push('Use the context above to weight which assertions and locator choices matter most when generating. Do NOT let it expand a single test case into multiple — generate exactly the test case you were given. Do NOT let it prescribe specific test modes — those come from per-run instructions, not from this context.')
      break
    case 'healer':
      lines.push('Use the context above to weight which fix is most important when more than one is plausible. Do NOT let it broaden the heal beyond the failing assertion. Do NOT let it prescribe specific test modes — those come from per-run instructions, not from this context.')
      break
    case 'analyzer':
      lines.push('Use the context above to weight which hints matter most for this domain. Do NOT extract a hint that prescribes specific test modes — hints must remain general patterns the generator can apply.')
      break
  }

  return lines.join('\n')
}
