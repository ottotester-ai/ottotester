/**
 * freshValue — unit tests.
 *
 * Proves the two guarantees the feature rides on:
 *   1. SHAPE-PRESERVING freshening — an email stays a valid email, a
 *      number stays a number, a username stays a username. (Naive
 *      suffixing would break the signup / email / account cases this
 *      feature exists for.)
 *   2. DETERMINISM — same (seed, type, token) → same output, and the
 *      token derivation is a pure function of its inputs. This is what
 *      makes freshening reproducible within a run + across a retry with
 *      no stored state.
 */
import { describe, it, expect } from 'vitest'
import { freshenValue, splitEmail, deriveFreshToken, isFreshenableType, FRESHENABLE_COLUMN_TYPES, explorationValues, withExplorationValues } from '@server/application/runs/freshValue.js'
import { inferColumnType } from '@server/application/agents/testDataAutoCreate.js'
import { parameterizePlannedValues } from '@server/application/scriptProcessing/parameterizePlannedValues.js'

describe('freshenValue', () => {
  const TOK = 'a1f3'

  describe('string', () => {
    it('suffixes the seed, keeping it recognizable', () => {
      expect(freshenValue('testuser123', 'string', TOK)).toBe('testuser123-a1f3')
    })

    it('synthesizes a value when the seed is empty', () => {
      expect(freshenValue('', 'string', TOK)).toBe('val-a1f3')
    })

    it('email-shaped seed → plus-addressed local part, domain preserved (still valid)', () => {
      const out = freshenValue('qa@acme.io', 'string', TOK)
      expect(out).toBe('qa+a1f3@acme.io')
      expect(out).toMatch(/^[^@\s]+@[^@\s]+\.[^@\s]+$/) // still a valid email shape
    })

    it('non-email string containing an @-like fragment but no domain dot is treated as plain', () => {
      expect(freshenValue('handle@local', 'string', TOK)).toBe('handle@local-a1f3')
    })
  })

  describe('number', () => {
    it('appends token digits to an integer seed, staying numeric', () => {
      const out = freshenValue('1000', 'number', TOK)
      expect(out).toMatch(/^1000\d+$/)
      expect(Number.isFinite(Number(out))).toBe(true)
    })

    it('non-integer seed → digits alone, still a number', () => {
      const out = freshenValue('', 'number', TOK)
      expect(Number.isFinite(Number(out))).toBe(true)
    })
  })

  describe('non-freshenable types', () => {
    it('leaves boolean and date seeds unchanged', () => {
      expect(freshenValue('true', 'boolean', TOK)).toBe('true')
      expect(freshenValue('2026-01-01', 'date', TOK)).toBe('2026-01-01')
    })
  })

  it('is deterministic for a fixed (seed, type, token)', () => {
    expect(freshenValue('testuser123', 'string', TOK)).toBe(freshenValue('testuser123', 'string', TOK))
  })

  it('different tokens produce different values', () => {
    expect(freshenValue('testuser123', 'string', 'a1f3')).not.toBe(freshenValue('testuser123', 'string', 'b2c7'))
  })

  it('sanitizes odd token characters so the output never gains illegal chars', () => {
    // spaces / punctuation in a token are stripped, never surfaced.
    expect(freshenValue('user', 'string', 'A B|c!')).toBe('user-abc')
  })
})

describe('isFreshenableType', () => {
  it('accepts only the types the freshener actually transforms', () => {
    expect(isFreshenableType('string')).toBe(true)
    expect(isFreshenableType('number')).toBe(true)
    expect(isFreshenableType('boolean')).toBe(false)
    expect(isFreshenableType('date')).toBe(false)
    expect(isFreshenableType('file')).toBe(false)
  })

  it('the exported list is exactly string + number', () => {
    expect([...FRESHENABLE_COLUMN_TYPES].sort()).toEqual(['number', 'string'])
  })
})

describe('deriveFreshToken', () => {
  it('is a pure function of its inputs (same parts → same token)', () => {
    expect(deriveFreshToken(['run-1', 'col-1', 'row-1'])).toBe(deriveFreshToken(['run-1', 'col-1', 'row-1']))
  })

  it('different run / column / row inputs yield different tokens', () => {
    const base = deriveFreshToken(['run-1', 'col-1', 'row-1'])
    expect(deriveFreshToken(['run-2', 'col-1', 'row-1'])).not.toBe(base) // different run
    expect(deriveFreshToken(['run-1', 'col-2', 'row-1'])).not.toBe(base) // different column
    expect(deriveFreshToken(['run-1', 'col-1', 'row-2'])).not.toBe(base) // different row
  })

  it('produces a short, lowercase-alphanumeric slug (no raw UUID leak)', () => {
    expect(deriveFreshToken(['70be4826-c629-4d9c-873a-c2e013ca5584', 'col', 'row'])).toMatch(/^[a-z0-9]{1,6}$/)
  })
})

describe('explorationValues', () => {
  const fields = [
    { key: 'teamName', value: 'QA Pool Alpha', source: 'fill', freshPerRun: true },
    { key: 'renamedTeamName', value: 'QA Pool Beta', source: 'fill', freshPerRun: true },
    { key: 'searchTerm', value: 'Pool', source: 'fill' },
    { key: 'shownName', value: 'QA Pool Beta', source: 'assertion', freshPerRun: true },
    { key: 'logo', source: 'fill', kind: 'file', freshPerRun: true },
  ]

  it('gives each flagged typed-in field a value made from its starting value, never the value itself', () => {
    const v = explorationValues(fields, null, ['run-1', 'tc-1'])
    expect([...v.keys()]).toEqual(['teamName', 'renamedTeamName'])
    expect(v.get('teamName')).toMatch(/^QA Pool Alpha-[a-z0-9]{1,6}$/)
    expect(v.get('renamedTeamName')).toMatch(/^QA Pool Beta-[a-z0-9]{1,6}$/)
  })

  it('changes from one writing attempt to the next', () => {
    const first = explorationValues(fields, null, ['run-1', 'tc-1'])
    const next = explorationValues(fields, null, ['run-2', 'tc-1'])
    expect(next.get('teamName')).not.toBe(first.get('teamName'))
  })

  it("follows the test's data columns when it has them, so a flag turned on or off by hand counts", () => {
    const columns = new Map([
      ['teamName', { freshPerRun: false, type: 'string' as const }],
      ['renamedTeamName', { freshPerRun: true, type: 'string' as const }],
      ['searchTerm', { freshPerRun: true, type: 'string' as const }],
    ])
    expect([...explorationValues(fields, columns, ['run-1', 'tc-1']).keys()]).toEqual(['renamedTeamName', 'searchTerm'])
  })

  it('keeps an email an email', () => {
    const v = explorationValues([{ key: 'email', value: 'qa@acme.io', source: 'fill', freshPerRun: true }], null, ['run-1', 'tc-1'])
    expect(v.get('email')).toMatch(/^qa\+[a-z0-9]+@acme\.io$/)
  })
})

describe('explorationValues without a data set yet', () => {
  it('uses the type provisioning will give the column, so a number stays a number', () => {
    const v = explorationValues(
      [{ key: 'accountId', value: '1000', source: 'fill', freshPerRun: true }],
      null,
      ['run-1', 'tc-1'],
      inferColumnType,
    )
    expect(v.get('accountId')).toMatch(/^1000\d+$/)
  })
})

describe('withExplorationValues', () => {
  const fields = [
    { key: 'teamName', value: 'QA Pool Alpha', source: 'fill' as const },
    { key: 'searchTerm', value: 'Pool', source: 'fill' as const },
  ]

  it('adds one entry per exploration value, under the same field name', () => {
    expect(withExplorationValues(fields, new Map([['teamName', 'QA Pool Alpha-k3x9']]))).toEqual([
      ...fields,
      { key: 'teamName', value: 'QA Pool Alpha-k3x9', source: 'fill' },
    ])
  })

  it('leaves the fields alone when there are no exploration values', () => {
    expect(withExplorationValues(fields, new Map())).toBe(fields)
    expect(withExplorationValues(undefined, new Map([['teamName', 'x']]))).toBeUndefined()
  })

  it('lets the script rewriter swap an exploration value left in the script for data.<key>', () => {
    const spec = [
      "const data = await readData('tc-1')",
      "await page.getByLabel('Name').fill('QA Pool Alpha-k3x9')",
    ].join('\n')
    const out = parameterizePlannedValues(spec, withExplorationValues(fields, new Map([['teamName', 'QA Pool Alpha-k3x9']])))
    expect(out).toContain('.fill(data.teamName)')
  })
})

describe('splitEmail', () => {
  /** The regex it replaces, for comparison. */
  const EMAIL_RE = /^([^@\s]+)@([^@\s]+\.[^@\s]+)$/

  it('agrees with the old email pattern', () => {
    const seeds = [
      'user@example.com', 'a@b.c', 'first.last@sub.example.co.uk', 'user+tag@example.com',
      'user@example', 'user@.com', 'user@com.', 'user@.', '@example.com', 'user@', 'user',
      'a@b@c.com', 'us er@example.com', 'user@exa mple.com', 'user@ex..com', 'user@..', 'user@a..',
      'user@.a.', ' user@example.com', 'user@example.com\n', '', '@', '.@.', 'x@y.z.',
    ]
    for (const seed of seeds) {
      const m = seed.match(EMAIL_RE)
      expect(splitEmail(seed), seed).toEqual(m ? [m[1], m[2]] : null)
    }
  })

  it('handles a long seed quickly', () => {
    const seed = `a@${'.'.repeat(20_000)}`
    const started = Date.now()
    expect(splitEmail(seed)).toEqual(['a', '.'.repeat(20_000)])
    expect(splitEmail(`${seed}@`)).toBeNull()
    expect(Date.now() - started).toBeLessThan(100)
  })
})
