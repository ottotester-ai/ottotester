/**
 * Shared ANSI-escape sanitation for captured Playwright output.
 *
 * Playwright's colorized reporter writes raw ANSI escape sequences
 * into the error text it surfaces in results.json. Those escapes
 * pollute everything the captured text flows into — RAG retrieval
 * queries (dense embeds the noise tokens; BM25 indexes junk terms
 * like `31m`), run logs, hint-extraction prompts, the
 * `hintRetrievals` audit log, and the customer-facing Triage list.
 * Strip them at the parse source so the captured error is clean for
 * every downstream consumer.
 *
 * One regex, one home: the post-processor (results.csv + the
 * TestResult surface), the failure parser (RAG/heal inputs), and
 * the read seams in `testReporting/triage.ts` /
 * `testReporting/failureSummary.ts` all share this helper so the
 * sanitation rule cannot drift between them.
 *
 * Defense in depth: strip on write (postProcessor / resultParser)
 * AND on read (triage / failureSummary previews) — historical
 * `TestExecution.errorMessage` rows written before the write-side
 * strip landed still carry raw escapes, and a future write path
 * that forgets the strip is also covered.
 */

/** Strip ANSI CSI escape codes from a string.
 *
 * Covers:
 *   - SGR (color/bold/etc.) — `\x1b[31m`, `\x1b[1;33m`, `\x1b[0m`
 *   - Cursor moves — `\x1b[1A`, `\x1b[2J`
 *   - Erase-in-line — `\x1b[2K`, `\x1b[K`
 *   - Private modes — `\x1b[?25l` (hide cursor) etc.
 *
 * The earlier regex only matched the SGR `m`-terminator subset, so
 * Playwright's progress-reporter escapes (`\x1b[2K\x1b[1A...`) leaked
 * through and rendered as unreadable noise in the Triage error
 * preview. The broader letter-terminator match covers every CSI
 * sequence Playwright emits.
 *
 * Operating-system commands (`\x1b]...\x07`, e.g. terminal-hyperlink
 * sequences) and other rare escape classes are NOT stripped — we'll
 * extend on report if they appear in captured output.
 */
export function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1b\[[\d;?]*[a-zA-Z]/g, '')
}
