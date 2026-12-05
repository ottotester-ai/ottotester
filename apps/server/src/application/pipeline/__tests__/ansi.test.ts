/**
 * `stripAnsi` — pins the escape classes the helper is responsible
 * for, especially the cases Playwright actually emits. The previous
 * SGR-only regex (`\x1b\[[0-9;]*m`) leaked Playwright's progress-
 * reporter escapes (`\x1b[2K\x1b[1A...`) into the captured error
 * text and rendered them as unreadable noise in the Triage list.
 * The broader letter-terminator match is locked here so the
 * regression can't come back unnoticed.
 */
import { describe, it, expect } from 'vitest'
import { stripAnsi } from '../ansi.js'

// Use a leading-string + the literal escape to keep tests easy to
// read; the source still compiles with `\x1b` per Vitest's ts-config.
const ESC = '\x1b'

describe('stripAnsi', () => {
  it('strips SGR color sequences (the original case)', () => {
    expect(stripAnsi(`${ESC}[31mred${ESC}[0m`)).toBe('red')
    expect(stripAnsi(`${ESC}[1;33mbold yellow${ESC}[0m`)).toBe('bold yellow')
  })

  it('strips cursor-move sequences Playwright emits', () => {
    // `\x1b[1A` = cursor up 1, `\x1b[2J` = erase screen.
    expect(stripAnsi(`progress${ESC}[1A`)).toBe('progress')
    expect(stripAnsi(`${ESC}[2Jcleared`)).toBe('cleared')
  })

  it('strips erase-in-line sequences (the Triage-noise case)', () => {
    // Playwright's reporter emits `\x1b[2K` + `\x1b[1A` to overwrite
    // the previous line — the bytes that leaked into the Triage
    // error preview before the regex was broadened.
    expect(stripAnsi(`${ESC}[2K${ESC}[1Areal error text`)).toBe('real error text')
  })

  it('strips private-mode sequences (cursor hide/show etc.)', () => {
    expect(stripAnsi(`${ESC}[?25lhidden${ESC}[?25h`)).toBe('hidden')
  })

  it('leaves text without escapes unchanged', () => {
    expect(stripAnsi('plain text')).toBe('plain text')
    expect(stripAnsi('')).toBe('')
  })
})
