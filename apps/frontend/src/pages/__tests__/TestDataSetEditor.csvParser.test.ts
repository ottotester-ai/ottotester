/**
 * The CSV upload's reader loads even when a global AMD loader is on
 * the page. The Tests page's code editor leaves one behind, and
 * papaparse then registers itself with that loader instead of
 * exporting, so the import came back with no `parse`.
 *
 * This file must be the first to load papaparse in its worker: the
 * module loads once, so the global loader has to be in place before
 * that first load to reproduce the failure.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { loadCsvParser } from '../TestDataSetEditor'

type GlobalWithDefine = { define?: ((deps: unknown, factory: unknown) => void) & { amd?: unknown } }
const g = globalThis as GlobalWithDefine

const FIVE_ROWS = [
  'firstName,lastName',
  'Ada,Lovelace',
  'Grace,Hopper',
  'Alan,Turing',
  'Katherine,Johnson',
  'Edsger,Dijkstra',
].join('\n')

afterEach(() => {
  delete g.define
})

describe('loadCsvParser', () => {
  it('returns a working reader while a global AMD loader is on the page, and puts the loader back', async () => {
    const handedToLoader: unknown[] = []
    const amd = { jQuery: true }
    g.define = Object.assign(
      (_deps: unknown, factory: unknown) => {
        handedToLoader.push(factory)
      },
      { amd },
    )

    const Papa = await loadCsvParser()
    const result = Papa.parse<Record<string, string>>(FIVE_ROWS, {
      header: true,
      skipEmptyLines: true,
    })

    expect(result.meta.fields).toEqual(['firstName', 'lastName'])
    expect(result.data).toHaveLength(5)
    expect(result.data[0]).toEqual({ firstName: 'Ada', lastName: 'Lovelace' })
    expect(handedToLoader).toHaveLength(0)
    expect(g.define.amd).toBe(amd)
  })

  it('returns the same reader on a later call with no loader present', async () => {
    const first = await loadCsvParser()
    const again = await loadCsvParser()
    expect(again).toBe(first)
    expect(typeof again.parse).toBe('function')
  })
})
