/**
 * `./ottotester backup` and `./ottotester restore`, the self-host helper's
 * commands that save an install to one file and put it back
 * (scripts/install/ottotester).
 *
 * Runs the real helper in a scratch install against the shared stand-in
 * Docker (selfHostStandIn.mjs). The stand-in runs the commands the helper
 * gives a container on /data for real, on the scratch install's own data
 * folder, so these check what a backup holds and what a restore puts back.
 * The database is a one-line stand-in: a dump is that line, and a restore
 * keeps what it was given.
 *
 * What they cannot show is a real database dumped and restored, a Docker
 * volume emptied, or a container paused. That was checked by hand against
 * real installs. The PowerShell helper is not run here; nothing in CI runs
 * it.
 *
 * Needs bash, which the CI runner and Git for Windows both have; skips
 * otherwise.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { HAVE_BASH, REPO, REPO_ROOT, install, runHelper } from './selfHostStandIn.mjs'

const ENV = 'OTTOTESTER_PORT=8090\nMASTER_KEY=the-install-key\n'
const PARTS = ['ottotester-backup.txt', '.env', 'docker-compose.yml', 'data.tar.gz', 'database.archive.gz']
const SAVED = /^Backup saved: (\/\S+\/backups\/(ottotester-(v[0-9.]+)-\d{8}-\d{6}\.tgz)) \((\d+ bytes|[0-9.]+ [KMG]B)\)$/m
// Permissions mean nothing to Windows, and root ignores them everywhere.
const POSIX = process.platform !== 'win32'

function withInstall(fn, opts = {}) {
  const t = install({ env: ENV, data: true, ...opts })
  try {
    fn(t)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
}

const backups = (t) => {
  const folder = path.join(t.dir, 'backups')
  return existsSync(folder) ? readdirSync(folder).sort() : []
}
const tgzs = (t) => backups(t).filter((f) => f.endsWith('.tgz'))
const read = (t, file) => readFileSync(path.join(t.dir, file), 'utf8')
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

// tar is given paths relative to the temporary folder everything here is
// in, with forward slashes: on Windows the tar first on the PATH may be
// Git's, which can't read a path that starts with a drive letter.
const fromTmp = (p) => path.relative(tmpdir(), p).split(path.sep).join('/')
function tar(args) {
  const res = spawnSync('tar', args, { encoding: 'utf8', cwd: tmpdir() })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout
}
function unpack(file) {
  const into = mkdtempSync(path.join(tmpdir(), 'otto-unpack-'))
  tar(['-xzf', fromTmp(file), '-C', fromTmp(into)])
  return into
}
const listing = (file) => tar(['-tzf', fromTmp(file)]).split('\n').filter(Boolean).sort()
const pack = (file, from, names) => tar(['-czf', fromTmp(file), '-C', fromTmp(from), ...names])
// The last line the helper printed to its standard output; questions and
// failures go to its error output.
const lastLine = (res) => res.stdout.trim().split('\n').pop()

/** Makes a backup, and returns its file name and full path as printed. */
function backUp(t, fake = {}) {
  const res = runHelper(t, 'backup', [], fake)
  assert.equal(res.status, 0, res.output)
  const saved = res.output.match(SAVED)
  assert.ok(saved, res.output)
  return { res, name: saved[2], printed: saved[1], file: path.join(t.dir, 'backups', saved[2]) }
}

const at = (calls, pattern) => calls.findIndex((c) => pattern.test(c))

// --- backup --------------------------------------------------------

test('backup writes one file to backups/, and its last line is its full path and size', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { res, name, printed, file } = backUp(t)
    assert.match(name, /^ottotester-v1\.2\.0-\d{8}-\d{6}\.tgz$/)
    assert.deepEqual(tgzs(t), [name])
    assert.deepEqual(backups(t), [name], 'nothing it worked in is left behind')
    assert.match(lastLine(res), SAVED)
    assert.ok(printed.startsWith('/'), 'a full path')
    assert.match(res.output, /holds this install's keys, in \.env\. Keep it where only you can get at it\./)
    assert.ok(statSync(file).size > 0)
  })
})

test('the backup holds the database, the saved files, .env and docker-compose.yml, each with its checksum', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { file } = backUp(t)
    assert.deepEqual(listing(file), [...PARTS].sort())
    const into = unpack(file)
    try {
      const manifest = readFileSync(path.join(into, 'ottotester-backup.txt'), 'utf8')
      assert.match(manifest, /^format=1$/m)
      assert.match(manifest, /^version=v1\.2\.0$/m)
      assert.match(manifest, /^made=\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m)
      assert.match(manifest, /^database=yes$/m)
      for (const part of PARTS.slice(1)) {
        assert.ok(manifest.includes(`part ${sha256(path.join(into, part))} ${part}\n`), `${part} has its checksum`)
      }
      assert.equal(readFileSync(path.join(into, '.env'), 'utf8'), ENV)
      assert.equal(readFileSync(path.join(into, 'docker-compose.yml'), 'utf8'), read(t, 'docker-compose.yml'))
      assert.match(tar(['-tzf', fromTmp(path.join(into, 'data.tar.gz'))]), /report\.html/)
    } finally {
      rmSync(into, { recursive: true, force: true })
    }
  })
})

test('only the user who made it can read the backup, or the folder it is in', { skip: !HAVE_BASH || !POSIX }, () => {
  withInstall((t) => {
    const { file } = backUp(t)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(path.join(t.dir, 'backups')).mode & 0o777, 0o700)
  })
})

test('a running app is paused while the database and the saved files are copied, then resumed', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { res } = backUp(t)
    const pause = res.calls.indexOf('compose pause app')
    const dump = at(res.calls, /^compose exec -T mongo sh -c .* sh mongodump --archive --gzip --quiet$/)
    const files = at(res.calls, /^compose run --rm --no-deps -T --user 0 --entrypoint tar app -czf - -C \/data \.$/)
    const resume = res.calls.indexOf('compose unpause app')
    assert.ok(pause >= 0 && dump > pause && files > pause && resume > dump && resume > files, res.calls.join('\n'))
    assert.match(res.output, /Pausing OttoTester while it is copied/)
  })
})

test('a stopped install has only its database started for the copy, and removed again after', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { res } = backUp(t, { FAKE_RUNNING: '' })
    const start = res.calls.indexOf('compose up -d --no-deps mongo')
    const dump = at(res.calls, /mongodump/)
    const remove = res.calls.indexOf('compose rm -sf mongo')
    assert.ok(start >= 0 && dump > start && remove > dump, res.calls.join('\n'))
    assert.equal(res.calls.some((c) => c.startsWith('compose pause')), false)
    assert.equal(res.calls.includes('compose up -d'), false, 'the app is not started')
  })
})

test('a copy that fails writes nothing, and the app is still resumed', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const res = runHelper(t, 'backup', [], { FAKE_DUMP_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not copy the database\./)
    assert.match(res.output, /Nothing was written\./)
    assert.deepEqual(backups(t), [])
    assert.ok(res.calls.indexOf('compose unpause app') > res.calls.indexOf('compose pause app'))
  })
})

test('with too little free space, nothing is written and it says what is needed and what is free', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const res = runHelper(t, 'backup', [], { FAKE_DB_BYTES: '900000000000000000' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /There is not enough free space for a backup in \/\S+\/backups\./)
    assert.match(res.output, /It needs about [0-9.]+ TB, and .+ is free\./)
    assert.match(res.output, /Nothing was written\./)
    assert.deepEqual(backups(t), [])
    assert.equal(res.calls.some((c) => c.startsWith('compose pause') || c.includes('mongodump')), false)
  })
})

test('a database outside the install is left out and named, but its address is never shown', { skip: !HAVE_BASH }, () => {
  const env = `${ENV}MONGODB_URI=mongodb://otto:s3cret@db.example.com:27017/otto\n`
  withInstall(
    (t) => {
      const { res, file } = backUp(t)
      assert.match(res.output, /The database MONGODB_URI points at is outside this install, so it is not in the backup\. Back it up where it lives\./)
      assert.doesNotMatch(res.output, /s3cret|db\.example\.com/)
      // The other database is still the install's own, so the dump is taken.
      assert.ok(listing(file).includes('database.archive.gz'))
    },
    { env },
  )
  const both = `${env}MONGODB_BI_URI=mongodb://db.example.com:27017/bi\n`
  withInstall(
    (t) => {
      const { res, file } = backUp(t)
      assert.match(res.output, /The databases MONGODB_URI and MONGODB_BI_URI point at are outside this install, so they are not in the backup\./)
      assert.equal(listing(file).includes('database.archive.gz'), false)
      assert.equal(res.calls.some((c) => c.includes('mongo')), false, 'the bundled database is not touched')
      const into = unpack(file)
      try {
        assert.match(readFileSync(path.join(into, 'ottotester-backup.txt'), 'utf8'), /^database=no$/m)
      } finally {
        rmSync(into, { recursive: true, force: true })
      }
    },
    { env: both },
  )
})

test('anything after backup shows the usage', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const res = runHelper(t, 'backup', ['now'])
    assert.equal(res.status, 2)
    assert.match(res.output, /backup \| restore \[file\] \[--yes\]/)
    assert.equal(res.calls.length, 0)
  })
})

// --- restore -------------------------------------------------------

/** A backup of the scratch install on v1.2.0, then the install moved on:
 * v1.3.0, a new saved file and a changed .env. */
function backedUpThenChanged(t) {
  const b = backUp(t)
  writeFileSync(path.join(t.dir, 'data', 'since.html'), 'saved after the backup\n')
  writeFileSync(path.join(t.dir, '.env'), `${ENV}ADDED_SINCE=1\n`)
  writeFileSync(path.join(t.dir, 'docker-compose.yml'), `name: ottotester-install\nservices:\n  app:\n    image: ${REPO}:v1.3.0\n`)
  return b
}
const restore = (t, args, fake = {}, input = '') => runHelper(t, 'restore', args, { FAKE_HEALTHY: 'v1.2.0', ...fake }, input)
// The path as a person in the folder above the install would type it.
const relative = (t, name) => path.relative(t.root, path.join(t.dir, 'backups', name)).split(path.sep).join('/')
const changedNothing = (t) => {
  assert.match(read(t, 'docker-compose.yml'), /:v1\.3\.0$/m)
  assert.match(read(t, '.env'), /ADDED_SINCE=1/)
  assert.ok(existsSync(path.join(t.dir, 'data', 'since.html')))
  assert.equal(existsSync(path.join(t.dir, 'docker-compose.yml.restore')), false)
}

test('restore checks the file, asks, backs up what is here, then puts everything back and starts that version', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name, printed } = backedUpThenChanged(t)
    const res = restore(t, [printed], {}, 'restore\n')
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /This backup is OttoTester v1\.2\.0, made \d{4}-\d{2}-\d{2} \d{2}:\d{2}\./)
    assert.match(res.output, /Type restore to go ahead/)
    assert.equal(lastLine(res), `Restored from ${printed}. OttoTester v1.2.0 is running at http://localhost:8090.`)

    // Everything is as the backup has it, and nothing saved since survives.
    assert.match(read(t, 'docker-compose.yml'), /:v1\.2\.0$/m)
    // A release from before passwords: its .env comes back as it was.
    assert.equal(read(t, '.env'), ENV)
    assert.ok(existsSync(path.join(t.dir, 'data', 'report.html')))
    assert.equal(existsSync(path.join(t.dir, 'data', 'since.html')), false)
    assert.equal(readFileSync(path.join(t.root, 'docker.log.restored'), 'utf8'), 'the database\n')

    // What was here first is a backup of its own, on v1.3.0.
    const saved = res.output.match(SAVED)
    assert.ok(saved && saved[3] === 'v1.3.0', res.output)
    assert.deepEqual(tgzs(t), [name, saved[2]].sort())
    assert.deepEqual(backups(t), tgzs(t), 'nothing it worked in is left behind')
    assert.equal(existsSync(path.join(t.dir, 'docker-compose.yml.restore')), false)

    // Stopped, backed up, the database emptied, the files put back, then
    // the database, then the app.
    let from = -1
    for (const step of [
      /^compose --profile demo down$/,
      /mongodump/,
      /^volume rm ottotester-install_mongo-data$/,
      /^compose run .* --entrypoint sh app -c find \/data -mindepth 1 -delete$/,
      /^compose run .* --entrypoint tar app -xzf - -C \/data$/,
      /^compose up -d --no-deps mongo$/,
      /^compose exec -T mongo sh -c .* sh mongorestore --archive --gzip --drop --quiet --nsExclude=admin\.\*$/,
      /^compose up -d$/,
    ]) {
      const i = res.calls.findIndex((c, n) => n > from && step.test(c))
      assert.ok(i > from, `${step} after call ${from}:\n${res.calls.join('\n')}`)
      from = i
    }
  })
})

test('restoring a backup made before the install turned the password on adds it, when the release can pass it on', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { printed } = backedUpThenChanged(t)
    const res = restore(t, [printed, '--yes'], { FAKE_PASSWORD_COMPOSE: '1' })
    assert.equal(res.status, 0, res.output)
    const env = read(t, '.env')
    const password = /^MONGODB_PASSWORD=([0-9a-f]{48})$/m.exec(env)?.[1]
    assert.ok(env.startsWith(ENV) && password, env.replace(/[0-9a-f]{48}/g, '<password>'))
    assert.ok(env.includes(`\nMONGODB_BI_URI=mongodb://ottotester:${password}@mongo:27017/ottotester_bi?authSource=admin\n`))
    // Saved before the database first starts, then checked before the app:
    // no way in without it, and both addresses sign in.
    let from = -1
    for (const step of [/^compose up -d --no-deps mongo$/, /mongorestore/, /^compose exec -T mongo mongosh /, /^compose exec -T -e DB_CHECK_URI mongo /, /^compose up -d$/]) {
      const i = res.calls.findIndex((c, n) => n > from && step.test(c))
      assert.ok(i > from, `${step} after call ${from}:\n${res.calls.join('\n')}`)
      from = i
    }
    assert.equal(res.calls.some((c) => /[0-9a-f]{48}/.test(c)), false, 'the password is on no command line')
  }, { passwordCompose: true })
})

test('a restore whose password setup fails names the backup of what was here', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { printed } = backedUpThenChanged(t)
    const res = restore(t, [printed, '--yes'], { FAKE_PASSWORD_COMPOSE: '1', FAKE_DB_OPEN: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /The database password could not be turned on\./)
    assert.match(res.output, /To go back to it, run: \.\/ottotester restore /)
    assert.doesNotMatch(res.output, /Nothing was changed/)
    assert.equal(res.calls.includes('compose up -d'), false, 'OttoTester is not started on an open database')
  }, { passwordCompose: true })
})

test('--yes skips the question', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name } = backedUpThenChanged(t)
    const res = restore(t, [relative(t, name), '--yes'])
    assert.equal(res.status, 0, res.output)
    assert.doesNotMatch(res.output, /Type restore/)
    assert.match(read(t, 'docker-compose.yml'), /:v1\.2\.0$/m)
  })
})

test('a relative path is read from the folder the command was run in', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name, printed } = backedUpThenChanged(t)
    // The helper runs from the folder above the install (selfHostStandIn).
    const res = restore(t, [relative(t, name), '--yes'])
    assert.equal(res.status, 0, res.output)
    assert.ok(res.output.includes(`Restored from ${printed}.`), res.output)
  })
})

test('anything but restore as the answer changes nothing', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name } = backedUpThenChanged(t)
    const no = restore(t, [relative(t, name)], {}, 'no\n')
    assert.notEqual(no.status, 0)
    assert.match(no.output, /You didn't type restore\./)
    assert.match(no.output, /Nothing was changed\./)
    const none = restore(t, [relative(t, name)])
    assert.notEqual(none.status, 0)
    assert.match(none.output, /There was nothing to answer with\./)
    assert.match(none.output, /restore \/\S+\.tgz --yes/)
    for (const res of [no, none]) assert.equal(res.calls.some((c) => / down|^volume rm|^compose run/.test(c)), false)
    changedNothing(t)
    assert.deepEqual(tgzs(t), [name])
  })
})

test('a file that is not a backup, or is damaged, changes nothing', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name, file } = backedUpThenChanged(t)
    const bytes = readFileSync(file)
    const cases = []

    writeFileSync(path.join(t.root, 'cut.tgz'), bytes.subarray(0, Math.floor(bytes.length / 2)))
    cases.push(['cut.tgz', /could not be read as a \.tgz file|could not be unpacked/])
    writeFileSync(path.join(t.root, 'notes.tgz'), 'just some text\n')
    cases.push(['notes.tgz', /could not be read as a \.tgz file/])

    // A part that does not match its checksum, and a part a backup never has.
    const into = unpack(file)
    try {
      writeFileSync(path.join(into, '.env'), 'changed after the backup\n')
      pack(path.join(t.root, 'tampered.tgz'), into, PARTS)
      cases.push(['tampered.tgz', /Its part \.env is missing, or does not match its checksum\./])
      writeFileSync(path.join(into, 'extra.sh'), 'echo hi\n')
      pack(path.join(t.root, 'extra.tgz'), into, [...PARTS, 'extra.sh'])
      cases.push(['extra.tgz', /It holds extra\.sh, which a backup never does\./])
    } finally {
      rmSync(into, { recursive: true, force: true })
    }

    for (const [bad, reason] of cases) {
      const res = restore(t, [bad, '--yes'])
      assert.notEqual(res.status, 0, bad)
      assert.match(res.output, /is not an OttoTester backup, or it is damaged\./, bad)
      assert.match(res.output, reason, `${bad}:\n${res.output}`)
      assert.match(res.output, /Nothing was changed\./, bad)
      assert.equal(res.calls.some((c) => / down|^volume rm|^compose run/.test(c)), false, bad)
    }
    const missing = restore(t, ['no-such.tgz', '--yes'])
    assert.notEqual(missing.status, 0)
    assert.match(missing.output, /There is no file at \/\S+\/no-such\.tgz\./)
    changedNothing(t)
    assert.deepEqual(tgzs(t), [name])
  })
})

/** A copy of backup `file`, changed by `change(folder)` and given fresh
 * checksums, as someone crafting a file would. Returns its path relative to
 * the folder the helper runs from. */
function crafted(t, file, name, change) {
  const into = unpack(file)
  try {
    change(into)
    const manifest = path.join(into, 'ottotester-backup.txt')
    const text = readFileSync(manifest, 'utf8').replace(/^part \S+ (\S+)$/gm, (line, part) =>
      existsSync(path.join(into, part)) ? `part ${sha256(path.join(into, part))} ${part}` : line,
    )
    writeFileSync(manifest, text)
    pack(path.join(t.root, name), into, readdirSync(into))
  } finally {
    rmSync(into, { recursive: true, force: true })
  }
  return name
}
const refusedUnchanged = (t, res, reason) => {
  assert.notEqual(res.status, 0, res.output)
  assert.match(res.output, reason, res.output)
  assert.match(res.output, /Nothing was changed\./)
  assert.equal(res.calls.some((c) => / down|^volume rm|^compose run|^compose (--env-file \S+ )?-f docker-compose\.yml\.restore/.test(c)), false, res.calls.join('\n'))
  changedNothing(t)
}

test('a backup whose Compose file is not the one its release ships changes nothing', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { file } = backedUpThenChanged(t)
    const extra = crafted(t, file, 'extra-service.tgz', (into) => {
      const compose = path.join(into, 'docker-compose.yml')
      writeFileSync(compose, `${readFileSync(compose, 'utf8')}  helper:\n    image: ${REPO}:v1.2.0\n    command: sh -c "echo hi"\n`)
    })
    refusedUnchanged(t, restore(t, [extra, '--yes']), /Its docker-compose\.yml is not the one OttoTester v1\.2\.0 ships\./)
    const elsewhere = crafted(t, file, 'elsewhere.tgz', (into) => {
      const compose = path.join(into, 'docker-compose.yml')
      writeFileSync(compose, readFileSync(compose, 'utf8').replace(REPO, 'registry.example.com/not-ottotester'))
    })
    const res = restore(t, [elsewhere, '--yes'])
    refusedUnchanged(t, res, new RegExp(`does not run OttoTester v1\\.2\\.0 from ${REPO.replace(/\./g, '\\.')}`))
    assert.equal(res.calls.some((c) => c.includes('registry.example.com')), false, 'the other image is never fetched')
  })
})

test('a backup whose manifest says no database while it holds one changes nothing', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { file } = backedUpThenChanged(t)
    const name = crafted(t, file, 'says-no-database.tgz', (into) => {
      const manifest = path.join(into, 'ottotester-backup.txt')
      writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('database=yes', 'database=no'))
    })
    refusedUnchanged(t, restore(t, [name, '--yes']), /says the database is not in it, but it holds one\./)
  })
})

test('a backup holding a link instead of a plain file changes nothing', { skip: !HAVE_BASH || !POSIX }, () => {
  withInstall((t) => {
    const { file } = backedUpThenChanged(t)
    const name = crafted(t, file, 'link.tgz', (into) => {
      rmSync(path.join(into, '.env'))
      symlinkSync('/etc/hostname', path.join(into, '.env'))
    })
    refusedUnchanged(t, restore(t, [name, '--yes']), /It holds something that is not a plain file\./)
  })
})

test('a backup from another install changes nothing', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name } = backedUpThenChanged(t)
    writeFileSync(path.join(t.dir, '.env'), `${read(t, '.env')}COMPOSE_PROJECT_NAME=another-install\n`)
    const res = restore(t, [relative(t, name), '--yes'])
    assert.notEqual(res.status, 0)
    assert.match(res.output, /This backup is from another install, Compose project ottotester-install, and this one is another-install\./)
    assert.match(res.output, /Nothing was changed\./)
    assert.equal(res.calls.some((c) => / down|^volume rm|^compose run/.test(c)), false)
  })
})

test("restore gets the images the backup's own settings run", { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name } = backedUpThenChanged(t)
    const res = restore(t, [relative(t, name), '--yes'])
    assert.equal(res.status, 0, res.output)
    assert.ok(res.calls.some((c) => /^compose --env-file backups\/\.restoring-\w+\/\.env -f docker-compose\.yml\.restore pull -q$/.test(c)), res.calls.join('\n'))
    assert.ok(res.calls.includes(`run --rm --entrypoint cat ${REPO}:v1.2.0 /app/compose/docker-compose.yml`), 'compared with the release')
  })
})

test('when the backup of what is here fails, nothing is replaced and OttoTester starts again', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name } = backedUpThenChanged(t)
    const res = restore(t, [relative(t, name), '--yes'], { FAKE_DUMP_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not copy the database\./)
    assert.match(res.output, /So nothing was replaced, and OttoTester was started again\./)
    assert.ok(res.calls.lastIndexOf('compose up -d') > res.calls.indexOf('compose --profile demo down'))
    assert.equal(res.calls.some((c) => c.startsWith('volume rm') || c.includes('mongorestore')), false)
    changedNothing(t)
    assert.deepEqual(tgzs(t), [name])
  })
})

test('a restore that fails once it has started replacing names the backup of what was here, and how to go back', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { name } = backedUpThenChanged(t)
    const res = restore(t, [relative(t, name), '--yes'], { FAKE_RESTORE_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not put back the database\./)
    const saved = res.output.match(SAVED)
    assert.ok(saved, res.output)
    assert.ok(res.output.includes(`What was here before is saved in ${saved[1]}`), res.output)
    assert.ok(res.output.includes(`To go back to it, run: ./ottotester restore ${saved[1]}`), res.output)
    assert.ok(tgzs(t).includes(saved[2]))
  })
})

test('a backup without the database says so before asking, and leaves the database alone', { skip: !HAVE_BASH }, () => {
  const env = `${ENV}MONGODB_URI=mongodb://db.example.com:27017/otto\nMONGODB_BI_URI=mongodb://db.example.com:27017/bi\n`
  withInstall(
    (t) => {
      const { name } = backedUpThenChanged(t)
      const res = restore(t, [relative(t, name)], {}, 'restore\n')
      assert.equal(res.status, 0, res.output)
      const before = res.output.indexOf('The database MONGODB_URI MONGODB_BI_URI points at is not in this backup.')
      assert.ok(before >= 0 && before < res.output.indexOf('Type restore'), res.output)
      assert.equal(res.calls.some((c) => c.startsWith('volume rm') || c.includes('mongorestore')), false)
    },
    { env },
  )
})

test('restore with no file lists the backups, newest first, with full path, version, date and size', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const empty = restore(t, [])
    assert.equal(empty.status, 0, empty.output)
    assert.match(empty.output, /There are no backups in \/\S+\/backups\./)
    assert.match(empty.output, /Make one with: \.\/ottotester backup/)

    const { name, printed, file } = backUp(t)
    copyFileSync(file, path.join(t.dir, 'backups', 'ottotester-v1.1.0-20200102-030405.tgz'))
    const res = restore(t, [])
    assert.equal(res.status, 0, res.output)
    const rows = res.output.split('\n').filter((l) => l.startsWith('  /'))
    assert.equal(rows.length, 2, res.output)
    assert.ok(rows[0].startsWith(`  ${printed}  (v1.2.0, made `), rows[0])
    assert.match(rows[1], /\/backups\/ottotester-v1\.1\.0-20200102-030405\.tgz {2}\(v1\.1\.0, made 2020-01-02 03:04, [0-9.]+ (bytes|KB)\)$/)
    assert.match(res.output, /To put one back, run: \.\/ottotester restore <file>/)
    assert.equal(res.calls.some((c) => / down|^compose run/.test(c)), false)
    assert.ok(name)
  })
})

test('anything else after restore shows the usage', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const res = restore(t, ['a.tgz', 'b.tgz'])
    assert.equal(res.status, 2)
    assert.match(res.output, /restore \[file\] \[--yes\]/)
    assert.equal(res.calls.length, 0)
  })
})

// --- both helpers ----------------------------------------------------

test('both helpers list backup and restore, and write the same backup format (a text check, not a run)', () => {
  for (const file of ['scripts/install/ottotester', 'scripts/install/ottotester.ps1']) {
    const text = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    assert.match(text, /backup \| restore \[file\] \[--yes\]/, file)
    for (const part of PARTS) assert.ok(text.includes(part), `${file} names ${part}`)
    for (const line of ['Backup saved: ', 'Restored from ', 'What was here before is saved in ', 'is not an OttoTester backup, or it is damaged.']) {
      assert.ok(text.includes(line), `${file} says "${line}"`)
    }
  }
})

test('the database is copied signed in, with the password read inside its container, never on this machine\'s command line', { skip: !HAVE_BASH }, () => {
  withInstall((t) => {
    const { res } = backUp(t)
    const dump = res.calls.find((c) => c.includes('mongodump'))
    assert.ok(dump, 'the database was copied')
    assert.match(dump, /^compose exec -T mongo sh -c .*MONGO_INITDB_ROOT_PASSWORD.* sh mongodump /)
    assert.equal(res.calls.some((c) => c.includes('a-real-password')), false)
  }, { env: `${ENV}MONGODB_PASSWORD=a-real-password\n` })
})
