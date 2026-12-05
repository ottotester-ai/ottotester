/**
 * Auth module — public API.
 *
 * After the 2026-04-23 re-architect there is ONE handler exposed:
 * fillLoginStep. No providers, no registry, no runFlow. Agents drive
 * selectors, server fills credential values.
 */
export { fillLoginStep, fillFieldsWithoutShowing } from './fillLoginStep.js'
export type { FillLoginStepParams, FillLoginStepResult } from './fillLoginStep.js'
export type { AuthCredential } from './types.js'
