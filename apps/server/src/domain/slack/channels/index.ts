/**
 * Public surface for the `slack/channels` domain module.
 *
 * Mirrors the Plan/Team-style barrel: re-exports the repository's API
 * + persistent shape's TypeScript type. Routes and application code
 * import from here, never from `db/models/SlackIntegration.ts`
 * (ADR 0008 "Domain object isolation").
 *
 * **Folder vs class name divergence (intentional).** The folder name
 * (`channels/`) reflects the UI-facing vocabulary (the customer sees
 * "Slack channels"), while the underlying Mongoose model class and
 * collection are still `SlackIntegration` / `slackintegrations`. The
 * class name is older than the folder — renaming it would force a
 * collection rename + a migration over every existing row, which is
 * out of scope for this folder-consolidation refactor. The divergence
 * mirrors the OttoTester (display) vs ottotester (code identifier)
 * split documented in CLAUDE.md. A future model rename is a separate
 * decision.
 */
export * from './slackIntegrationRepository.js'
