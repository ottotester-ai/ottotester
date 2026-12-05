/**
 * The AI SDK's telemetry options, as the source passes them.
 *
 * AI SDK 7 renamed `experimental_telemetry` to `telemetry`. The old name is
 * a deprecated alias, so it would keep compiling while the options it
 * carries drift from what the SDK reads. And a cast on the options would
 * let a shape the SDK no longer takes compile, which is how trying
 * OpenTelemetry 3 on its own once broke them without a type error.
 *
 * A source check, because neither is observable at runtime: the call
 * still runs, and only the trace is wrong.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '../../../..')
const SELF = 'src/infrastructure/llm/__tests__/telemetryOptionsGuard.test.ts'

async function everySourceFile(dir = 'src'): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...(await everySourceFile(rel)))
    } else if (entry.name.endsWith('.ts')) {
      out.push(rel.split(path.sep).join('/'))
    }
  }
  return out
}

/** The text after the `)` that closes the call opened at `open`. */
function afterCall(src: string, open: number): string {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++
    else if (src[i] === ')' && --depth === 0) return src.slice(i + 1, i + 40)
  }
  return ''
}

describe('the AI SDK telemetry options', () => {
  it('never use the old `experimental_telemetry` name', async () => {
    const offenders: string[] = []
    for (const file of await everySourceFile()) {
      if (file === SELF) continue
      if ((await readFile(path.join(ROOT, file), 'utf8')).includes('experimental_telemetry')) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })

  it('are passed without a type cast', async () => {
    const offenders: string[] = []
    let calls = 0
    for (const file of await everySourceFile()) {
      if (file.includes('__tests__/')) continue
      const src = await readFile(path.join(ROOT, file), 'utf8')
      for (let at = src.indexOf('.buildTelemetryOptions('); at >= 0; at = src.indexOf('.buildTelemetryOptions(', at + 1)) {
        calls++
        if (/^\s*as\s/.test(afterCall(src, at + '.buildTelemetryOptions'.length))) offenders.push(file)
      }
    }
    // Guards against passing by checking nothing: the gate calls it.
    expect(calls).toBeGreaterThan(0)
    expect(offenders).toEqual([])
  })
})
