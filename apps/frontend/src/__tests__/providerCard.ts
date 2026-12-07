/**
 * Integration cards in tests. Each card on Workspace Settings →
 * Integrations (Slack, an issue tracker, the test mailbox) is a
 * `Disclosure` whose header button opens it. A closed card's body is
 * hidden, so a test opens the card it needs first, as a person clicks its
 * header, and leaves other cards as they are.
 *
 * - `openCard(name)` opens the card whose header starts with `name` (the
 *   provider's name, such as 'Slack' or 'Jira', or a pattern), if closed.
 * - `cardIsOpen(name)` says whether that card is open, from its header's
 *   `aria-expanded`.
 */
import { expect } from 'vitest'
import { fireEvent } from '@testing-library/react'

/** The header button of the card whose header starts with `name`. */
function findHeader(name: string | RegExp): HTMLElement | undefined {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[data-testid^="provider-card-"] h3 > button'),
  ).find((button) => {
    const text = button.textContent ?? ''
    return typeof name === 'string' ? text.startsWith(name) : name.test(text)
  })
}

/** Does nothing while the card isn't on screen yet, so it can sit inside a
 * `waitFor`; the query after it says what is missing. */
export function openCard(name: string | RegExp): void {
  const header = findHeader(name)
  if (header?.getAttribute('aria-expanded') === 'false') fireEvent.click(header)
}

export function cardIsOpen(name: string | RegExp): boolean {
  const header = findHeader(name)
  expect(header, `no card named "${name}"`).toBeDefined()
  return header!.getAttribute('aria-expanded') === 'true'
}
