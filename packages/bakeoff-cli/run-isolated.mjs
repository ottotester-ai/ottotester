#!/usr/bin/env node
/**
 * otto-bakeoff isolated runner (#bakeoff, OrangeHRM determinism).
 *
 * A thin wrapper around `otto-bakeoff` that resets the target application to a
 * clean baseline BEFORE every individual run, so each (test × agent × model ×
 * repeat) starts from identical state — essential for a fair model comparison
 * when the tests mutate the app.
 *
 * It does NOT reimplement the bake-off: it delegates the actual run launch,
 * polling, and scoring to `otto-bakeoff run` (one run per invocation), and
 * only adds three things around it — enumerate the sweep, reset before each
 * run, and collate every single-run result into one master results.csv.
 *
 * Why a wrapper and not a CLI flag: `otto-bakeoff run` sweeps the whole matrix
 * in one process with `run.concurrency` runs in flight, and exposes no
 * per-run hook. Resetting a single shared DB between concurrent runs is
 * impossible, so isolation requires serial, one-run-at-a-time execution —
 * which is exactly what this driver does.
 *
 * Usage:
 *   export OTTO_TOKEN=otto_pat_…                   # personal access token
 *   node run-isolated.mjs --config bakeoff.config.json --dry-run
 *   node run-isolated.mjs --config bakeoff.config.json --reset-cmd "docker exec ottotester-demo ohrm-reset"
 *   node "$(pnpm --filter otto-bakeoff exec pwd)/dist/cli.js" report --config bakeoff.config.json   # after
 *
 * Resume: re-running skips any (task, agent, model, repeat) already in the
 * master results.csv, so a crash or Ctrl-C never loses finished work.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

// ── args ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, def) => {
  const i = argv.indexOf(name)
  if (i < 0) return def
  const v = argv[i + 1]
  // Guard against a flag used with no value (last arg, or immediately
  // followed by another `--flag`) silently swallowing the next token.
  return v === undefined || v.startsWith('--') ? def : v
}

const configPath = opt('--config')
if (!configPath) {
  console.error('usage: node run-isolated.mjs --config <bakeoff.config.json> [--reset-cmd "<cmd>"] [--base-url URL] [--cli <path/to/cli.js>] [--dry-run]')
  process.exit(2)
}
const dryRun = flag('--dry-run')
const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
// Reset command: --reset-cmd wins, then config.reset.command, then the OrangeHRM default.
// Resets the demo application the repository builds. The
// old default named a container that existed only on one machine.
const resetCmd = opt('--reset-cmd', cfg.reset?.command ?? 'docker exec ottotester-demo ohrm-reset')
const baseUrl = opt('--base-url', cfg.otto?.baseUrl)
// The built otto-bakeoff CLI (pnpm build → dist/cli.js). Override with --cli.
const cli = opt('--cli', join(HERE, 'dist', 'cli.js'))

if (!process.env.OTTO_TOKEN && !dryRun) {
  console.error('OTTO_TOKEN is not set — mint a personal access token on the target instance (Account Settings → API tokens).')
  process.exit(2)
}
if (!dryRun && !existsSync(cli)) {
  console.error(`otto-bakeoff CLI not found at ${cli}. Build it first: (cd packages/bakeoff-cli && pnpm build), or pass --cli <path>.`)
  process.exit(2)
}

// ── master results.csv (same 18-column format otto-bakeoff writes) ────────
// Coupling note: the header + the `repeat` column index (4) mirror
// CSV_COLUMNS in src/csv.ts. Kept deliberately minimal — we append the CLI's
// own rows verbatim, only overwriting `repeat` with our loop index so the
// master carries distinct (task,agent,model,repeat) rows for `report`.
const HEADER = 'task,agent,templateId,model,repeat,outcome,testsPassed,testsFailed,testsSkipped,passRate,tqi,pqi,hqi,costCents,totalTokens,durationMs,runId,startedAt'
const REPEAT_COL = 4
const outDir = cfg.output?.dir ?? './bakeoff-out'
const outDirAbs = isAbsolute(outDir) ? outDir : resolve(dirname(resolve(configPath)), outDir)
const masterCsv = join(outDirAbs, 'results.csv')
if (!dryRun) {
  mkdirSync(outDirAbs, { recursive: true })
  if (existsSync(masterCsv)) {
    // Refuse to append to a file whose header doesn't match — a stale or
    // hand-edited results.csv would silently corrupt the collated output.
    const header = readFileSync(masterCsv, 'utf8').split('\n')[0]?.trim()
    if (header !== HEADER) {
      console.error(`${masterCsv} exists but its header doesn't match the bake-off format — move it aside or point output.dir elsewhere.`)
      process.exit(2)
    }
  } else {
    writeFileSync(masterCsv, HEADER + '\n')
  }
}

// ── minimal CSV line parse/serialize (handles "double""-quoted" fields) ───
function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++ } else q = false } else cur += ch }
    else if (ch === '"') q = true
    else if (ch === ',') { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur); return out
}
const csvEscape = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

// ── resume: keys already recorded in the master ──────────────────────────
const done = new Set()
if (!dryRun && existsSync(masterCsv)) {
  for (const line of readFileSync(masterCsv, 'utf8').split('\n').slice(1)) {
    if (!line.trim()) continue
    const c = parseCsvLine(line)
    done.add([c[0], c[1], c[3], c[REPEAT_COL]].join(''))
  }
}
const key = (c) => [c.task, c.agent, c.model, String(c.repeat)].join('')

// ── enumerate the sweep ──────────────────────────────────────────────────
const repeats = cfg.sweep?.repeats ?? 1
const combos = []
const seenCombo = new Set()
for (const test of cfg.tests ?? []) {
  const task = test.label ?? test.templateId
  for (const agent of cfg.sweep?.agents ?? [])
    for (const model of cfg.sweep?.models ?? [])
      for (let r = 1; r <= repeats; r++) {
        const c = { task, test, agent, model, repeat: r }
        // Drop duplicate (task,agent,model,repeat) — the same key twice would
        // otherwise run twice and write two indistinguishable rows.
        if (seenCombo.has(key(c))) continue
        seenCombo.add(key(c))
        combos.push(c)
      }
}
console.log(`[isolated] ${combos.length} runs = ${cfg.tests?.length ?? 0} tests × ${cfg.sweep?.agents?.length ?? 0} agents × ${cfg.sweep?.models?.length ?? 0} models × ${repeats} repeats`)
console.log(`[isolated] reset before each run: ${resetCmd}`)

if (dryRun) {
  for (const c of combos) console.log(`  RUN  ${c.task} | ${c.agent} | ${c.model} | r${c.repeat}`)
  console.log('[isolated] dry run — nothing launched.')
  process.exit(0)
}

// run a shell command string, inheriting stdio + env (so the token flows through)
const sh = (cmd) => execFileSync(process.platform === 'win32' ? 'cmd' : 'sh',
  process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd],
  { stdio: 'inherit', env: process.env })

// ── the loop: reset → one run → collate ──────────────────────────────────
let n = 0
for (const c of combos) {
  n++
  const tag = `${c.task} | ${c.agent} | ${c.model} | r${c.repeat}`
  if (done.has(key(c))) { console.log(`[${n}/${combos.length}] skip (already done): ${tag}`); continue }

  console.log(`\n[${n}/${combos.length}] reset → run: ${tag}`)
  sh(resetCmd) // clean baseline before this run

  const tmp = mkdtempSync(join(tmpdir(), 'otto-bakeoff-'))
  try {
    const oneCfg = {
      otto: { baseUrl },
      tests: [c.test],
      sweep: { agents: [c.agent], models: [c.model], repeats: 1 },
      run: {
        concurrency: 1,
        maxTotalRuns: 1,
        maxSpendCents: cfg.run?.maxSpendCents ?? 100000,
        perRunTimeoutMin: cfg.run?.perRunTimeoutMin ?? 20,
      },
      output: { dir: tmp },
    }
    const oneCfgPath = join(tmp, 'cfg.json')
    writeFileSync(oneCfgPath, JSON.stringify(oneCfg))
    sh(`node "${cli}" run --config "${oneCfgPath}" --yes`)

    const runCsv = join(tmp, 'results.csv')
    if (existsSync(runCsv)) {
      for (const row of readFileSync(runCsv, 'utf8').split('\n').slice(1)) {
        if (!row.trim()) continue
        const cols = parseCsvLine(row)
        cols[REPEAT_COL] = String(c.repeat) // stamp our repeat index
        appendFileSync(masterCsv, cols.map(csvEscape).join(',') + '\n')
      }
    } else {
      console.warn(`[${n}/${combos.length}] no results.csv produced for: ${tag}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

console.log(`\n[isolated] done → ${masterCsv}`)
console.log(`[isolated] report:  node "${cli}" report --config "${configPath}"`)
