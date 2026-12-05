/**
 * Strip page selectors that a proposed test's wording carries as an aside.
 *
 * The proposer prompt forbids CSS selectors and DOM details in a proposed
 * test, but a rule that lives only in a prompt doesn't hold, and the
 * refiner can't help: it only removes whole tests, steps and checks, and a
 * real action whose wording carries a selector has no valid removal. This
 * pass is the deterministic seam after both. It makes no AI call and never
 * adds a word.
 *
 * It removes a selector only where it is an ASIDE, meaning the words right
 * before it end by naming the element, with an element noun ("the Login
 * button") or a quoted name ("'Save'"): in parentheses after them ("the
 * Login button (`#login`)"), or after "using", "with", "via", "selector"
 * or "locator" at the end of the text. Anything else counts as the target
 * ("Click `.btn-primary`", "Click (#login)"): deleting it would leave
 * "Click" with nothing to click, and only a model could put the element's
 * name back, so the text stays as it was. Likewise when stripping would
 * leave no letters. Only the cut span changes; the rest of the text,
 * spacing included, stays exactly as written.
 * So it never removes a check, a step or a test: the refiner's removal
 * list stays the model's alone.
 *
 * Matching errs toward leaving text alone. Prose that looks like a
 * selector must survive: "#1 priority", "C# code", the hex color "#fff",
 * "v2.5", a sentence's final period. A bare class must look like one
 * (lowercase, with a hyphen or underscore); inside backticks any class
 * shape counts, since backticks already mark it as code.
 *
 * Lives beside the refiner rather than inside `refineCandidates.ts`, whose
 * job is applying the model's removal list; a text pass there would blur
 * what "the refiner removed" means.
 */
import type { ProposedCandidateRaw } from './proposeCandidates.js'

export type SelectorKind = 'class' | 'id' | 'attribute' | 'xpath'

/** One selector the pass found: which test, what kind, and whether it was
 * removed or left as it was. Carries no selector text: an attribute value
 * can hold an email or a secret from the customer's document. */
export interface SelectorFinding {
  candidateIndex: number
  kind: SelectorKind
  outcome: 'removed' | 'kept'
}

export interface SanitizeSelectorsResult {
  candidates: ProposedCandidateRaw[]
  findings: SelectorFinding[]
}

const TAG = '[a-z][a-z0-9]*'
const ATTR = String.raw`\[[A-Za-z_][\w:.-]*(?:[~|^$*]?=(?:"[^"]*"|'[^']*'|[^\]\s]*))?\]`
const ID = String.raw`#[A-Za-z][\w-]*`
/** Any class shape: used only inside backticks. */
const CLASS_ANY = String.raw`\.[A-Za-z_][\w-]*`
/** A bare class must look like one: lowercase, with a hyphen or underscore. */
const CLASS_STRICT = String.raw`\.[a-z][a-z0-9]*[-_][a-z0-9_-]*`
/** An XPath: its steps, where a `[...]` predicate may hold spaces
 * (`[@aria-label = 'Save']`). A final period or comma belongs to the
 * sentence, and `findSelectors` gives it back. */
const XPATH = String.raw`(?:xpath=)?\/\/(?:[^\s\`()\[\]]|\[[^\]]*\])+`

/** A whole backticked span that is one selector. */
const CODE_SELECTOR = new RegExp(`^(?:(?:${TAG})?(?:${CLASS_ANY}|${ID}|${ATTR})+|${XPATH})$`)
/** A bare selector token, not touching a word character before it. */
const BARE_SELECTOR = new RegExp(
  String.raw`(?<![\w#.\]\/])(?:(?:${TAG})?(?:${CLASS_STRICT}|${ID}|${ATTR})+|${XPATH})(?![\w\[#])`,
  'g',
)
/** A backticked span. */
const CODE_SPAN = /`([^`]+)`/g
/** A color, not an id: "#fff", "#cafe", "#1a2b3c". Left alone. */
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
/** What may come before an aside at the end of the text. */
const LEAD = /\s+(?:(?:using|with|via)\s+(?:the\s+)?(?:(?:css\s+)?(?:selector|locator)\s+)?|(?:selector|locator)\s+)$/i

function kindOf(selector: string): SelectorKind {
  if (selector.startsWith('//') || selector.startsWith('xpath=')) return 'xpath'
  if (selector.includes('[')) return 'attribute'
  if (selector.includes('#')) return 'id'
  return 'class'
}

interface Found {
  start: number
  end: number
  kind: SelectorKind
}

/** Every selector in a text, backticked or bare, left to right. */
function findSelectors(text: string): Found[] {
  const found: Found[] = []
  const taken: Array<[number, number]> = []
  for (const m of text.matchAll(CODE_SPAN)) {
    const inner = m[1].trim()
    const start = m.index ?? 0
    const end = start + m[0].length
    taken.push([start, end])
    if (HEX_COLOR.test(inner) || !CODE_SELECTOR.test(inner)) continue
    found.push({ start, end, kind: kindOf(inner) })
  }
  for (const m of text.matchAll(BARE_SELECTOR)) {
    const start = m.index ?? 0
    // Sentence punctuation at the end of a bare token is the sentence's,
    // not the selector's, so cutting the selector keeps it.
    const token = m[0].replace(/[.,;:!?]+$/, '')
    const end = start + token.length
    if (taken.some(([s, e]) => start < e && end > s)) continue
    if (HEX_COLOR.test(token)) continue
    found.push({ start, end, kind: kindOf(token) })
  }
  return found.sort((a, b) => a.start - b.start)
}

/** The span to cut when the selector at `f` is an aside, or undefined
 * when it is the target and must stay. */
function asideSpan(text: string, f: Found): [number, number] | undefined {
  const before = text.slice(0, f.start)
  const after = text.slice(f.end)
  // In parentheses, alone, right after words that name the element.
  const open = before.match(/\s*\(\s*$/)
  const close = after.match(/^\s*\)/)
  if (open && close && namesAnElement(before.slice(0, before.length - open[0].length))) {
    return [f.start - open[0].length, f.end + close[0].length]
  }
  // At the end, after a lead word, right after words that name the element.
  const lead = before.match(LEAD)
  if (lead && /^\s*\.?\s*$/.test(after) && namesAnElement(before.slice(0, before.length - lead[0].length))) {
    return [f.start - lead[0].length, f.end]
  }
  return undefined
}

/** Kinds of page element a step names. Ending in one of these, with or
 * without a plural "s", is the evidence that the words before a selector
 * already name its element. */
const ELEMENT_NOUNS = new Set([
  'alert', 'area', 'badge', 'banner', 'bar', 'box', 'button', 'card', 'cell', 'checkbox', 'chip', 'column',
  'dialog', 'dropdown', 'field', 'footer', 'form', 'header', 'heading', 'icon', 'image', 'input', 'item',
  'label', 'link', 'list', 'menu', 'message', 'modal', 'option', 'page', 'panel', 'picker', 'popup', 'radio',
  'row', 'section', 'select', 'sidebar', 'slider', 'switch', 'tab', 'table', 'tag', 'text', 'title', 'toast',
  'toggle', 'tooltip', 'total',
])

/**
 * Whether these words end by naming a page element: an element noun
 * ("the Login button"), or a quoted name ("'Save'"). Only that counts as
 * proof the selector after them is an aside. "Click" alone, or a sentence
 * ending in a verb, doesn't, so the selector stays: without it the step
 * would lose what it acts on.
 */
function namesAnElement(words: string): boolean {
  const trimmed = words.trimEnd()
  if (/["'”’]$/.test(trimmed) && /["'“‘][^"'“”‘’]+["'”’]$/.test(trimmed)) return true
  const last = trimmed.match(/([A-Za-z]+)$/)?.[1]?.toLowerCase()
  if (!last) return false
  return ELEMENT_NOUNS.has(last) || (last.endsWith('s') && ELEMENT_NOUNS.has(last.slice(0, -1)))
}

/** Every quoted span in a text, quotes included: straight or curly,
 * double or single. An apostrophe with no partner starts nothing; one
 * that does pair up only makes the pass leave more text alone. */
function quotedSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const m of text.matchAll(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’/g)) {
    const start = m.index ?? 0
    spans.push([start, start + m[0].length])
  }
  return spans
}

/**
 * Clean one text: cut every selector that is an aside, and report each
 * selector found. When cutting would leave no letters, the text stays as
 * it was and every selector in it counts as kept. Exported for its test.
 */
export function stripSelectorAsides(text: string): { text: string; found: Array<{ kind: SelectorKind; outcome: 'removed' | 'kept' }> } {
  const selectors = findSelectors(text)
  if (selectors.length === 0) return { text, found: [] }
  // A selector inside quotes is part of a value the test types or expects,
  // which must be copied exactly, so it is never cut. One after a closed
  // quoted name ("'Save' (#save)") still can be.
  // Quotes wholly inside a selector (`[name="email"]`) are the selector's
  // own, not a value around it.
  const quoted = quotedSpans(text).filter(([s, e]) => !selectors.some(f => s >= f.start && e <= f.end))
  const cuts = selectors.map(f => {
    const cut = asideSpan(text, f)
    if (!cut) return undefined
    return quoted.some(([s, e]) => cut[0] < e && cut[1] > s) ? undefined : cut
  })
  let out = text
  // Right to left, so earlier offsets stay valid.
  for (let i = selectors.length - 1; i >= 0; i--) {
    const cut = cuts[i]
    if (cut) out = out.slice(0, cut[0]) + out.slice(cut[1])
  }
  // No other tidying: each cut takes the space before it, so the words on
  // both sides already join. Text outside a cut, a quoted value with two
  // spaces in it included, stays exactly as written.
  if (!/[A-Za-z]/.test(out)) {
    return { text, found: selectors.map(f => ({ kind: f.kind, outcome: 'kept' as const })) }
  }
  return {
    text: out,
    found: selectors.map((f, i) => ({ kind: f.kind, outcome: cuts[i] ? 'removed' as const : 'kept' as const })),
  }
}

/**
 * Clean each proposed test's step actions and checks. Returns new tests
 * (the input is not changed) and one finding per selector found. Never
 * removes a check, a step or a test.
 */
export function sanitizeSelectors(candidates: readonly ProposedCandidateRaw[]): SanitizeSelectorsResult {
  const findings: SelectorFinding[] = []
  const cleaned = candidates.map((candidate, candidateIndex) => {
    if (!candidate.steps) return candidate
    const note = (found: Array<{ kind: SelectorKind; outcome: 'removed' | 'kept' }>) => {
      for (const f of found) findings.push({ candidateIndex, ...f })
    }
    const steps = candidate.steps.map(step => {
      const perform = step.perform === undefined ? undefined : stripSelectorAsides(step.perform)
      if (perform) note(perform.found)
      const expect = step.expect.map(e => {
        const r = stripSelectorAsides(e.description)
        note(r.found)
        return { ...e, description: r.text }
      })
      return { ...step, ...(perform ? { perform: perform.text } : {}), expect }
    })
    return { ...candidate, steps }
  })
  return { candidates: cleaned, findings }
}

/** One log line for a proposal's findings: each selector's test position,
 * kind and outcome. No selector text and no test name, which can carry the
 * customer's document text. Undefined when nothing was found. */
export function selectorFindingsLog(findings: readonly SelectorFinding[]): string | undefined {
  if (findings.length === 0) return undefined
  const removed = findings.filter(f => f.outcome === 'removed').length
  const each = findings.map(f => `#${f.candidateIndex} ${f.kind} ${f.outcome === 'removed' ? 'removed' : 'left as it was'}`)
  return `[candidate-selectors] found ${findings.length} selector(s), removed ${removed}: ${each.join('; ')}`
}
