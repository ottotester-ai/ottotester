/**
 * Cost-category bands.
 *
 * Locks three load-bearing properties: buckets are assigned by rank
 * (not by where a price sits in the range), the shape is thirds plus a
 * priciest TENTH rather than even quarters, and `_unpriced` placeholders get
 * no category at all.
 *
 * The shape matters because "Premium" is a claim. Under even quartiles it ran
 * from $31 to $1,950 per 1M blended, so a mid-priced model and the most
 * expensive model on the market wore the same label.
 */
import { describe, it, expect } from 'vitest'
import {
  deriveCostCategories,
  type CostCategoryInputRow,
} from '@server/infrastructure/bi/costCategory.js'

function row(namePattern: string, input: number, output: number, unpriced = false): CostCategoryInputRow {
  return { namePattern, inputCentsPer1M: input, outputCentsPer1M: output, _unpriced: unpriced }
}

/** `n` priced models, each strictly pricier than the last, named so that
 * blend order and name order agree. */
function ladder(n: number): CostCategoryInputRow[] {
  return Array.from({ length: n }, (_, i) => row(`m:${String(i).padStart(3, '0')}`, 100 + i, 0))
}

function tally(cats: Map<string, string>): Record<string, number> {
  // Free appears only when a catalog has free models, so the band-shape
  // tests below keep comparing the four paid bands alone.
  const counts: Record<string, number> = { low: 0, medium: 0, high: 0, premium: 0 }
  for (const c of cats.values()) counts[c] = (counts[c] ?? 0) + 1
  return counts
}

describe('deriveCostCategories — band shape', () => {
  it('gives Low, Medium and High a third each and Premium the priciest tenth', () => {
    expect(tally(deriveCostCategories(ladder(100)))).toEqual({
      low: 30, medium: 30, high: 30, premium: 10,
    })
  })

  it('puts the priciest model in Premium and the cheapest in Low', () => {
    const cats = deriveCostCategories(ladder(100))
    expect(cats.get('m:099')).toBe('premium')
    expect(cats.get('m:000')).toBe('low')
  })

  it('no longer calls the top quarter Premium', () => {
    // The regression guard for the reshape. Under the old even quartiles a
    // model at the 80th percentile was Premium; it is High now, and a band
    // that swept in a quarter of the catalog is what made the word useless.
    const cats = deriveCostCategories(ladder(100))
    expect(cats.get('m:080')).toBe('high')
    expect(tally(cats).premium).toBeLessThan(25)
  })

  it('assigns by RANK, not by where a price falls in the range', () => {
    // A tight cluster plus one huge outlier. Splitting the value range would
    // dump nine models into Low and one into Premium; splitting by rank keeps
    // the bands proportional to the catalog.
    const rows = [...ladder(9), row('m:outlier', 100_000, 0)]
    expect(tally(deriveCostCategories(rows))).toEqual({
      low: 3, medium: 3, high: 3, premium: 1,
    })
  })

  it('is deterministic regardless of input order (ties broken by namePattern)', () => {
    const a = deriveCostCategories([row('p:z', 100, 0), row('p:a', 100, 0), row('p:m', 500, 0), row('p:n', 900, 0)])
    const b = deriveCostCategories([row('p:a', 100, 0), row('p:n', 900, 0), row('p:z', 100, 0), row('p:m', 500, 0)])
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort())
    // p:a sorts before the equal-blend p:z, so it takes the lower bucket.
    expect(a.get('p:a')).toBe('low')
  })
})

describe('deriveCostCategories — the small-catalog boundary', () => {
  // Premium needs some model at or above the 90th percentile of rank, i.e.
  // `i / n >= 0.90` with `i <= n - 1`, which is only possible from 10 models
  // up. The boundary is exact, so these assert it exactly rather than
  // approximately.
  it('has no Premium band at 9 priced models', () => {
    const counts = tally(deriveCostCategories(ladder(9)))
    expect(counts.premium).toBe(0)
    // The other three still split the catalog — an empty Premium must not
    // swallow the rest of the shape.
    expect(counts).toEqual({ low: 3, medium: 3, high: 3, premium: 0 })
  })

  it('has exactly one Premium model at 10', () => {
    expect(tally(deriveCostCategories(ladder(10))).premium).toBe(1)
  })

  it('leaves a very small catalog labeled, just never flagship', () => {
    // Three models is a fresh install before the first pricing refresh. Each
    // still gets a band; none is called Premium, because one of three models
    // is not "the priciest tenth" of anything.
    const cats = deriveCostCategories(ladder(3))
    expect(cats.size).toBe(3)
    expect([...cats.values()]).not.toContain('premium')
  })
})

describe('deriveCostCategories — unpriced rows', () => {
  it('excludes unpriced rows — they get no category', () => {
    const cats = deriveCostCategories([...ladder(10), row('p:un', 0, 0, true)])
    expect(cats.has('p:un')).toBe(false)
    expect(cats.size).toBe(10)
  })

  it('does not let unpriced rows shift anyone else\'s band', () => {
    // They are filtered before ranking, so the denominator excludes them. If
    // they counted, adding placeholders would silently re-label real models.
    const without = deriveCostCategories(ladder(10))
    const withPlaceholders = deriveCostCategories([
      ...ladder(10),
      row('p:un1', 0, 0, true),
      row('p:un2', 999_999, 0, true),
    ])
    for (const [name, band] of without) {
      expect(withPlaceholders.get(name), name).toBe(band)
    }
  })

  it('returns an empty map when there are no priced rows', () => {
    expect(deriveCostCategories([row('p:un', 0, 0, true)]).size).toBe(0)
    expect(deriveCostCategories([]).size).toBe(0)
  })
})

describe('deriveCostCategories — free models', () => {
  it('marks a model at $0 for input and output as free', () => {
    const cats = deriveCostCategories([...ladder(10), row('f:zero', 0, 0)])
    expect(cats.get('f:zero')).toBe('free')
  })

  it('ranks a model at $0 for only one side with the paid models', () => {
    // An embedding's output is free; that does not make the model free.
    const cats = deriveCostCategories([...ladder(10), row('f:in-only', 0, 50), row('f:out-only', 50, 0)])
    expect(cats.get('f:in-only')).not.toBe('free')
    expect(cats.get('f:out-only')).not.toBe('free')
  })

  it('leaves the paid bands exactly as if the free models were not there', () => {
    // Ranked with the rest, a run of $0 models would fill the bottom of Low and
    // push paid models up a band.
    const without = deriveCostCategories(ladder(20))
    const withFree = deriveCostCategories([
      ...ladder(20),
      row('f:a', 0, 0),
      row('f:b', 0, 0),
      row('f:c', 0, 0),
      row('f:d', 0, 0),
    ])
    for (const [name, band] of without) {
      expect(withFree.get(name), name).toBe(band)
    }
    expect(tally(withFree)).toEqual({ ...tally(without), free: 4 })
  })

  it('never calls an unpriced row free, though its placeholder rates are $0', () => {
    const cats = deriveCostCategories([...ladder(10), row('p:un', 0, 0, true)])
    expect(cats.has('p:un')).toBe(false)
  })

  it('handles a catalog of only free models', () => {
    const cats = deriveCostCategories([row('f:a', 0, 0), row('f:b', 0, 0)])
    expect([...cats.values()]).toEqual(['free', 'free'])
  })
})
