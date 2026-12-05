/**
 * `removeRunOnlyCode`: what a run adds to its copy of a spec, taken back off
 * so a saved test is the spec as stored. The executor adds the pause, then
 * the download watcher; removal takes the watcher off first.
 */
import { describe, it, expect } from 'vitest'
import { removeRunOnlyCode } from '../runOnlyCode.js'
import { injectInterTestPause, INTER_TEST_PAUSE_MARKER } from '../interTestPause.js'
import { injectDownloadWatch, DOWNLOAD_WATCH_MARKER } from '../downloadWatch.js'

const WITH_NEWLINE = "// testCaseId=tc-1\nimport { test, expect } from '@playwright/test'\ntest('search', async ({ page }) => { await page.goto('/') })\n"
const WITHOUT_NEWLINE = WITH_NEWLINE.trimEnd()

/** A run copy as the executor makes it: the pause first, then the watcher. */
const runCopy = (spec: string, opts: { pause: boolean; watch: boolean }) => {
  let code = spec
  if (opts.pause) code = injectInterTestPause(code, 2000)
  if (opts.watch) code = injectDownloadWatch(code, 'search.spec.ts')
  return code
}

describe('removeRunOnlyCode', () => {
  for (const [name, spec] of [['with', WITH_NEWLINE], ['without', WITHOUT_NEWLINE]] as const) {
    describe(`a spec ${name} a final newline`, () => {
      it('takes off the pause alone', () => {
        expect(removeRunOnlyCode(runCopy(spec, { pause: true, watch: false }))).toBe(spec)
      })

      it('takes off the watcher alone', () => {
        expect(removeRunOnlyCode(runCopy(spec, { pause: false, watch: true }))).toBe(spec)
      })

      it('takes off both, as a paced run adds them', () => {
        const copy = runCopy(spec, { pause: true, watch: true })
        expect(copy).toContain(INTER_TEST_PAUSE_MARKER)
        expect(copy).toContain(DOWNLOAD_WATCH_MARKER)
        expect(removeRunOnlyCode(copy)).toBe(spec)
      })

      it('leaves a spec with neither alone', () => {
        expect(removeRunOnlyCode(spec)).toBe(spec)
      })
    })
  }
})
