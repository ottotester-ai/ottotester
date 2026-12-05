/**
 * For the tests of a builder that appends the shared rule about outside
 * text (`shared.untrustedText`): the body without that rule, or a marker
 * when the rule isn't at its end, so one assertion checks both that the
 * rule is there and what the agent's own text is.
 */
import { DEFAULT_UNTRUSTED_TEXT } from '../untrustedText.js'

export const UNTRUSTED_RULE_SUFFIX = '\n\n' + DEFAULT_UNTRUSTED_TEXT

export function withoutUntrustedRule(body: string): string {
  return body.endsWith(UNTRUSTED_RULE_SUFFIX) ? body.slice(0, -UNTRUSTED_RULE_SUFFIX.length) : '(the rule about outside text is missing from the end)'
}
