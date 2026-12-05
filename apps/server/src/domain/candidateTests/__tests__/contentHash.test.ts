/**
 * `computeCandidateContentHash` tests.
 *
 * The dedup invariant inside `upsertProposedCandidates` depends on
 * hashes being:
 *
 *   1. **Stable**: the same logical candidate hashes to the same
 *      value across re-extractions, regardless of whitespace runs,
 *      property-order differences in the raw LLM output, or
 *      optional-field omission shape.
 *   2. **Sensitive**: a meaningful content change (different name,
 *      different step body, different number of steps) hashes to a
 *      different value.
 *
 * Without (1), every re-extraction would write duplicate candidates.
 * Without (2), a real content edit could silently collide with a
 * previously-stored candidate. Both failure modes are silent at the
 * write layer (the upsert just skips the supposed-duplicate) and
 * would show up in the user-facing Candidates list as either
 * persistent duplicates or missing edits — equally bad. Pinning the
 * hash contract here gives the regression a hard test surface.
 */
import { describe, it, expect } from 'vitest'
import { computeCandidateContentHash } from '../candidateTestRepository.js'
import type { CandidateTestStep } from '@server/db/models/CandidateTest.js'

describe('computeCandidateContentHash — stability', () => {
  it('identical inputs yield identical hashes', () => {
    const input = {
      name: 'User logs in with valid credentials',
      description: 'Verifies that a known-good username/password lands the user on the dashboard',
      steps: [{ perform: 'Submit the login form', expect: [{ kind: 'freeform' as const, description: 'URL changes to /dashboard' }] }],
    }
    expect(computeCandidateContentHash(input)).toBe(computeCandidateContentHash(input))
  })

  it('is insensitive to leading / trailing whitespace on name + description', () => {
    const a = computeCandidateContentHash({
      name: 'Login with MFA',
      description: 'MFA prompt appears after correct password',
    })
    const b = computeCandidateContentHash({
      name: '  Login with MFA   ',
      description: '\tMFA prompt appears after correct password\n',
    })
    expect(a).toBe(b)
  })

  it('is insensitive to whitespace inside step perform / expect descriptions', () => {
    const steps: CandidateTestStep[] = [
      { perform: '  Click  Login', expect: [{ kind: 'freeform', description: '  Prompt appears  ' }] },
    ]
    const stepsClean: CandidateTestStep[] = [
      { perform: 'Click  Login', expect: [{ kind: 'freeform', description: 'Prompt appears' }] },
    ]
    expect(
      computeCandidateContentHash({ name: 'n', description: 'd', steps }),
    ).toBe(
      computeCandidateContentHash({ name: 'n', description: 'd', steps: stepsClean }),
    )
  })

  it('omits-undefined steps and explicit-empty steps hash the same', () => {
    // The LLM might emit `steps: []` (empty array) for "no steps
    // captured" or omit `steps` entirely. Both shapes mean the
    // same thing for dedup purposes.
    expect(
      computeCandidateContentHash({ name: 'n', description: 'd' }),
    ).toBe(
      computeCandidateContentHash({ name: 'n', description: 'd', steps: [] }),
    )
  })
})

describe('computeCandidateContentHash — sensitivity', () => {
  it('different name yields different hash', () => {
    const a = computeCandidateContentHash({ name: 'A', description: 'd' })
    const b = computeCandidateContentHash({ name: 'B', description: 'd' })
    expect(a).not.toBe(b)
  })

  it('different description yields different hash', () => {
    const a = computeCandidateContentHash({ name: 'n', description: 'a' })
    const b = computeCandidateContentHash({ name: 'n', description: 'b' })
    expect(a).not.toBe(b)
  })

  it('extra step yields different hash', () => {
    const a = computeCandidateContentHash({
      name: 'n',
      description: 'd',
      steps: [{ perform: 'one', expect: [{ kind: 'freeform', description: 'ok' }] }],
    })
    const b = computeCandidateContentHash({
      name: 'n',
      description: 'd',
      steps: [
        { perform: 'one', expect: [{ kind: 'freeform', description: 'ok' }] },
        { perform: 'two', expect: [{ kind: 'freeform', description: 'ok' }] },
      ],
    })
    expect(a).not.toBe(b)
  })

  it('different step body (same number of steps) yields different hash', () => {
    const a = computeCandidateContentHash({
      name: 'n', description: 'd',
      steps: [{ perform: 'click A', expect: [{ kind: 'freeform', description: 'ok' }] }],
    })
    const b = computeCandidateContentHash({
      name: 'n', description: 'd',
      steps: [{ perform: 'click B', expect: [{ kind: 'freeform', description: 'ok' }] }],
    })
    expect(a).not.toBe(b)
  })

  it('different number of expects on the same step yields different hash', () => {
    const a = computeCandidateContentHash({
      name: 'n', description: 'd',
      steps: [{ perform: 'p', expect: [{ kind: 'freeform', description: 'one' }] }],
    })
    const b = computeCandidateContentHash({
      name: 'n', description: 'd',
      steps: [{
        perform: 'p',
        expect: [
          { kind: 'freeform', description: 'one' },
          { kind: 'freeform', description: 'two' },
        ],
      }],
    })
    expect(a).not.toBe(b)
  })
})

describe('computeCandidateContentHash — format', () => {
  it('returns a 64-char hex string (SHA-256)', () => {
    const hash = computeCandidateContentHash({ name: 'n', description: 'd' })
    expect(hash).toMatch(/^[a-f0-9]{64}$/)
  })
})
