/**
 * Test setup:
 *   1. Extends Vitest's `expect` with @testing-library/jest-dom matchers
 *      (e.g., toBeInTheDocument, toBeDisabled, toHaveValue).
 *   2. Sets the async budget every `waitFor` / `findBy*` in the suite gets.
 *   3. Cleans up the DOM between tests. Required because vitest.config
 *      sets `globals: false`, which means @testing-library/react's
 *      auto-cleanup hook isn't registered automatically.
 */
import '@testing-library/jest-dom/vitest'
import { cleanup, configure } from '@testing-library/react'
import { afterEach } from 'vitest'

/**
 * The async budget, set once for the whole suite.
 *
 * Testing Library defaults `asyncUtilTimeout` to 1000ms, and that single value
 * is the entire budget for every `waitFor` and every `findBy*` across ~180
 * files. These are component tests — a whole page is mounted per test — so a
 * React re-render plus a promise flush does not reliably finish inside a second
 * on a contended CI worker. The result was a different unrelated test failing
 * each run, which reads as "CI is unreliable" rather than "you broke something".
 *
 * This is headroom, NOT a repair. A wait returns the moment its condition
 * holds, so a larger ceiling costs nothing on a green run — it only changes how
 * long a genuinely failing wait is willing to be patient. Assertions that
 * actually race their re-render are fixed at the call site; do not reach for
 * this number instead of fixing one.
 *
 * Must stay comfortably BELOW `testTimeout` in vitest.config.ts — see the note
 * there for what happens when they meet.
 */
configure({ asyncUtilTimeout: 5000 })

afterEach(() => {
  cleanup()
})
