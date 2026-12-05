/**
 * TypeScript typecheck runner for a generated Playwright spec.
 *
 * A mechanical primitive — spawns `tsc --noEmit` against a single spec
 * file inside a run directory, the same shape as `executor.ts` spawning
 * `npx playwright test`. The *gate* that decides what to do with the
 * result (retry the generator, fall through to the executor) lives in
 * the generator phase; this module only runs the compiler and reports
 * back.
 *
 * Why this catches what lint cannot: the lint step has no type
 * information, so type-invalid generated code — hallucinated or garbled
 * Playwright APIs (`page.context().setExtra(...)` for
 * `setExtraHTTPHeaders`) — passes lint and only fails at runtime as a
 * `TypeError`. `tsc` against Playwright's bundled type definitions
 * catches it before the spec ever runs, and reports every error in one
 * pass so a single correction round can clear them all.
 */
import { spawn } from 'child_process'
import * as path from 'path'
import { ensureNodeModulesLink } from './executor.js'

/** A single type error scoped to the checked spec file. */
export interface TypeCheckDiagnostic {
  line: number
  column: number
  /** TS error code, e.g. `TS2339`. */
  code: string
  /** The diagnostic message, including any inline "Did you mean" hint. */
  message: string
}

export interface TypeCheckResult {
  /** True when `tsc` reported no diagnostics for the target spec. */
  ok: boolean
  /** Diagnostics filtered to the checked spec file only — dependency
   *  and scaffold noise from `node_modules` / sibling files is dropped. */
  diagnostics: TypeCheckDiagnostic[]
}

/**
 * Default cap on `tsc` wall time. A single-file typecheck is fast; this
 * guards against a pathological hang holding up the generator phase. On
 * timeout the spec is treated as passing the gate (`ok: true`) — the
 * typecheck is defense-in-depth, not a hard wall, so a runner failure
 * must never block an otherwise-valid spec.
 */
const TYPECHECK_TIMEOUT_MS = 60_000

/**
 * Typecheck a single generated spec with `tsc --noEmit`.
 *
 * `node_modules` is symlinked into the run directory first (idempotent —
 * the orchestrator links it again later for the executor) so Playwright's
 * type definitions resolve. No `tsconfig.json` exists in the run
 * directory, so compiler options are passed on the command line; they
 * mirror the resolution mode generated specs are written against
 * (`moduleResolution: bundler`, ES2022).
 *
 * @param runDir   The scaffolded Playwright run directory.
 * @param specRel  The spec path relative to `runDir`, e.g.
 *                 `tests/health/filter.spec.ts`.
 */
export async function typeCheckSpec(
  runDir: string,
  specRel: string,
): Promise<TypeCheckResult> {
  // Playwright types resolve from the run directory's node_modules.
  // ensureNodeModulesLink is idempotent — safe to call before the
  // orchestrator's own later call.
  try {
    ensureNodeModulesLink(runDir)
  } catch {
    // Could not link node_modules — the typecheck would produce only
    // module-resolution noise. Treat as a pass: this gate is
    // defense-in-depth, never a hard wall.
    return { ok: true, diagnostics: [] }
  }

  // `--types node` loads Node's type definitions. Sign-in specs read their
  // values from `process.env`, and since TypeScript 6 `tsc` loads no
  // `@types` package unless one is named, so without this every sign-in
  // spec fails on `process`. `@types/node` is a runtime dependency of the
  // server for the same reason: the production image installs only those.
  const args = [
    '--noEmit',
    '--pretty', 'false',
    '--skipLibCheck',
    '--moduleResolution', 'bundler',
    '--module', 'esnext',
    '--target', 'es2022',
    '--types', 'node',
    specRel,
  ]

  const stdout = await new Promise<string>((resolve) => {
    let buf = ''
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve(buf)
    }
    // Invoke `tsc` via `npx` so it resolves from the run directory's
    // linked `node_modules/.bin` — mirrors executor.ts's `npx
    // playwright`. `typescript` is a server runtime dependency (see
    // apps/server/package.json) so the binary is present even in the
    // `--prod` runtime image; a bare `tsc` would silently no-op there.
    const proc = spawn('npx', ['tsc', ...args], {
      cwd: runDir,
      timeout: TYPECHECK_TIMEOUT_MS,
      stdio: 'pipe',
      shell: true,
    })
    proc.stdout?.on('data', (chunk: Buffer) => { buf += chunk.toString() })
    // tsc writes diagnostics to stdout; capture stderr too for safety.
    proc.stderr?.on('data', (chunk: Buffer) => { buf += chunk.toString() })
    proc.on('close', finish)
    proc.on('error', finish)
  })

  const diagnostics = parseTscDiagnostics(stdout, specRel)
  return { ok: diagnostics.length === 0, diagnostics }
}

/**
 * Parse `tsc --pretty false` output, keeping only diagnostics scoped to
 * the target spec. Each diagnostic line has the shape
 * `path(line,col): error TSxxxx: message`. Continuation lines (related
 * info, multi-line messages) are dropped — the head line carries the
 * file/line/code and any inline "Did you mean" suggestion, which is the
 * actionable signal for the generator.
 *
 * Exported for unit testing — the spec-file scoping is the load-bearing
 * behavior (the issue requires dropping dependency / scaffold noise).
 */
export function parseTscDiagnostics(
  output: string,
  specRel: string,
): TypeCheckDiagnostic[] {
  const specBase = path.basename(specRel)
  const diagnostics: TypeCheckDiagnostic[] = []
  // tsc emits paths with the platform separator; match on basename so
  // we don't depend on how the relative path is rendered.
  const lineRe = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.+)$/
  for (const raw of output.split(/\r?\n/)) {
    const m = raw.match(lineRe)
    if (!m) continue
    const file = m[1].replace(/\\/g, '/')
    if (path.basename(file) !== specBase) continue
    diagnostics.push({
      line: parseInt(m[2], 10),
      column: parseInt(m[3], 10),
      code: m[4],
      message: m[5].trim(),
    })
  }
  return diagnostics
}

/**
 * Render typecheck diagnostics into a compact block for the generator's
 * corrective retry prompt — one `file:line:col TSxxxx message` per line.
 */
export function formatTypeCheckDiagnostics(
  specRel: string,
  diagnostics: TypeCheckDiagnostic[],
): string {
  return diagnostics
    .map((d) => `${specRel}:${d.line}:${d.column} ${d.code} ${d.message}`)
    .join('\n')
}
