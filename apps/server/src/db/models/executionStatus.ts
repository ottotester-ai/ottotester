/**
 * The statuses one test execution can end in, as Playwright reports them.
 * The one list, for the execution and run models' schemas and the
 * copy rule (`infrastructure/playwright/copyOutcomes.ts`).
 *
 * Its own module, with no Mongoose, so the run model can read it without
 * loading the execution model: tests that stand in for one model would
 * otherwise lose the list the other needs.
 */
export const TEST_EXECUTION_STATUSES = ['passed', 'failed', 'skipped', 'timedOut', 'interrupted'] as const
export type TestExecutionStatus = (typeof TEST_EXECUTION_STATUSES)[number]
