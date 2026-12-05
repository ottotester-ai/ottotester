/**
 * domain/triggerRules — barrel export for the TriggerRule domain module.
 *
 * Layer: domain/ (entity + persistence). Application and route layers
 * import from here. GitLab's future PR will add a new webhook handler
 * and reporter — it WILL NOT need to touch this file.
 *
 * Public surface mirrors runTemplates/index.ts for consistency.
 */
export * from './triggerRuleRepository.js'
