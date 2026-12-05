/**
 * The installer wizard's step-and-back state machine.
 *
 * The transitions the acceptance criteria pin, tested where they live — pure
 * functions in `wizard-machine.mjs`, so this runs under the same `node --test`
 * as the rest of the installer tests, with no transform for the Ink component.
 * The component is a thin renderer over these; getting these right is what
 * makes Back safe and a bad key recoverable.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  firstPhase,
  backTarget,
  phaseAfterPick,
  decideAfterCheck,
  decideAfterSuggest,
  phaseAfterProvider,
  answerAtConfirmEmail,
  decideAfterRecheck,
} from '../installer/wizard-machine.mjs'

describe('the order of the questions', () => {
  test('the provider menu comes first', () => {
    assert.equal(firstPhase(), 'provider')
  })

  test('once the provider settings are ready, the wizard is done, with no question about sharing', () => {
    assert.equal(phaseAfterProvider(), 'done')
  })
})

describe('where Back may go', () => {
  test('the key prompt and the model list go back to the provider menu', () => {
    assert.equal(backTarget('key'), 'provider')
    assert.equal(backTarget('model'), 'provider')
  })

  test('nowhere else does — checking is mid-flight, the rest is committed', () => {
    // The wizard's phases, now that preflight lives in the bootstrap:
    // loading (reading config), then provider/replace/key/checking/done.
    for (const phase of ['loading', 'provider', 'replace', 'checking', 'done']) {
      assert.equal(backTarget(phase), null, `${phase} must not offer Back`)
    }
  })
})

describe('where picking a provider leads', () => {
  test('a provider that already has a real key asks before overwriting it', () => {
    assert.equal(phaseAfterPick(true), 'replace')
  })

  test('a provider with no real key goes straight to the key prompt', () => {
    assert.equal(phaseAfterPick(false), 'key')
  })
})

describe('where proving the key leads', () => {
  test('a rejected key goes back to the key step, named as rejected', () => {
    assert.deepEqual(decideAfterCheck({ check: { state: 'rejected' } }), { phase: 'key', reason: 'rejected' })
  })

  test('an unreachable provider goes back to the key step', () => {
    assert.deepEqual(decideAfterCheck({ check: { state: 'unreachable', detail: 'x' } }), {
      phase: 'key',
      reason: 'unreachable',
    })
  })

  test('a working key proceeds to choosing the model', () => {
    assert.deepEqual(decideAfterCheck({ check: { state: 'ok', count: 3, ids: ['a'] } }), { phase: 'suggest' })
  })

  test('an unpaid-but-real account still proceeds — setup is not wrong', () => {
    assert.deepEqual(decideAfterCheck({ check: { state: 'unpaid' } }), { phase: 'suggest' })
  })

  test('a working key on an account with no confirmed email pauses to say so', () => {
    assert.deepEqual(decideAfterCheck({ check: { state: 'ok', count: 3, ids: ['a'], unverified: true } }), {
      phase: 'confirm-email',
    })
  })
})

describe('the pause for an unconfirmed email', () => {
  test('Enter checks again, s skips, and any other key waits', () => {
    assert.equal(answerAtConfirmEmail('', { return: true }), 'recheck')
    assert.equal(answerAtConfirmEmail('s', {}), 'skip')
    assert.equal(answerAtConfirmEmail('S', {}), 'skip')
    for (const stray of ['y', 'n', ' ', 'x']) assert.equal(answerAtConfirmEmail(stray, {}), null, stray)
  })

  test('a confirmed email goes on to the model; a still-unconfirmed one stays, saying so', () => {
    assert.deepEqual(decideAfterRecheck(undefined), { phase: 'suggest' })
    assert.deepEqual(decideAfterRecheck('no_balance'), { phase: 'suggest' })
    assert.deepEqual(decideAfterRecheck('unverified'), { phase: 'confirm-email', still: true })
  })
})

describe('where the model suggestion leads', () => {
  test('a model to use goes to the write', () => {
    assert.deepEqual(decideAfterSuggest({ model: 'openai:gpt-5.6-luna', source: 'shipped' }), { phase: 'write' })
  })

  test('no suggestion the key offers asks the person to pick', () => {
    assert.deepEqual(decideAfterSuggest({ needsPick: true, ids: ['x'] }), { phase: 'model' })
  })

  test('an empty or unreadable list goes back to the key step, and writes nothing', () => {
    assert.deepEqual(decideAfterSuggest({ noList: true }), { phase: 'key', reason: 'no-models' })
  })
})
