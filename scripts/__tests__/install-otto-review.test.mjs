/**
 * The five bugs an installer review found, pinned so they cannot return.
 *
 * Kept separate from `install-otto.test.mjs` because these are not about
 * a unit of behavior, they are about specific mistakes: each one shipped
 * green, and each one is the kind that looks like it works. The comment
 * above each says what it did, not just what it checks.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

import { ask, isRealValue, suggestModel } from '../installer/steps.mjs'
import { numberedProviders, MODEL_SETTING } from '../_lib/providers.mjs'

const STEPS = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'installer', 'steps.mjs'),
).href

/**
 * Run `ask()` in a child process with the given stdin, and report what it
 * resolved to. A child process because it reads real stdin, and the whole
 * bug lived in how the stream's close interacted with the answer.
 */
function askWith(input) {
  const code = [
    `import(${JSON.stringify(STEPS)})`,
    `.then((m) => m.ask('? '))`,
    `.then((v) => process.stdout.write('GOT:' + JSON.stringify(v)))`,
  ].join('')
  const r = spawnSync(process.execPath, ['-e', code], { input, encoding: 'utf8' })
  const m = /GOT:(.*)$/.exec(r.stdout ?? '')
  assert.ok(m, `ask() printed nothing usable. stdout=${r.stdout} stderr=${r.stderr}`)
  return JSON.parse(m[1])
}

describe('reading an answer from the prompt', () => {
  test('a valid answer comes back rather than being swallowed as EOF', () => {
    // The bug that made the installer unusable. `rl.close()` inside the
    // question callback fires the close handler, and that handler
    // resolved null BEFORE the answer resolved. So every valid answer
    // became null, the null check treated it as a closed stream, and the
    // run stopped on any input at all.
    //
    // It shipped because the change was made and then only exercised
    // against a machine whose ports were busy, so the run never reached
    // a prompt again. Verified by Codex reproducing it.
    assert.equal(askWith('2\n'), '2')
  })

  test('a closed stdin still reports no answer', () => {
    // The case the close handler exists for, and which the fix must not
    // lose: reading from `< /dev/null` used to spin the prompt loop and
    // exit 0, which reads as success when nothing happened.
    assert.equal(askWith(''), null)
  })
})

describe('what the example ships is not something somebody chose', () => {
  const example = 'MODEL_API_KEY_OPENAI=sk-your-api-key-here\n'

  test('the placeholder the example ships is not a real value', () => {
    // It read as real, so the installer believed a key was already set
    // and offered to keep it, on an install that had never been
    // configured at all.
    assert.equal(isRealValue('sk-your-api-key-here', 'MODEL_API_KEY_OPENAI', example), false)
  })

  test('a real key is real, even though it looks like the placeholder', () => {
    // Why this is compared against the example rather than matched
    // against `envFile.mjs`'s patterns: one of those is `^sk-`, which
    // matches every genuine OpenAI key. Using it would have silently
    // overwritten a working one.
    assert.equal(isRealValue('sk-proj-a-genuine-key', 'MODEL_API_KEY_OPENAI', example), true)
  })

  test('an empty or whitespace value is never real', () => {
    assert.equal(isRealValue('', 'X', ''), false)
    assert.equal(isRealValue('   ', 'X', ''), false)
    assert.equal(isRealValue(null, 'X', ''), false)
  })
})

describe('a key on its own is not model access', () => {
  test('every answer names a model served by the supplier it chose', () => {
    // Without this the engine went on calling whatever DEFAULT_MODEL
    // already named, so choosing Anthropic wrote an Anthropic key and
    // still asked OpenAI for gpt-5.4-mini. Validating a provider's model
    // list proves the key works; it does not make the engine use it.
    // OttoCloud's last-resort model must be OttoCloud's, and every other
    // supplier picks from its own key's list, named with its own prefix.
    for (const p of numberedProviders()) {
      if (p.fallbackModel) assert.ok(p.fallbackModel.startsWith(`${p.id}:`), `${p.id} falls back to ${p.fallbackModel}`)
      else assert.equal(suggestModel({ provider: p, check: { state: 'ok', count: 1, ids: ['m'], pricedIds: ['m'] } }).needsPick, true, p.id)
    }
  })

  test('the model setting is the one the engine actually reads', () => {
    assert.equal(MODEL_SETTING, 'DEFAULT_MODEL')
  })
})
