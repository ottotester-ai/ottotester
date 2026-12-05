/**
 * A spec is written only inside its run folder. A test's file is checked on
 * save; this is the second check, where the file is used, for a row saved
 * before that check existed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('@server/domain/testScripts/scriptRepository.js', () => ({
  setScriptCode: vi.fn().mockResolvedValue(undefined),
}))

import { specPathIn, UnsafeSpecFileError, writeSpecFiles, writeSpecIn } from '../scriptWriter.js'
import type { ITestScript } from '../scriptRepository.js'

let root: string
let runDir: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-path-'))
  runDir = path.join(root, 'run')
  fs.mkdirSync(runDir)
})
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('specPathIn', () => {
  it('gives the full path of a spec inside the run folder', () => {
    expect(specPathIn(runDir, 'tests/admin/users.spec.ts', 'Users')).toBe(path.join(runDir, 'tests/admin/users.spec.ts'))
  })

  it.each(['..login.spec.ts', 'tests/..login.spec.ts'])('allows %j, whose name only starts with two dots', (file) => {
    expect(specPathIn(runDir, file, 'Users')).toBe(path.join(runDir, file))
  })

  it.each(['../outside.spec.ts', 'tests/../../outside.spec.ts', '/etc/outside.spec.ts', '.', '', 'out/x.spec.ts', 'Out/x.spec.ts', 'tests/../out/x.spec.ts', '.auth/x.spec.ts', '.Auth\\x.spec.ts'])('refuses %j, naming the test', (file) => {
    expect(() => specPathIn(runDir, file, 'Users')).toThrow(UnsafeSpecFileError)
    expect(() => specPathIn(runDir, file, 'Users')).toThrow('"Users"')
  })
})

describe('writeSpecFiles', () => {
  it('stops the run, and writes nothing outside the folder, for a test saved with a file outside it', async () => {
    const script = { _id: 's-1', name: 'Escape', testCaseId: 'tc-1', scriptCode: "import { test } from '@playwright/test'\n" } as unknown as ITestScript
    await expect(writeSpecFiles([script], runDir, new Map([['tc-1', '../escape.spec.ts']]))).rejects.toBeInstanceOf(UnsafeSpecFileError)
    expect(fs.existsSync(path.join(root, 'escape.spec.ts'))).toBe(false)
  })
})

describe('writeSpecIn', () => {
  it('makes the folders on the way and writes the spec', () => {
    const written = writeSpecIn(runDir, 'tests/admin/users.spec.ts', 'Users', '// users')
    expect(written).toBe(path.join(runDir, 'tests/admin/users.spec.ts'))
    expect(fs.readFileSync(written, 'utf8')).toBe('// users')
  })

  it('replaces a link at the spec\'s name with the spec, leaving its target alone', () => {
    const outside = path.join(root, 'server-file.txt')
    fs.writeFileSync(outside, 'keep')
    fs.mkdirSync(path.join(runDir, 'tests'))
    fs.symlinkSync(outside, path.join(runDir, 'tests/users.spec.ts'))
    writeSpecIn(runDir, 'tests/users.spec.ts', 'Users', '// users')
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep')
    expect(fs.lstatSync(path.join(runDir, 'tests/users.spec.ts')).isSymbolicLink()).toBe(false)
  })

  it('writes nothing when a folder on the way is a link', () => {
    const elsewhere = path.join(root, 'elsewhere')
    fs.mkdirSync(elsewhere)
    fs.mkdirSync(path.join(runDir, 'tests'))
    fs.symlinkSync(elsewhere, path.join(runDir, 'tests/admin'))
    expect(() => writeSpecIn(runDir, 'tests/admin/users.spec.ts', 'Users', '// users')).toThrow()
    expect(fs.readdirSync(elsewhere)).toEqual([])
  })

  it('writes the file at the path it returns, whatever slashes the file has', () => {
    for (const file of ['tests/admin/users.spec.ts', 'tests\\admin\\users.spec.ts']) {
      const written = writeSpecIn(runDir, file, 'Users', `// ${file}`)
      expect(fs.readFileSync(written, 'utf8')).toBe(`// ${file}`)
    }
  })

  it('refuses, and leaves alone, a folder at the spec\'s name', () => {
    fs.mkdirSync(path.join(runDir, 'tests/users.spec.ts/keep'), { recursive: true })
    expect(() => writeSpecIn(runDir, 'tests/users.spec.ts', 'Users', '// users')).toThrow(/folder/)
    expect(fs.existsSync(path.join(runDir, 'tests/users.spec.ts/keep'))).toBe(true)
  })

  it('refuses a file in the output folder before writing anything', () => {
    expect(() => writeSpecIn(runDir, 'out/users.spec.ts', 'Users', '// users')).toThrow(UnsafeSpecFileError)
    expect(fs.existsSync(path.join(runDir, 'out'))).toBe(false)
  })
})
