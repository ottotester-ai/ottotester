/**
 * The upload routes' filename cleaner (`sanitizeFilename` in
 * applications.ts and testDataSets.ts, two copies of the same helper).
 * It keeps the part after the last `/` or `\`, drops control characters
 * and caps the name at 200 characters. Taking the last part is done
 * without a regex, so a very long name is handled in time in step with
 * its length. The routes pull in the whole server, so this runs each
 * file's own function body rather than importing the route.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, resolve } from 'path'

const here = dirname(fileURLToPath(import.meta.url))

/** The body of `function sanitizeFilename(raw: string): string { ... }`
 * in a route file, as a callable function. */
function cleanerFrom(file: string): (raw: string) => string {
  const source = readFileSync(resolve(here, '..', file), 'utf-8')
  const head = 'function sanitizeFilename(raw: string): string {'
  const from = source.indexOf(head)
  expect(from).toBeGreaterThan(-1)
  const body = source.slice(from + head.length, source.indexOf('\n}\n', from))
  return new Function('raw', body) as (raw: string) => string
}

/** What the old regex version did, for comparison. */
const before = (raw: string) => raw.replace(/.*[\\/]/, '').replace(/[\x00-\x1F\x7F]+/g, '').slice(0, 200)

describe.each(['applications.ts', 'testDataSets.ts'])('the upload filename cleaner in %s', (file) => {
  const clean = cleanerFrom(file)

  it('keeps the part after the last slash of either kind', () => {
    expect(clean('/path/to/file.txt')).toBe('file.txt')
    expect(clean('C:\\foo\\bar.docx')).toBe('bar.docx')
    expect(clean('a/b\\c.pdf')).toBe('c.pdf')
    expect(clean('a\\b/c.pdf')).toBe('c.pdf')
    expect(clean('plain.pdf')).toBe('plain.pdf')
    expect(clean('folder/')).toBe('')
  })

  it('drops control characters and caps the length, as before', () => {
    for (const name of ['re\u0000port\u001f.pdf', 'x'.repeat(300), 'dir/\u007fname.csv', '../../etc/passwd', 'naïve résumé.docx', '']) {
      expect(clean(name)).toBe(before(name))
    }
  })

  it('handles a very long name with no slash quickly', () => {
    const name = 'a'.repeat(20_000)
    const started = Date.now()
    expect(clean(name)).toBe('a'.repeat(200))
    expect(Date.now() - started).toBeLessThan(100)
  })
})
