/**
 * The arithmetic behind `run-matrix.mjs`'s spend cap and answer times.
 *
 * Kept out of the driver so it can be tested: the driver runs a sweep the
 * moment it is imported, so nothing in it can be called from a test. These
 * are plain functions over rows and spans, with no network and no files.
 *
 * Plain JavaScript, like the driver, because the driver runs with bare
 * `node` and has no build step.
 */

/**
 * Read CSV text into records of cells, honoring the quoting `run-matrix.mjs`
 * writes: a cell holding a comma, quote or line break is wrapped in double
 * quotes, with inner quotes doubled. A line break inside quotes belongs to
 * the cell, so one record can span several lines of the file.
 */
export function parseCsv(text) {
  const records = []
  let record = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++ }
      else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { record.push(cell); cell = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      record.push(cell)
      records.push(record)
      record = []
      cell = ''
    } else cell += ch
  }
  if (cell !== '' || record.length > 0) { record.push(cell); records.push(record) }
  // A blank line is one empty cell; it is not a row.
  return records.filter(r => !(r.length === 1 && r[0] === ''))
}

/** Read the results CSV text into one object per row, keyed by the header.
 * `header` is the header line as the driver writes it, for comparing. */
export function parseResults(text) {
  const records = parseCsv(text)
  if (records.length === 0) return { header: '', rows: [] }
  const names = records[0]
  const rows = records.slice(1).map(cells => Object.fromEntries(names.map((n, i) => [n, cells[i] ?? ''])))
  return { header: names.join(','), rows }
}

/**
 * One row per label: the last one written.
 *
 * With the cap on, a run writes a pending row before it launches and another
 * once it has a run id, then its result row. The last row says where the run
 * got to, and the ones before it are history. Returns the row objects
 * themselves, not copies, so a cost read later can be filled into them.
 */
export function latestByLabel(rows) {
  const latest = new Map()
  for (const row of rows) latest.set(row.label, row)
  return [...latest.values()]
}

const cents = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/**
 * What the sweep has spent, or must assume it has, in cents, over the
 * latest row of each label.
 *
 * A row with a cost counts at that cost. A row without one but with a
 * reservation is a run that may have been charged and whose charge is not
 * known yet: a pending run, or one whose poll gave up while it was still
 * going. It counts at its reservation. A row with neither never launched a
 * run and costs nothing.
 */
export function spentCents(latestRows) {
  let total = 0
  for (const row of latestRows) total += cents(row.costCents) ?? cents(row.reservedCents) ?? 0
  return total
}

/**
 * Runs the cap cannot account for: a run id with no cost and no
 * reservation. A sweep run without the cap writes these when a poll gives
 * up, and a capped sweep must not launch more until their cost is known.
 */
export function unaccountedRuns(latestRows) {
  return latestRows.filter(r => r.runId && cents(r.costCents) === undefined && cents(r.reservedCents) === undefined)
}

/** The models a run used, as one string: planner, generator and healer. */
export function comboKey({ planner, generator, healer }) {
  return [planner, generator, healer].map(v => v ?? '').join('|')
}

/**
 * How much to hold back before launching a run of one combination of models.
 *
 * `reserveCents` is the run's worst case, set in the plan entry. Once this
 * sweep has seen a finished run of the same combination (planner, generator
 * and healer, as `comboKey` joins them), the reservation drops to 1.5 times
 * the dearest of them, if that is lower: the worst case is far above what a
 * run really costs, and holding it for every run would stop the sweep long
 * before the cap is reached. The whole combination is matched, not one
 * agent, because a sweep holds the other agents fixed: in a planner sweep
 * every run has the same generator, and matching on it alone would let one
 * cheap planner's run set the reservation for a dear one.
 */
export function reservationFor(reserveCents, combo, latestRows) {
  const key = comboKey(combo)
  let dearest
  for (const row of latestRows) {
    if (comboKey(row) !== key) continue
    const cost = cents(row.costCents)
    if (cost !== undefined && (dearest === undefined || cost > dearest)) dearest = cost
  }
  if (dearest === undefined) return reserveCents
  return Math.min(reserveCents, Math.ceil(dearest * 1.5))
}

/** Whether a run holding `reservation` may launch under `capCents`. */
export function fitsUnderCap(spent, reservation, capCents) {
  return spent + reservation <= capCents
}

/**
 * Summarize one run's answers from one agent, the generator by default,
 * from its Phoenix spans.
 *
 * One answer is one `ai.generateText` span for `agent:<agent>`: the call
 * the agent waits on, retries inside the AI SDK included. Phoenix may show
 * its name as `ai.generateText` or with the agent after it
 * (`ai.generateText agent:generator`), so both are matched. The provider
 * calls under it (`ai.generateText.doGenerate`) are left out, so an answer
 * is counted once. An answer the agent gave up on is counted as timed out:
 * its span ends in an error saying it was aborted, or, when `limitMs` is
 * given, it lasted the whole answer time limit. Its duration still counts
 * toward the median and the slowest, because it is time the run spent
 * waiting.
 */
export function answerStats(spans, runId, limitMs, agent = 'generator') {
  const ms = []
  let timedOut = 0
  for (const span of spans) {
    const attrs = span.attributes ?? {}
    const name = String(span.name ?? '')
    if (name !== 'ai.generateText' && !name.startsWith('ai.generateText ')) continue
    if (attrs['ai.telemetry.functionId'] !== `agent:${agent}`) continue
    if (runId && attrs['ai.telemetry.metadata.ottotester.run.id'] !== runId) continue
    const took = Date.parse(span.end_time) - Date.parse(span.start_time)
    if (!Number.isFinite(took)) continue
    ms.push(took)
    const aborted = span.status_code === 'ERROR' && /abort/i.test(span.status_message ?? '')
    // A second short of the limit still counts: the abort and the span's
    // end are a few milliseconds apart, in either order.
    if (aborted || (limitMs && took >= limitMs - 1000)) timedOut++
  }
  ms.sort((a, b) => a - b)
  const mid = Math.floor(ms.length / 2)
  const median = ms.length === 0 ? undefined
    : ms.length % 2 === 1 ? ms[mid] : Math.round((ms[mid - 1] + ms[mid]) / 2)
  return {
    answers: ms.length,
    medianMs: median,
    maxMs: ms.length === 0 ? undefined : ms[ms.length - 1],
    over120s: ms.filter(t => t > 120_000).length,
    over240s: ms.filter(t => t > 240_000).length,
    timedOut,
  }
}
