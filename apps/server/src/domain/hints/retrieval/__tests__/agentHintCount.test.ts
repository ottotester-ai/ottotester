/**
 * How many notes an agent is shown per retrieval.
 *
 * The number was 10, pinned in three places: a module default and an
 * override at each of the generator's and the healer's call sites. That
 * arrangement is why raising the default alone would have changed
 * nothing — a fact worth a test, because it is invisible from any one
 * of the three.
 *
 * The clamping rules mirror `resolveAnalyzerContextHintCount`, which
 * made the same choices for the analyzer's own context block. A bad
 * value falls back rather than being trusted: an operator typo should
 * not silently change how much memory reaches the agent.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { resolveAgentHintCount } from '@server/domain/hints/retrieval/fetchHints.js'

const KEY = 'HINT_AGENT_CONTEXT_COUNT'

afterEach(() => {
  delete process.env[KEY]
})

describe('resolveAgentHintCount', () => {
  it('defaults to 25, not the old 10', () => {
    delete process.env[KEY]
    expect(resolveAgentHintCount()).toBe(25)
  })

  it('honors a value an operator set', () => {
    process.env[KEY] = '15'
    expect(resolveAgentHintCount()).toBe(15)
  })

  it('clamps above the ceiling rather than obeying it', () => {
    // 50 is half the per-variant cap and about 3.9k prompt tokens.
    // Beyond that the retriever's own ranking has already decided the
    // tail is the least relevant, so more is weight without signal.
    process.env[KEY] = '500'
    expect(resolveAgentHintCount()).toBe(50)
  })

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['not a number', 'twenty'],
    ['fractional', '12.5'],
    ['zero', '0'],
    ['negative', '-5'],
  ])('falls back to the default when the value is %s', (_label, value) => {
    if (value === undefined) delete process.env[KEY]
    else process.env[KEY] = value
    expect(resolveAgentHintCount()).toBe(25)
  })

  it('is read at call time, so a change applies without a restart', () => {
    process.env[KEY] = '12'
    expect(resolveAgentHintCount()).toBe(12)
    process.env[KEY] = '30'
    expect(resolveAgentHintCount()).toBe(30)
  })
})

/**
 * The two call sites that used to pin the count.
 *
 * A source assertion, which is normally the wrong tool. It earns its
 * place here because what is being protected is an ABSENCE — an
 * override that must NOT come back — and an absence is invisible to the
 * compiler and to any test that exercises the resolver directly. The
 * healer's override in particular was missed when this change was first
 * planned, and only a reviewer reading the file caught it.
 */
describe('neither agent pins the count any more', () => {
  const read = async (rel: string) => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const { dirname, resolve } = await import('node:path')
    const here = dirname(fileURLToPath(import.meta.url))
    return readFileSync(resolve(here, '..', '..', '..', '..', 'application', 'agents', rel), 'utf8')
  }

  it('the generator lets the resolved count apply', async () => {
    expect(await read('generator.ts')).not.toMatch(/\bk:\s*10\b/)
  })

  it('the healer lets the resolved count apply', async () => {
    // The one that would otherwise have stayed at 10 while the
    // generator moved.
    expect(await read('healer.ts')).not.toMatch(/\bk:\s*10\b/)
  })
})
