/**
 * The names a person reads for the Run budgets page, shared by the page and
 * the server.
 *
 * When the planner, the generator or the healer runs out of steps, the run's reason tells the tester
 * where to raise the limit. That sentence is written on the server, and the
 * page's tab and field labels are written in the frontend. Two copies of a
 * label drift apart the first time one is renamed, and the reason then
 * sends people looking for a field that no longer exists. So both read the
 * names from here.
 */

/** The Run budgets tab, under an organization's Settings. */
export const RUN_BUDGETS_PAGE_NAME = 'Run budgets'

/** The planner field on that page: steps per requested test. */
export const PLANNER_STEPS_PER_TEST_LABEL = 'Planner iterations per test case'

/** The generator field on that page: steps per test it writes. */
export const GENERATOR_STEPS_PER_SCRIPT_LABEL = 'Generator iterations per script'

/** The healer field on that page: steps per attempt to fix a test. */
export const HEALER_STEPS_PER_HEAL_LABEL = 'Healer iterations per heal attempt'
