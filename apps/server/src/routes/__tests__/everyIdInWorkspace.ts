/**
 * Stand-in for `application/access/workspaceReferences.ts` in route unit
 * tests: every id a write names is taken as this workspace's.
 *
 * Route unit tests mock the repositories, and the real check would read
 * them (or real Mongo) on every create and update. The check has its own
 * real-Mongo test, `workspaceReferences.integration.test.ts`, which drives
 * the same routes with another workspace's ids. Use it as the mock's
 * module, so each test file states only that ids pass:
 *
 *   vi.mock('@server/application/access/workspaceReferences.js', () => import('./everyIdInWorkspace.js'))
 */
import { vi } from 'vitest'

export const findReferenceProblem = vi.fn(async () => null)
export const runSetupReferences = vi.fn(() => ({}))
