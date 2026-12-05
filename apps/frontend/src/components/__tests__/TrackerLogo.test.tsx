/**
 * The shared tracker logo lookup: a known logo key draws its logo, an
 * unknown one a plain tile with the tracker's first letter. And it stays the
 * only frontend file that names a tracker: every other screen reads names
 * and words from the tracker's description.
 */
import { render } from '@testing-library/react'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, it, expect } from 'vitest'
import { TrackerLogo, TrackerTile, trackerButtonClass } from '@/components/TrackerLogo'

describe('TrackerLogo', () => {
  it('draws the logo for a known key', () => {
    const { container } = render(<TrackerLogo logoKey="jira" name="Jira" />)
    expect(container.querySelector('svg')).not.toBeNull()
  })

  it("falls back to a tile with the tracker's first letter", () => {
    const { container } = render(<TrackerLogo logoKey="never-heard-of-it" name="Acme Tracker" />)
    expect(container.querySelector('svg')).toBeNull()
    expect(container.textContent).toBe('A')
  })

  it('gives an unknown tracker a neutral tile and button', () => {
    const { container } = render(<TrackerTile logoKey={undefined} name="Zed" />)
    expect(container.firstElementChild?.className).toContain('bg-muted-foreground/70')
    expect(trackerButtonClass('never-heard-of-it')).toContain('bg-primary')
  })
})

describe('tracker names stay in the shared lookup', () => {
  /** Files allowed to name an inbound tracker in code. The second is the
   * older outbound "file an issue on failure" setting, which is a separate
   * feature with its own fixed provider list. */
  const ALLOWED = new Set([
    ['components', 'TrackerLogo.tsx'].join(sep),
    ['types', 'index.ts'].join(sep),
  ])
  const SRC = join(__dirname, '..', '..')

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
      return /\.tsx?$/.test(name) ? [path] : []
    })
  }

  it('no other source file has a tracker name as a string in code', () => {
    const offenders = sourceFiles(SRC)
      .filter((f) => !ALLOWED.has(relative(SRC, f)))
      .filter((f) => /['"`]jira['"`]|\bJira\b(?![^\n]*(\*|\/\/))/.test(
        // Comments may use Jira as an example; code may not.
        readFileSync(f, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, ''),
      ))
      .map((f) => relative(SRC, f))
    expect(offenders).toEqual([])
  })
})
