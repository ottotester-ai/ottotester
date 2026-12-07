/**
 * The shared filename cleaner (`routes/uploadFilename.ts`) the upload
 * routes and the add-link route use. It gives the same result the old
 * regex version did, line breaks included, and handles a long name in
 * time in step with its length.
 */
import { describe, it, expect } from 'vitest'
import { sanitizeFilename } from '../uploadFilename.js'

/** The regex version it replaces, for comparison. */
// eslint-disable-next-line no-control-regex
const before = (raw: string) => raw.replace(/.*[\\/]/, '').replace(/[\x00-\x1F\x7F]+/g, '').slice(0, 200)

describe('sanitizeFilename', () => {
  it('keeps the part after the last slash of either kind', () => {
    expect(sanitizeFilename('/path/to/file.txt')).toBe('file.txt')
    expect(sanitizeFilename('C:\\foo\\bar.docx')).toBe('bar.docx')
    expect(sanitizeFilename('a/b\\c.pdf')).toBe('c.pdf')
    expect(sanitizeFilename('plain.pdf')).toBe('plain.pdf')
    expect(sanitizeFilename('folder/')).toBe('')
  })

  it('drops a path from one line only, as before: a web page title with a line break keeps its first part', () => {
    expect(sanitizeFilename('Guide\nSetup / Troubleshooting')).toBe('Guide Troubleshooting')
    expect(sanitizeFilename('a/b\nc/d')).toBe('bc/d')
    expect(sanitizeFilename('one\r\ntwo/three')).toBe('onethree')
  })

  it('gives the same result as the old regex version', () => {
    const named = [
      're\u0000port\u001f.pdf', 'x'.repeat(300), 'dir/\u007fname.csv', '../../etc/passwd', 'naïve résumé.docx', '',
      'Guide\nSetup / Troubleshooting', 'a\u2028b/c', 'a\u2029b\\c', '\n/\n', '/\n/', 'x\r/y\nz/w', '//', '\\',
    ]
    for (const name of named) expect(sanitizeFilename(name), JSON.stringify(name)).toBe(before(name))
    // And on random names built from the characters that matter.
    const chars = ['a', 'b', '/', '\\', '\n', '\r', '\u2028', ' ', '.', '\u0001']
    let seed = 7
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31)
    for (let n = 0; n < 2000; n++) {
      const name = Array.from({ length: next() % 12 }, () => chars[next() % chars.length]).join('')
      expect(sanitizeFilename(name), JSON.stringify(name)).toBe(before(name))
    }
  })

  it('handles a very long name with no slash quickly', () => {
    const name = 'a'.repeat(20_000)
    const started = Date.now()
    expect(sanitizeFilename(name)).toBe('a'.repeat(200))
    expect(Date.now() - started).toBeLessThan(100)
  })
})
