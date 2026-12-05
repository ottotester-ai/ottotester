/**
 * Gate-bypass contract test — the structural lock on the single gate.
 *
 * The single LLM gate (`callLlm`, `infrastructure/llm/index.ts`) is the
 * ONLY place allowed to import the AI SDK's `generateText` /
 * `generateObject` / `streamText`. Every other text-LLM call routes through
 * the gate so its usage is normalized cross-provider and accounted (the
 * whole point of the gate). An earlier migration moved the proposer,
 * auditor, hints, and the AgentRunner onto the gate; this test FAILS if a
 * new file imports those functions directly, catching a regression at CI
 * time before it can ship.
 *
 * This is the test-layer seam. We chose a contract test over introducing
 * ESLint (the repo has none today): it runs in the existing CI, needs no
 * new tooling/deps, and asserts the exact invariant. The trade-off is no
 * IDE-time squiggle — acceptable, since the migration is already complete
 * and this only guards against future drift.
 *
 * Allowlist — files that legitimately import a banned function:
 *   - `infrastructure/llm/index.ts` — the gate itself (it wraps both
 *     `generateText` and `generateObject`).
 *   - `application/modelVerification/verifyModel.ts` — an admin
 *     connectivity check that intentionally exercises the RAW model to
 *     verify a provider+key works. It is NOT a user-request call, so it
 *     legitimately sits outside the gate's normalize/account path.
 *
 * Coverage: NAMED imports AND `export { … } from 'ai'` re-exports (both
 * are bypass vectors), including aliases (`generateText as gt`), across
 * `.ts` AND `.tsx` sources. A namespace import (`import * as ai from 'ai'`)
 * would still slip past — an unusual pattern we don't use; widen the
 * matcher here if one ever appears.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const BANNED = ['generateText', 'generateObject', 'streamText']

/** Paths relative to `apps/server/src`, POSIX-separated. */
const ALLOWLIST = [
  'infrastructure/llm/index.ts',
  'application/modelVerification/verifyModel.ts',
]

// This test lives at src/infrastructure/llm/__tests__/ → up three to src.
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

/** Every `.ts` source file under `src`, excluding test files + `__tests__`
 * dirs (tests may reference these functions for mocking) and `.d.ts`. */
function allSourceTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue
      out.push(...allSourceTsFiles(full))
    } else if (
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.endsWith('.d.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.spec.tsx')
    ) {
      out.push(full)
    }
  }
  return out
}

/** Banned names imported OR re-exported from `'ai'`. Handles multi-line
 * blocks, `type` modifiers, `as` aliases (the ORIGINAL name is what
 * matters, not the local alias), and `export { … } from 'ai'` re-exports
 * — a re-export is a bypass vector, so it counts. */
function bannedImportsFromAi(content: string): string[] {
  const found = new Set<string>()
  const importOrReexportFromAi = /(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]ai['"]/g
  let m: RegExpExecArray | null
  while ((m = importOrReexportFromAi.exec(content)) !== null) {
    const names = m[1]
      .split(',')
      .map((s) => s.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
    for (const banned of BANNED) if (names.includes(banned)) found.add(banned)
  }
  return [...found]
}

describe('LLM gate-bypass contract', () => {
  it('only the gate (+ verifyModel) imports generateText / generateObject / streamText from "ai"', () => {
    const offenders: string[] = []
    for (const file of allSourceTsFiles(SRC)) {
      const rel = path.relative(SRC, file).split(path.sep).join('/')
      if (ALLOWLIST.includes(rel)) continue
      const banned = bannedImportsFromAi(readFileSync(file, 'utf8'))
      if (banned.length > 0) offenders.push(`${rel} → ${banned.join(', ')}`)
    }
    expect(
      offenders,
      'These files bypass the single LLM gate (callLlm). Route the call through ' +
        '`callLlm` so its usage is normalized + accounted. If it is a ' +
        'legitimate raw-model use (like verifyModel), add it to ALLOWLIST.\n' +
        offenders.join('\n'),
    ).toEqual([])
  })

  it('the allowlist has no stale entries — each allowlisted file still imports a banned function', () => {
    // Keeps the allowlist honest: if a file is migrated onto the gate later
    // but left in ALLOWLIST, this fails so the entry gets removed.
    for (const rel of ALLOWLIST) {
      const content = readFileSync(path.join(SRC, ...rel.split('/')), 'utf8')
      expect(
        bannedImportsFromAi(content).length,
        `${rel} is allowlisted but no longer imports a banned function — remove it from ALLOWLIST.`,
      ).toBeGreaterThan(0)
    }
  })
})
