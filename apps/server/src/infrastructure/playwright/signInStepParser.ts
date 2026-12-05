/**
 * Parse the Playwright code a tool result echoes back into a structured,
 * allowlisted step.
 *
 * The Playwright MCP server returns the code it actually executed:
 *
 *   ### Ran Playwright code
 *   ```js
 *   await page.getByRole('link', { name: 'Sign in' }).click();
 *   ```
 *   ### Page
 *   - Page URL: https://idp.example.gov/...
 *
 * That is a durable locator, unlike the tool ARGUMENTS, which carry a
 * snapshot-scoped ref (`e42`) that means nothing in a later run. Recording it
 * is what lets a generated sign-in helper reach the provider the same way the
 * planner did — by clicking — instead of navigating to an address somebody had
 * to guess.
 *
 * WHY AN ALLOWLIST, AND WHY NOT STORE THE CODE.
 * The obvious implementation is to keep the extracted string and paste it into
 * the generated spec. We deliberately do not:
 *
 *   - A tool result can contain `fill()` with a literal — which for a sign-in
 *     flow is a username or password. Persisting raw code makes "never record
 *     a secret" a promise enforced by review, and review does not hold.
 *   - Injecting a stored string into generated source is unvalidatable: today
 *     it is a click, tomorrow it is whatever the upstream MCP server decides
 *     to emit, and the spec compiles either way.
 *
 * So we parse into a closed set of shapes that carry NO free text beyond a
 * locator name, and generate code from those. `fill`, `type`, `evaluate`,
 * chained calls, and multi-statement blocks are structurally unrepresentable —
 * they cannot be recorded even by accident, because there is no field to put
 * them in.
 *
 * Anything unrecognized returns null, and the caller treats that as "record
 * nothing" rather than "record partially" — a half-captured sign-in path is
 * worse than none, since it would replay into an unknown state.
 */
import type { RecordedSignInStep } from '@server/types/index.js'

/** The fenced code block the MCP server echoes. Tolerates ```js and bare ```. */
const CODE_BLOCK = /###\s*Ran Playwright code\s*```(?:js|javascript)?\s*([\s\S]*?)```/i

/**
 * `page.getByRole('link', { name: 'Sign in' }).click()`
 *
 * The string bodies deliberately reject quotes and backslashes: an escaped
 * quote is the seam an injection would come through, and no real accessible
 * name needs one. Rejecting is safe — we simply do not record that step.
 */
/**
 * The click's trailing argument list.
 *
 * The MCP server emits an options object whenever the caller passed one —
 * `.click({ button: 'left' })`, often wrapped across lines. Only the default
 * left button is accepted, and it is then DISCARDED: replaying a plain
 * `.click()` is identical, so nothing needs to reach the schema. Any other
 * option (`button: 'right'`, modifiers, `force`) would change what the click
 * MEANS, so the whole capture is refused rather than replayed as something
 * subtly different.
 */
const CLICK_CALL = String.raw`\.\s*click\(\s*(?:\{\s*button:\s*'left'\s*\}\s*)?\)`

const BY_ROLE_CLICK = new RegExp(
  String.raw`^await\s+page\s*\.\s*getByRole\(\s*'([a-z]+)'\s*,\s*\{\s*name:\s*'([^'\\]*)'\s*(?:,\s*exact:\s*(true|false)\s*)?\}\s*\)\s*` + CLICK_CALL + String.raw`\s*;?$`,
)

/** `page.getByText('Sign in').click()` */
const BY_TEXT_CLICK = new RegExp(
  String.raw`^await\s+page\s*\.\s*getByText\(\s*'([^'\\]*)'\s*(?:,\s*\{\s*exact:\s*(true|false)\s*\}\s*)?\)\s*` + CLICK_CALL + String.raw`\s*;?$`,
)

/**
 * Extract a single allowlisted step from a tool result, or null.
 *
 * Null covers every "not exactly one recognized click" case: no code block,
 * an empty block, more than one statement, or a statement outside the
 * allowlist. The caller must treat all of them the same way.
 */
export function parseRecordedSignInStep(content: string): RecordedSignInStep | null {
  const block = content.match(CODE_BLOCK)?.[1]
  if (!block) return null

  // One action per tool call is the contract. A block with several statements
  // means the server did something we did not model, so we decline the whole
  // thing rather than guess which line mattered.
  //
  // Split on `;` rather than newlines: a single call is routinely emitted
  // across several lines when it carries an options object —
  //
  //     await page.getByRole('link', { name: 'Sign in' }).click({
  //       button: 'left'
  //     });
  //
  // Splitting by line saw three statements there and refused a perfectly
  // ordinary click, which made the whole capture a no-op on real runs. Inner
  // whitespace is then collapsed so one logical call matches regardless of
  // how the server chose to wrap it.
  //
  // A `;` inside a locator name would split wrongly and the capture would be
  // refused — a safe failure (we record nothing), and the alternative is
  // parsing JavaScript properly, which is not warranted for an allowlist.
  // Comments are stripped BY LINE, before the `;` split. A comment ends at a
  // newline, not at a semicolon, so splitting first would glue `// note` onto
  // the statement below it — the combined part then starts with `//`, gets
  // filtered as a comment, and a perfectly good click disappears silently.
  const statements = block
    .split('\n')
    .filter(line => !line.trim().startsWith('//'))
    .join('\n')
    .split(';')
    .map(part => part.replace(/\s+/g, ' ').trim())
    .filter(part => part.length > 0)
  if (statements.length !== 1) return null

  const statement = statements[0]

  const role = statement.match(BY_ROLE_CLICK)
  if (role) {
    const [, roleName, name, exact] = role
    return {
      action: 'click',
      locator: { type: 'role', role: roleName, name, ...(exact === 'true' ? { exact: true } : {}) },
    }
  }

  const text = statement.match(BY_TEXT_CLICK)
  if (text) {
    const [, value, exact] = text
    return {
      action: 'click',
      locator: { type: 'text', text: value, ...(exact === 'true' ? { exact: true } : {}) },
    }
  }

  return null
}

/**
 * Quote a value for emission into generated Playwright source.
 *
 * The parser already refuses quotes and backslashes, so in the normal flow
 * this never has anything to escape. It escapes anyway, because the parser is
 * not the only way a value can reach here: `RecordedSignInStep` is a plain
 * persisted shape, and a row edited directly in the database — or written by
 * a future producer that forgets the allowlist — would otherwise interpolate
 * straight into a spec file we then execute. An allowlist enforced at only
 * one end of a round trip is not enforced.
 */
function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`
}

/**
 * Render a recorded step back into Playwright source for a generated spec.
 *
 * Lives beside the parser so the two shapes can never drift: every field the
 * parser can produce is rendered here, and the allowlist bounds both.
 */
export function renderRecordedSignInStep(step: RecordedSignInStep): string {
  const exact = step.locator.exact ? ', exact: true' : ''
  if (step.locator.type === 'role') {
    return `await page.getByRole(${quote(step.locator.role)}, { name: ${quote(step.locator.name)}${exact} }).click()`
  }
  return `await page.getByText(${quote(step.locator.text)}${step.locator.exact ? ', { exact: true }' : ''}).click()`
}
