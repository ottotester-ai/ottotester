/**
 * A run's user for tests that start Playwright with isolation off
 * (`TEST_ISOLATION_ENABLED=false`, as the test setup sets it): no id of its
 * own, so the code runs as the test process's user. A launch refuses it
 * with isolation on.
 */
import type { RunUserLease } from '../testUser.js'

export const noRunUser: RunUserLease = { user: null, release: async () => undefined, connectionsRefused: async () => 0 }
