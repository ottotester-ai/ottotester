/**
 * Only the tracing tools' adapters and their list name a tool in code.
 *
 * A new tool is meant to cost one adapter file plus one line in
 * `TRACING_TOOLS`, with no change to a screen, the sender or the
 * `TRACING_TOOL` rule. That holds only while nothing else branches on a
 * tool's name, so this scans the server and frontend source, with
 * comments taken out, for "phoenix" or "langfuse".
 *
 * Allowed:
 *   - the adapters (`phoenix.ts`, `langfuse.ts`) and the list
 *     (`tracingTools.ts`);
 *   - two stored field names that predate the adapters and keep their
 *     names because renaming a stored field needs a data update:
 *     `phoenixTraceId` and `phoenixSpanId`;
 *   - `scripts/syncModelPricing.ts`, a maintenance script that reads a
 *     Phoenix project's spans directly and is not part of the product.
 *
 * Tests are not scanned: they name tools to check them.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../..')
const ROOTS = ['apps/server/src', 'apps/frontend/src']

const ALLOWED_FILES = new Set([
  'apps/server/src/infrastructure/observability/phoenix.ts',
  'apps/server/src/infrastructure/observability/langfuse.ts',
  'apps/server/src/infrastructure/observability/tracingTools.ts',
  'apps/server/src/scripts/syncModelPricing.ts',
])

const ALLOWED_TOKENS = /\bphoenix(TraceId|SpanId)\b/g

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue
      out.push(...(await sourceFiles(full)))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/** Code with comments removed. Rough on purpose: a `//` inside a string
 * cuts the rest of that line, which can only hide a name, never invent
 * one, so the guard never fails on something that is not there. */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

describe('tracing tool names', () => {
  it('appear in code only in the adapters and their list', async () => {
    const offenders: string[] = []
    for (const root of ROOTS) {
      for (const file of await sourceFiles(path.join(REPO_ROOT, root))) {
        const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/')
        if (ALLOWED_FILES.has(rel)) continue
        const code = codeOnly(await readFile(file, 'utf8')).replace(ALLOWED_TOKENS, '')
        code.split(/\r?\n/).forEach((line, i) => {
          if (/phoenix|langfuse/i.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
        })
      }
    }
    expect(offenders).toEqual([])
  })
})
