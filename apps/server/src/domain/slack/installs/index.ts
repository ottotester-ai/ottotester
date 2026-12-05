/**
 * Public surface for the `slack/installs` domain module.
 *
 * Mirrors the Plan/Team-style barrel pattern: a thin file re-exporting
 * the repository's API + the persistent shape's TypeScript type.
 * Routes and application code import from here, never from
 * `db/models/SlackInstall.ts` (ADR 0008 "Domain object isolation").
 */
export * from './slackInstallRepository.js'
