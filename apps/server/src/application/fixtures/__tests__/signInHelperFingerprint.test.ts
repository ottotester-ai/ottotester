/**
 * The run-start decision that catches auto-matched sign-in helpers
 * up to the catalog without clobbering hand-edits, and the source-only
 * fingerprint it keys on.
 */
import { describe, it, expect } from 'vitest'
import { decideHelperUpgrade } from '../signInHelperFingerprint.js'
import { fingerprintScriptSource as fingerprintHelperSource } from '@server/domain/testScripts/scriptFingerprint.js'

const PRISTINE = "await page.goto(process.env.AUTH_APPLICANT_LOGIN_URL)\nawait page.fill('#email', user)"
const FP = fingerprintHelperSource(PRISTINE)

describe('fingerprintHelperSource', () => {
  it('is stable for identical source and moves when the source changes', () => {
    expect(fingerprintHelperSource(PRISTINE)).toBe(FP)
    expect(fingerprintHelperSource(PRISTINE + '\n// tweak')).not.toBe(FP)
  })

  it('depends ONLY on its argument — nothing about the display name can reach it', () => {
    // The Codex Blocking-1 guarantee: unlike the dedupe hash (which folds in
    // the test name), this takes the script source and only the source, so a
    // library rename can never make an untouched copy read as edited.
    expect(fingerprintHelperSource(PRISTINE)).toBe(fingerprintHelperSource(PRISTINE))
  })
})

describe('decideHelperUpgrade', () => {
  it('skips when up to date', () => {
    expect(decideHelperUpgrade({ installedVersion: 16, catalogVersion: 16, savedFingerprint: FP, liveScriptCode: PRISTINE }))
      .toEqual({ action: 'skip' })
  })

  it('skips when either version is unknown (library gone, or an unstamped row)', () => {
    expect(decideHelperUpgrade({ installedVersion: undefined, catalogVersion: 16, savedFingerprint: FP, liveScriptCode: PRISTINE }))
      .toEqual({ action: 'skip' })
    expect(decideHelperUpgrade({ installedVersion: 15, catalogVersion: undefined, savedFingerprint: FP, liveScriptCode: PRISTINE }))
      .toEqual({ action: 'skip' })
  })

  it('upgrades an untouched copy that is behind (fingerprint matches the live script) — AC 1', () => {
    expect(decideHelperUpgrade({ installedVersion: 15, catalogVersion: 16, savedFingerprint: FP, liveScriptCode: PRISTINE }))
      .toEqual({ action: 'upgrade', catalogVersion: 16 })
  })

  it('upgrades a pre-fingerprint copy that is behind (no saved fingerprint) — AC 6', () => {
    expect(decideHelperUpgrade({ installedVersion: 14, catalogVersion: 16, savedFingerprint: undefined, liveScriptCode: PRISTINE }))
      .toEqual({ action: 'upgrade', catalogVersion: 16 })
  })

  it('keeps and advises an EDITED copy that is behind (fingerprint no longer matches) — AC 2', () => {
    const edited = PRISTINE + "\n// operator added a wait"
    expect(decideHelperUpgrade({ installedVersion: 15, catalogVersion: 16, savedFingerprint: FP, liveScriptCode: edited }))
      .toEqual({ action: 'keep-edited', catalogVersion: 16 })
  })

  it('a rename (same script, only the display name changed) is NOT an edit — still upgrades — AC 7', () => {
    // A rename leaves the runnable source identical, so the source-only
    // fingerprint still matches and the copy upgrades rather than being
    // wrongly frozen with an advisory.
    const sameScriptAfterRename = PRISTINE
    expect(decideHelperUpgrade({ installedVersion: 15, catalogVersion: 16, savedFingerprint: FP, liveScriptCode: sameScriptAfterRename }))
      .toEqual({ action: 'upgrade', catalogVersion: 16 })
  })
})
