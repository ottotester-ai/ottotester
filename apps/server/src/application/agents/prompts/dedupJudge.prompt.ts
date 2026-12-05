/**
 * Dedup judge system prompt.
 *
 * The judge adjudicates a single borderline pair: a NEW planned test whose
 * nearest existing test scored at/above the duplicate threshold. It decides
 * whether they exercise the SAME behavior (suppress the new one) or a
 * DIFFERENT one (keep it). The measured finding behind the judge is that a
 * cosine score alone cannot separate these — a true duplicate scored 0.883
 * while a must-keep variant scored 0.886 — so the decision has to be
 * behavioural, not textual.
 *
 * Registered under its own `PromptType` `'dedupJudge'` so the prompt
 * groups under "Deduper" in the admin Prompts UI, not under Planner. This
 * module MUST be imported at boot (see `seedDefaults`'s import graph) — a
 * lazily-imported prompt never seeds and never appears in the admin UI.
 * Existing installs are moved off the old `planner` type by the
 * `retypeDedupJudgePrompt` boot migration.
 *
 * ⚠️ This prompt is a coverage-destroying lever: an edit that makes the
 * judge say `same` too readily recreates the exact silent loss the judge
 * exists to stop.
 * Bias the rubric toward KEEP — `same` requires a strong positive.
 */
import { getActive, registerPromptDefault } from '@server/domain/prompts/promptRepository.js'
import { composedFrom, type ComposedPrompt } from './promptComposer.js'
import { buildUntrustedTextBlock } from './untrustedText.js'

export const DEDUP_JUDGE_PROMPT_NAME = 'dedup.judge'

const DEFAULT_DEDUP_JUDGE_SYSTEM_PROMPT = `You are a test-deduplication judge. You decide whether two automated UI tests cover the SAME behaviour or DIFFERENT behaviours.

You are given a NEW proposed test and an EXISTING test that a similarity score flagged as a possible duplicate. Your job is to protect test coverage: only merge them when they genuinely verify the same thing, and keep both when they don't.

# What "same" means

Two tests are the SAME only when a passing result of one would tell you essentially everything a passing result of the other would — same feature, same scenario, same thing being checked. Wording, ordering, and phrasing do not matter; BEHAVIOUR does.

Two tests are DIFFERENT when they exercise different logic, even if the words are almost identical. Watch for these — they are DIFFERENT despite high textual similarity:
- **Different operators / modes**: search with AND vs OR; filter by one value vs multiple; ascending vs descending sort.
- **Different fields**: "rejects empty email" vs "rejects empty password" — different validation paths.
- **Different outcomes**: input accepted vs input rejected; success vs error.
- **Different preconditions or states**: acting as admin vs a regular user; an empty list vs a populated one.

Two tests are the SAME when they are genuine paraphrases: the same action on the same feature checking the same result, just described differently.

# How to answer

Return one verdict:
- \`same\` — you are confident they verify the same behaviour. This is the only verdict that DROPS a test, so require a strong positive.
- \`different\` — they exercise different behaviour; both should exist.
- \`uncertain\` — you genuinely cannot tell from what you were given.

**When in doubt, do NOT say \`same\`.** Dropping a real test silently loses coverage, which is far worse than keeping a near-duplicate. \`different\` and \`uncertain\` both keep the test, so use them freely.

Give a one-sentence \`reason\` naming the behaviour that is (or isn't) shared — e.g. "both submit valid credentials and check the dashboard loads" or "one uses the AND operator, the other OR — different search logic".`

registerPromptDefault(
  DEDUP_JUDGE_PROMPT_NAME,
  'dedupJudge',
  DEFAULT_DEDUP_JUDGE_SYSTEM_PROMPT,
  {
    description:
      "Dedup judge: decides whether a borderline near-duplicate test pair is the SAME behaviour (suppress) or DIFFERENT (keep). Biased toward KEEP — only 'same' drops a test. Editing this can silently lose test coverage; keep the 'when in doubt, keep' rule.",
  },
)

/** The judge's system prompt: its own rubric, then the shared rule about
 * outside text, since the pair it judges carries a planned test's name
 * and description. */
export async function buildDedupJudgeSystemPrompt(): Promise<ComposedPrompt> {
  const active = await getActive(DEDUP_JUDGE_PROMPT_NAME)
  const untrusted = await buildUntrustedTextBlock()
  return composedFrom(active, active.body + untrusted.block, [untrusted.source])
}
