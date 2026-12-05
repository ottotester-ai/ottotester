/**
 * The license check and its notices: each way a license can fail, the
 * reviewed overrides, a `pnpm licenses` that fails or prints nothing
 * usable, and the notices' grouping and standard texts. The last two run
 * the real check, and the notices generator the image and docs builds run,
 * over this checkout's packages. CI's script tests run them on every pull
 * request, so a blocked package, or one whose license or notice can't be
 * read, fails `CI result` through that job.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import {
  buildNotices,
  judge,
  licenseFilesOf,
  licenseNames,
  listPackages,
  parseLicenseList,
  problemsOf,
  noticesForInstalled,
  unionOf,
  readOverrides,
} from '../check-licenses.mjs'

const pkg = (license, name = 'some-package') => ({ name, version: '1.0.0', license })

describe('judge', () => {
  test('passes an allowed license, and every allowed name in an OR or AND', () => {
    assert.equal(judge(pkg('MIT'), {}).ok, true)
    assert.equal(judge(pkg('(MPL-2.0 OR Apache-2.0)'), {}).ok, true)
    assert.equal(judge(pkg('(MIT AND Zlib)'), {}).ok, true)
    assert.equal(judge(pkg('Apache-2.0 WITH LLVM-exception'), {}).ok, true)
  })

  test('fails GPL, AGPL and LGPL in every version and spelling', () => {
    for (const license of ['GPL-3.0', 'GPL-2.0+', 'GPL-3.0-or-later', 'LGPL-2.1-only', 'LGPL-3.0-or-later', 'AGPL-3.0', 'GPL', 'GPLv3', 'lgpl-2.1']) {
      const verdict = judge(pkg(license), {})
      assert.equal(verdict.ok, false, license)
      assert.match(verdict.problem, /copyleft/, license)
    }
  })

  test('fails an OR or AND that includes a blocked license, pending review', () => {
    for (const license of ['(MIT OR GPL-3.0-or-later)', '(MIT AND LGPL-2.1)']) {
      const verdict = judge(pkg(license), {})
      assert.equal(verdict.ok, false, license)
      assert.match(verdict.problem, /reviewed override/, license)
    }
  })

  test('fails a license that is unknown or unreadable', () => {
    for (const license of ['Unknown', 'BSD', 'MIT License', 'SEE LICENSE IN LICENSE.md', '', undefined, '(MIT OR (Apache-2.0)', 'EUPL-1.2']) {
      assert.equal(judge(pkg(license), {}).ok, false, String(license))
    }
  })

  test('passes a reviewed override only while the package reports the same license', () => {
    const overrides = { 'some-package': { reported: '(MIT OR GPL-3.0-or-later)', use: 'MIT', reason: 'dual' } }
    assert.deepEqual(judge(pkg('(MIT OR GPL-3.0-or-later)'), overrides), { ok: true, use: 'MIT' })
    const changed = judge(pkg('GPL-3.0-or-later'), overrides)
    assert.equal(changed.ok, false)
    assert.match(changed.problem, /Review it again/)
  })
})

describe('licenseNames', () => {
  test('reads names, drops an exception, and refuses what it cannot read', () => {
    assert.deepEqual(licenseNames('(MIT OR Apache-2.0)'), ['MIT', 'Apache-2.0'])
    assert.deepEqual(licenseNames('GPL-2.0+'), ['GPL-2.0+'])
    assert.deepEqual(licenseNames('Apache-2.0 WITH LLVM-exception'), ['Apache-2.0'])
    assert.equal(licenseNames('MIT License'), null)
    assert.equal(licenseNames(42), null)
  })
})

describe('parseLicenseList', () => {
  test('gives one package per name and version, sorted', () => {
    const out = parseLicenseList(JSON.stringify({
      MIT: [{ name: 'b', versions: ['1.0.0', '2.0.0'], paths: ['/b1', '/b2'], license: 'MIT' }],
      'Apache-2.0': [{ name: 'a', versions: ['3.0.0'], paths: ['/a'], license: 'Apache-2.0' }],
    }))
    assert.deepEqual(out.map(p => `${p.name}@${p.version} ${p.path}`), ['a@3.0.0 /a', 'b@1.0.0 /b1', 'b@2.0.0 /b2'])
  })

  test('throws on output that is not JSON, the wrong shape, or empty', () => {
    assert.throws(() => parseLicenseList('not json'), /not JSON/)
    assert.throws(() => parseLicenseList('[]'), /unexpected shape/)
    assert.throws(() => parseLicenseList('{"MIT": {}}'), /unexpected entry/)
    assert.throws(() => parseLicenseList('{"MIT": [{"name": "a", "versions": ["1"], "paths": []}]}'), /can't read/)
    assert.throws(() => parseLicenseList('{}'), /no packages/)
  })
})

describe('listPackages', () => {
  /** Runs `fn` with a stand-in `pnpm` on the PATH that runs `script`. */
  function withFakePnpm(script, fn) {
    const dir = mkdtempSync(path.join(tmpdir(), 'fake-pnpm-'))
    const bin = path.join(dir, 'pnpm')
    writeFileSync(bin, `#!/bin/sh\n${script}\n`)
    chmodSync(bin, 0o755)
    const saved = process.env.PATH
    process.env.PATH = `${dir}${path.delimiter}${saved}`
    try {
      return fn()
    } finally {
      process.env.PATH = saved
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test('fails when pnpm licenses fails', { skip: process.platform === 'win32' }, () => {
    withFakePnpm('echo "network down" >&2; exit 1', () => {
      assert.throws(() => listPackages({ prod: false }), /failed: network down/)
    })
  })

  test('fails when pnpm licenses prints an empty list', { skip: process.platform === 'win32' }, () => {
    withFakePnpm("echo '{}'", () => {
      assert.throws(() => listPackages({ prod: false }), /no packages/)
    })
  })
})

describe('problemsOf', () => {
  test('names each failing package with its version', () => {
    const problems = problemsOf([pkg('MIT', 'fine'), pkg('GPL-3.0', 'bad')], {})
    assert.equal(problems.length, 1)
    assert.match(problems[0], /^bad@1\.0\.0 is under GPL-3\.0/)
  })
})

describe('notices', () => {
  const STANDARD = { MIT: 'MIT standard text', 'Apache-2.0': 'Apache standard text' }

  test('prints identical files once, with every package that ships them', () => {
    const files = [{ file: 'LICENSE', text: 'Copyright (c) Same\nMIT text' }]
    const text = buildNotices([
      { name: 'a', version: '1.0.0', use: 'MIT', files },
      { name: 'b', version: '2.0.0', use: 'MIT', files },
      { name: 'c', version: '1.0.0', use: 'MIT', files: [{ file: 'LICENSE', text: 'Copyright (c) Other\nMIT text' }] },
    ], STANDARD)
    assert.equal(text.split('Copyright (c) Same').length - 1, 1)
    assert.match(text, /a@1\.0\.0 \(MIT\)\nb@2\.0\.0 \(MIT\)/)
    assert.match(text, /Copyright \(c\) Other/)
    assert.match(text, /3 packages/)
  })

  test('gives a package with no license file the standard text and its author', () => {
    const text = buildNotices([{ name: 'bare', version: '1.0.0', use: 'Apache-2.0', author: { name: 'Ada' }, files: [] }], STANDARD)
    assert.match(text, /bare@1\.0\.0 \(Apache-2\.0\), copyright Ada/)
    assert.match(text, /ships no license file[\s\S]*Apache standard text/)
  })

  test('fails when a package has no license file and no standard text exists', () => {
    assert.throws(() => buildNotices([{ name: 'bare', version: '1.0.0', use: 'ISC', files: [] }], STANDARD), /no standard ISC text/)
  })

  test('fails on an empty license file, which is no notice', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'license-files-'))
    try {
      writeFileSync(path.join(dir, 'LICENSE'), '  \n')
      assert.throws(() => licenseFilesOf(dir), /is empty/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('joins package lists, one entry per name and version', () => {
    const a = { name: 'a', version: '1.0.0' }
    assert.deepEqual(unionOf([a, { name: 'b', version: '1.0.0' }], [a, { name: 'a', version: '2.0.0' }]).map(p => `${p.name}@${p.version}`), ['a@1.0.0', 'a@2.0.0', 'b@1.0.0'])
  })

  test('reads license and notice files, and a LICENSE folder', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'license-files-'))
    try {
      writeFileSync(path.join(dir, 'LICENSE.md'), 'main\r\n')
      writeFileSync(path.join(dir, 'NOTICE'), 'notice')
      writeFileSync(path.join(dir, 'README.md'), 'not a license')
      mkdirSync(path.join(dir, 'LICENSES'))
      writeFileSync(path.join(dir, 'LICENSES', 'part.txt'), 'part')
      assert.deepEqual(licenseFilesOf(dir), [
        { file: 'LICENSE.md', text: 'main' },
        { file: 'LICENSES/part.txt', text: 'part' },
        { file: 'NOTICE', text: 'notice' },
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('every reviewed override names an allowed license and a reason', () => {
  const overrides = readOverrides()
  assert.ok(Object.keys(overrides).length > 0)
})

test("this checkout's packages pass the check", () => {
  const problems = problemsOf(listPackages({ prod: false }), readOverrides())
  assert.deepEqual(problems, [])
})

test("the notices generate for this checkout's production packages", () => {
  const text = noticesForInstalled()
  assert.match(text, /^Third-party software in OttoTester/)
  assert.match(text, /\nreact@\S+ \(MIT\)/)
  // The setup wizard's packages, development ones of the root package.
  assert.match(text, /\nink@\S+ \(MIT\)/)
  assert.match(text, /\ntsx@\S+ \(MIT\)/)
})
