/**
 * Whether an install sends measurements, and why.
 *
 * The reason matters as much as the answer. An operator who tried to
 * turn telemetry off and did not manage it must not be left sending, and
 * must be told, which is the one case this file exists for.
 */
import { describe, it, expect } from 'vitest'
import {
  TELEMETRY_SETTING,
  describeTelemetry,
  resolveTelemetry,
} from '../enabled.js'

describe('with nothing set', () => {
  it('is on, because contributing is the default', () => {
    const s = resolveTelemetry({})
    expect(s.enabled).toBe(true)
    expect(s.reason).toBe('default')
  })

  it('says what it sends and how to stop, without anyone opening a file', () => {
    const line = describeTelemetry(resolveTelemetry({}))
    expect(line).toContain('ON')
    expect(line).toContain(TELEMETRY_SETTING)
    // The two claims an operator most needs: what leaves, and the off switch.
    expect(line).toMatch(/no prompts/i)
    expect(line).toMatch(/false/)
    // Both claim more than is true: each record carries an id, and an
    // install that uses OttoCloud for models is not anonymous.
    expect(line).not.toMatch(/anonymous|identifier/i)
  })
})

describe('when it is set', () => {
  it('is on for true and 1, however they are typed', () => {
    for (const v of ['true', 'TRUE', ' true ', '1']) {
      expect(resolveTelemetry({ [TELEMETRY_SETTING]: v }).enabled).toBe(true)
    }
  })

  it('is off for anything else, including a malformed value', () => {
    // Same asymmetric rule as AUDITOR_ENABLED: a value we do not
    // recognize means off. Here that is also the private direction.
    for (const v of ['false', '0', 'no', 'off', 'ture', 'yes']) {
      expect(resolveTelemetry({ [TELEMETRY_SETTING]: v }).enabled).toBe(false)
    }
  })
})

describe('a blank value, which no operator ever typed', () => {
  it('is read as unset, not as off', () => {
    // The bug Codex caught in review. A commented line in `.env.example`
    // reaches a deployed container as `KEY=`, because our hosted servers'
    // settings declare it as a Terraform variable defaulting to "",
    // Secrets Manager stores that, and the rendered env file writes the
    // bare key. Read as a choice, it turned telemetry off on every hosted
    // install while every test passed.
    for (const v of ['', '   ', '	']) {
      const s = resolveTelemetry({ [TELEMETRY_SETTING]: v })
      expect(s.enabled).toBe(true)
      expect(s.reason).toBe('default')
    }
  })

  it('still lets a near-miss name turn it off', () => {
    // A blank falls through to the same guard an absent setting does,
    // so an operator who reached for the wrong name is still heard.
    const s = resolveTelemetry({ [TELEMETRY_SETTING]: '', DISABLE_TELEMETRY: '1' })
    expect(s.enabled).toBe(false)
    expect(s.reason).toBe('near-miss-name')
  })

  it('is still off when somebody writes an actual value', () => {
    // The fix is about blanks only. A real value, however odd, is still
    // a choice and still fails closed.
    expect(resolveTelemetry({ [TELEMETRY_SETTING]: 'false' }).enabled).toBe(false)
    expect(resolveTelemetry({ [TELEMETRY_SETTING]: 'nope' }).enabled).toBe(false)
  })
})

describe('a name somebody plainly meant as the setting', () => {
  it('stops sending rather than carrying on', () => {
    // The failure this file exists to prevent. Somebody writing
    // TELEMETRY_ENABLE=false has asked to stop; the real setting is
    // unset; the ordinary rule would keep sending. That is the one
    // outcome nobody would forgive.
    const s = resolveTelemetry({ TELEMETRY_ENABLE: 'false' })
    expect(s.enabled).toBe(false)
    expect(s.reason).toBe('near-miss-name')
    expect(s.misspelled).toBe('TELEMETRY_ENABLE')
  })

  it('covers the names somebody would actually reach for', () => {
    for (const n of [
      'TELEMETRY',
      'TELEMETRY_ENABLE',
      'TELEMETRY_DISABLED',
      'TELEMETRY_DISABLE',
      'TELEMETRY_OPT_OUT',
      'TELEMETRY_OPTOUT',
      'DISABLE_TELEMETRY',
      'OTTOTESTER_TELEMETRY',
    ]) {
      expect(resolveTelemetry({ [n]: 'anything' }).enabled).toBe(false)
    }
  })

  it('stops even when the near-miss says something that looks like on', () => {
    // The value is not read, because we cannot know which sense they
    // meant it in. That they were reaching for the setting at all is
    // the signal.
    expect(resolveTelemetry({ TELEMETRY: 'true' }).enabled).toBe(false)
  })

  it('tells them the name that works, and that they got what they wanted', () => {
    const line = describeTelemetry(resolveTelemetry({ DISABLE_TELEMETRY: '1' }))
    expect(line).toContain('OFF')
    expect(line).toContain('DISABLE_TELEMETRY')
    expect(line).toContain(TELEMETRY_SETTING)
  })

  it('defers to the real setting when both are present', () => {
    // Somebody who set both has said what they mean with the name that
    // works. Refusing to honor it would be second-guessing a person who
    // was explicit.
    const s = resolveTelemetry({ [TELEMETRY_SETTING]: 'true', TELEMETRY_ENABLE: 'false' })
    expect(s.enabled).toBe(true)
    expect(s.reason).toBe('set-on')
  })
})
