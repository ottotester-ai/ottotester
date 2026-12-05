/**
 * writeBackConfirmedSignIns gates the discovered-sign-in-URL memo
 * on a GREEN auth (proven by .auth/<role>.json existing), not on
 * materialization. This is the correctness fix: a URL the planner merely
 * landed on but never authenticated must never be written back, or run 2
 * inherits a bad address. These tests lock the gate.
 *
 * recordDiscoveredAuthUrl is mocked (it hits Mongo); everything else runs
 * for real against a temp run directory.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// vi.hoisted so the fn exists before the hoisted vi.mock factory runs.
const { recordDiscoveredAuthUrl } = vi.hoisted(() => ({
  recordDiscoveredAuthUrl: vi.fn(async (_variantId: string, _url: string) => {}),
}))
vi.mock('@server/domain/variants/variantRepository.js', async (importActual) => {
  const actual = await importActual<typeof import('@server/domain/variants/variantRepository.js')>()
  return { ...actual, recordDiscoveredAuthUrl }
})

import { writeBackConfirmedSignIns } from '@server/application/fixtures/librarySelector.js'
import { runOutputDir } from '@server/infrastructure/playwright/runFolderNames.js'

const noopLog = () => {}

function makeRunDir(rolesWithAuth: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-signin-'))
  // Sign-in state is saved in the run's output folder.
  fs.mkdirSync(path.join(runOutputDir(dir), '.auth'), { recursive: true })
  for (const role of rolesWithAuth) {
    fs.writeFileSync(path.join(runOutputDir(dir), '.auth', `${role}.json`), '{"cookies":[]}')
  }
  return dir
}

describe('writeBackConfirmedSignIns', () => {
  let runDir = ''
  beforeEach(() => { recordDiscoveredAuthUrl.mockClear() })
  afterEach(() => { if (runDir) { fs.rmSync(runDir, { recursive: true, force: true }); runDir = '' } })

  it('writes back a discovery-via URL when the role authenticated green', async () => {
    runDir = makeRunDir(['Applicant'])
    const n = await writeBackConfirmedSignIns({
      variantId: 'v1', runDir, log: noopLog,
      fixturePlans: [{ role: 'Applicant', signInSourceUrl: 'https://secure.login.gov/x', signInMatchedVia: 'planner.landedUrl' }],
    })
    expect(n).toBe(1)
    expect(recordDiscoveredAuthUrl).toHaveBeenCalledWith('v1', 'https://secure.login.gov/x')
  })

  it('does not write back when the sign-in file, or its folder, is a link test code planted', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-elsewhere-'))
    try {
      fs.writeFileSync(path.join(elsewhere, 'Applicant.json'), '{"cookies":[]}')
      const plan = [{ role: 'Applicant', signInSourceUrl: 'https://secure.login.gov/x', signInMatchedVia: 'planner.landedUrl' }]
      // The file itself a link.
      runDir = makeRunDir([])
      fs.symlinkSync(path.join(elsewhere, 'Applicant.json'), path.join(runOutputDir(runDir), '.auth', 'Applicant.json'))
      expect(await writeBackConfirmedSignIns({ variantId: 'v1', runDir, log: noopLog, fixturePlans: plan })).toBe(0)
      // The whole folder a link.
      fs.rmSync(path.join(runOutputDir(runDir), '.auth'), { recursive: true, force: true })
      fs.symlinkSync(elsewhere, path.join(runOutputDir(runDir), '.auth'))
      expect(await writeBackConfirmedSignIns({ variantId: 'v1', runDir, log: noopLog, fixturePlans: plan })).toBe(0)
      expect(recordDiscoveredAuthUrl).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('does NOT write back when the role did not authenticate (no .auth file) — the correctness fix', async () => {
    runDir = makeRunDir([]) // role's .auth/<role>.json absent → login never succeeded
    const n = await writeBackConfirmedSignIns({
      variantId: 'v1', runDir, log: noopLog,
      fixturePlans: [{ role: 'Applicant', signInSourceUrl: 'https://secure.login.gov/x', signInMatchedVia: 'planner.landedUrl' }],
    })
    expect(n).toBe(0)
    expect(recordDiscoveredAuthUrl).not.toHaveBeenCalled()
  })

  it('does NOT write back a non-discovery via, even with a green auth', async () => {
    runDir = makeRunDir(['Applicant'])
    for (const via of ['credential', 'redirect', 'href', 'baseUrl']) {
      const n = await writeBackConfirmedSignIns({
        variantId: 'v1', runDir, log: noopLog,
        fixturePlans: [{ role: 'Applicant', signInSourceUrl: 'https://x', signInMatchedVia: via }],
      })
      expect(n).toBe(0)
    }
    expect(recordDiscoveredAuthUrl).not.toHaveBeenCalled()
  })

  it('does NOT escape .auth/ via a role with path separators or ..', async () => {
    runDir = makeRunDir([])
    // Plant a file OUTSIDE .auth that a traversal role could point at, next
    // to it in the output folder and in the run folder.
    fs.writeFileSync(path.join(runOutputDir(runDir), 'outside.json'), '{"cookies":[]}')
    fs.writeFileSync(path.join(runDir, 'outside.json'), '{"cookies":[]}')
    const n = await writeBackConfirmedSignIns({
      variantId: 'v1', runDir, log: noopLog,
      fixturePlans: [
        { role: '../outside', signInSourceUrl: 'https://x', signInMatchedVia: 'planner.landedUrl' },
        { role: 'a/b', signInSourceUrl: 'https://y', signInMatchedVia: 'planner.landedUrl' },
      ],
    })
    expect(n).toBe(0)
    expect(recordDiscoveredAuthUrl).not.toHaveBeenCalled()
  })

  it('skips plans missing signInSourceUrl or role', async () => {
    runDir = makeRunDir(['Applicant'])
    const n = await writeBackConfirmedSignIns({
      variantId: 'v1', runDir, log: noopLog,
      fixturePlans: [
        { role: 'Applicant', signInMatchedVia: 'planner.landedUrl' },       // no url
        { signInSourceUrl: 'https://x', signInMatchedVia: 'planner.landedUrl' }, // no role
      ],
    })
    expect(n).toBe(0)
    expect(recordDiscoveredAuthUrl).not.toHaveBeenCalled()
  })

  it('is best-effort: a repo throw on one plan does not abort the rest', async () => {
    runDir = makeRunDir(['Applicant', 'Reviewer'])
    recordDiscoveredAuthUrl.mockRejectedValueOnce(new Error('mongo down'))
    const n = await writeBackConfirmedSignIns({
      variantId: 'v1', runDir, log: noopLog,
      fixturePlans: [
        { role: 'Applicant', signInSourceUrl: 'https://a', signInMatchedVia: 'planner.landedUrl' },
        { role: 'Reviewer', signInSourceUrl: 'https://b', signInMatchedVia: 'generator.precheck' },
      ],
    })
    expect(recordDiscoveredAuthUrl).toHaveBeenCalledTimes(2) // both attempted
    expect(n).toBe(1)                                        // first threw, second wrote
  })
})
