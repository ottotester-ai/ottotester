/**
 * deletedRunPage — the page shown in place of a run's report once the
 * daily cleanup has deleted the run's files.
 *
 * The run report page loads the report from the server inside a frame,
 * so whatever the server answers is what the person sees. Without this
 * they would see a bare "not found" error for a run that plainly exists
 * in their history.
 *
 * The page says how old the run is and that the cleanup removed its
 * files. It names no retention number on purpose: the setting may have
 * changed since the files were deleted, and the run's age is enough to
 * explain it.
 *
 * Lives beside `softCap.ts`, the other rule about serving aged run files,
 * so both file routes share one answer.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000

/** Whole days between `startedAt` and `now`, or null when the run has no
 * start time. */
export function runAgeDays(startedAt: Date | undefined, now: Date = new Date()): number | null {
  if (!startedAt) return null
  const ms = now.getTime() - startedAt.getTime()
  return ms < 0 ? 0 : Math.floor(ms / MS_PER_DAY)
}

/** What a file route answers, always with HTTP 410, for a run whose
 * files were deleted: the plain page for the report's own page (which
 * the run report page shows in a frame), JSON for any other file. */
export type DeletedRunAnswer =
  | { kind: 'html'; body: string }
  | { kind: 'json'; body: { error: string; ageDays?: number } }

export function deletedRunAnswer(ageDays: number | null, isReportPage: boolean): DeletedRunAnswer {
  if (isReportPage) return { kind: 'html', body: deletedRunPage(ageDays) }
  return { kind: 'json', body: { error: 'Run files deleted', ...(ageDays !== null ? { ageDays } : {}) } }
}

/** The full HTML document for a run whose files were deleted. Self-
 * contained (no scripts, no external files) because the run's own files
 * are gone. Honors the dark theme the run report page sets on the frame
 * (`dark-mode` on `<html>`), and the browser's own setting otherwise. */
export function deletedRunPage(ageDays: number | null): string {
  const removed =
    ageDays === null
      ? 'The automatic cleanup removed this run’s report, screenshots, videos and traces.'
      : `This run is ${ageDays} ${ageDays === 1 ? 'day' : 'days'} old. The automatic cleanup removed its report, screenshots, videos and traces.`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Run files deleted</title>
<style>
  :root { color-scheme: light dark; --bg: #ffffff; --fg: #1f2933; --muted: #52606d; --border: #d9dee3; }
  @media (prefers-color-scheme: dark) { :root:not(.light-mode) { --bg: #111827; --fg: #e5e7eb; --muted: #9ca3af; --border: #374151; } }
  :root.dark-mode { --bg: #111827; --fg: #e5e7eb; --muted: #9ca3af; --border: #374151; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 34rem; margin: 3rem auto; padding: 0 1rem; }
  .brand { font-weight: 600; color: var(--muted); margin-bottom: 1.5rem; }
  h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
  p { margin: 0 0 0.5rem; }
  .note { color: var(--muted); }
</style>
</head>
<body>
<main>
  <div class="brand">OttoTester</div>
  <h1>This run’s files were deleted</h1>
  <p>${removed}</p>
  <p class="note">Its results are still in your run history.</p>
</main>
</body>
</html>
`
}
