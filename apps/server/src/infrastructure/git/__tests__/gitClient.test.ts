/**
 * The repository factory `git()` and the environment it lets through.
 *
 * simple-git 4 keeps the ambient git variables out of the child process and
 * refuses any it is not told to allow. `git()` allows exactly the four commit
 * identity variables our commits set. These pin both halves of that: the
 * identity reaches the commit, and an ambient `GIT_DIR` cannot point a
 * command at some other repository.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as os from 'os'
import * as path from 'path'
import * as fs from 'fs'
import * as fsp from 'fs/promises'
import { simpleGit } from 'simple-git'
import { git } from '../gitClient.js'

describe('git() environment', () => {
  let root: string
  let repo: string
  let other: string

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'otto-gitclient-'))
    repo = path.join(root, 'repo')
    other = path.join(root, 'other')
    for (const dir of [repo, other]) {
      await fsp.mkdir(dir)
      await simpleGit({ baseDir: dir }).init()
    }
  })

  afterEach(async () => {
    delete process.env.GIT_DIR
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('keeps an ambient GIT_DIR from pointing a command at another repository', async () => {
    process.env.GIT_DIR = path.join(other, '.git')
    const gitDir = (await git(repo).raw(['rev-parse', '--absolute-git-dir'])).trim()
    expect(fs.realpathSync(gitDir)).toBe(fs.realpathSync(path.join(repo, '.git')))
  })

  it('lets the commit identity through', async () => {
    await fsp.writeFile(path.join(repo, 'file.txt'), 'hello\n')
    await git(repo).add('file.txt')
    await git(repo)
      .env('GIT_AUTHOR_NAME', 'Ada Author')
      .env('GIT_AUTHOR_EMAIL', 'ada@example.com')
      .env('GIT_COMMITTER_NAME', 'Cy Committer')
      .env('GIT_COMMITTER_EMAIL', 'cy@example.com')
      .commit('first')
    const out = await git(repo).raw(['log', '-1', '--format=%an|%ae|%cn|%ce'])
    expect(out.trim()).toBe('Ada Author|ada@example.com|Cy Committer|cy@example.com')
  })
})
