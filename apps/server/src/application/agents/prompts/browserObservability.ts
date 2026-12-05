/**
 * `shared.browserObservability` — the single definition of what a
 * Playwright BROWSER test can and cannot verify.
 *
 * The candidate PROPOSER (deciding what to propose), the REFINER (deciding
 * what to strip), and the PLANNER (deciding what to plan) all need
 * this line, and until now each carried its own drifting copy — the
 * planner's was a weaker subset that named only the restricted APIs, so it
 * stripped an unzip/`git log` step only sometimes. This is one managed
 * chunk all three compose, exactly like `shared.playwrightCodeRules`:
 * the DEFINITION is shared; each agent keeps its own action verb
 * (propose / remove / plan).
 *
 * Body reconciled from the three copies: the proposer's list is the most
 * complete and moves largely unreworded, but the DOWNLOAD boundary follows
 * the refiner's (correct) line — verifying a download OCCURRED is
 * browser-drivable; only reading the file's bytes or unzipping its contents
 * is out. `download initiation` is therefore NOT listed as restricted (it
 * was the stale proposer/planner wording — Playwright drives downloads).
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import type { PromptSource } from './promptComposer.js'

/** Registered name of the shared chunk. Exported so the parity test and
 * all three builders reference one constant rather than re-typing the
 * string (a typo silently falls back to the default and an operator's
 * edits never take effect). */
export const BROWSER_OBSERVABILITY_PROMPT = 'shared.browserObservability'

const DEFAULT_BROWSER_OBSERVABILITY = `## What a browser test can and cannot verify

A browser test confirms things from BROWSER-OBSERVABLE state: the rendered page, visible text, the URL, on-screen feedback, enabled/disabled state, and the network requests the UI makes — including a response's status and headers.

It CANNOT reach anything OUTSIDE the browser:
- Opening or inspecting a downloaded file or archive — unzipping it, or reading its bytes, entries, or directory tree.
- Filesystem state, database rows, email or SMS inboxes, server logs, CLI or git command output (\`git log\`, \`git status\`, \`git checkout\`), background jobs with no on-screen signal, and native OS or desktop behavior.
- Browser-restricted APIs the runner isn't set up for: clipboard contents, native dialogs, geolocation, camera/mic.

Downloads are the one boundary worth stating precisely: verifying a download OCCURRED — that it fired, its filename, its response headers — IS browser-drivable and in scope. Only reading the downloaded file's bytes, or unzipping it to inspect the contents, is out of reach.`

registerPromptDefault(
  BROWSER_OBSERVABILITY_PROMPT,
  'shared',
  DEFAULT_BROWSER_OBSERVABILITY,
  {
    description:
      'The single definition of what a browser (Playwright) test can and cannot verify — composed by the candidate proposer, the refiner, AND the planner. Editing this changes what all three agents treat as out-of-browser.',
  },
)

/** One composed shared block plus the metadata identifying which version
 * produced it — both halves the callers need (text to concatenate + the
 * `PromptSource` for `composedFrom(..., additionalSources)` so a trace
 * records which version of the definition was in force). Mirrors
 * `CodeRulesBlock` in `playwrightCodeRules.ts`. */
export interface BrowserObservabilityBlock {
  block: string
  source: PromptSource
}

/** Fetch the shared definition and return it ready to compose. Callers
 * append `block` after the runtime-managed body and pass `source` through
 * to `composedFrom`. */
export async function buildBrowserObservabilityBlock(): Promise<BrowserObservabilityBlock> {
  const active = await getActive(BROWSER_OBSERVABILITY_PROMPT)
  return {
    block: '\n\n' + active.body,
    source: { name: active.name, version: active.version, versionId: active.versionId },
  }
}
