/**
 * `./ottotester update`, the self-host helper's update command
 * (scripts/install/ottotester).
 *
 * Runs the real helper in a scratch install folder, with stand-ins for
 * `docker`, `curl` and `sleep` first on the PATH (shared with the uninstall
 * tests, in selfHostStandIn.mjs). The stand-in Docker logs
 * every call and answers like a release image would; the stand-in curl
 * says the app answers only while the Compose file names the version the
 * test calls healthy. That is enough to check the promises the helper
 * makes: a failed download changes nothing, a new version that never
 * answers is replaced by the previous one and never confirmed, one that
 * answers is confirmed, and an update that can't be undone backs up first
 * (or, with a database outside the install, needs --yes).
 *
 * What these cannot show is the real database surviving a rollback after
 * the new version's startup updates ran. That rests on the version check's
 * own tests (pending vs committed) and was checked by hand on real images.
 *
 * Needs bash, which the CI runner and Git for Windows both have; skips
 * otherwise.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { HAVE_BASH, HELPER, REPO, REPO_ROOT, install, runHelper } from './selfHostStandIn.mjs'

const update = (t, args, fake) => runHelper(t, 'update', args, fake)

const composeIn = (dir) => readFileSync(path.join(dir, 'docker-compose.yml'), 'utf8')
const leftovers = (dir) =>
  ['docker-compose.yml.new', 'docker-compose.yml.previous', 'ottotester.new', 'LICENSE.new'].filter((f) => existsSync(path.join(dir, f)))

test('the files the helpers copy out of the image are plain ASCII', () => {
  // The PowerShell helper and installer read them through Docker's output,
  // which Windows decodes in the local code page, and Windows PowerShell
  // 5.1 reads a script without a byte-order mark the same way. Any other
  // character arrives garbled.
  for (const file of ['docker-compose.yml', 'scripts/install/ottotester', 'scripts/install/ottotester.ps1']) {
    const lines = readFileSync(path.join(REPO_ROOT, file), 'utf8').split('\n')
    const bad = lines.findIndex((l) => /[^\x00-\x7f]/.test(l))
    assert.equal(bad, -1, `${file}:${bad + 1} has a character that is not ASCII`)
  }
})

test('a failed download changes nothing', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_PULL_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not download/)
    assert.match(res.output, /Nothing was changed\./)
    assert.match(composeIn(t.dir), /:v1\.2\.0$/m)
    assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), t.helperBefore)
    assert.equal(res.calls.some((c) => c.startsWith('compose up')), false)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a new version that never answers is replaced by the previous one, and never confirmed', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_HEALTHY: 'v1.2.0' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /back on v1\.2\.0/)
    assert.match(composeIn(t.dir), /:v1\.2\.0$/m)
    assert.equal(res.calls.filter((c) => c === 'compose up -d').length, 2, 'started the new version, then the previous one')
    assert.equal(res.calls.some((c) => c.includes('version.js commit')), false)
    assert.match(readFileSync(path.join(t.dir, 'update-to-v1.3.0.log'), 'utf8'), /the new version's log/)
    assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), t.helperBefore)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a new version that answers is confirmed, and the helper moves with it', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /OttoTester v1\.3\.0 is running/)
    assert.match(composeIn(t.dir), /:v1\.3\.0$/m)
    const up = res.calls.indexOf('compose up -d')
    const commit = res.calls.findIndex((c) => c.includes('version.js commit'))
    assert.ok(up >= 0 && commit > up, 'confirmed after it started')
    assert.match(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), /new helper/)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('the stack downloads through the new Compose file, so each service gets its own platform', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.ok(res.calls.includes('compose -f docker-compose.yml.new pull -q'))
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('offline, images already on the machine are used, and a missing one changes nothing', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const ok = update(t, [], { FAKE_COMPOSE_PULL_FAIL: '1', FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(ok.status, 0, ok.output)
    assert.ok(ok.calls.includes(`image inspect ${REPO}:v1.3.0`))
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
  const u = install()
  try {
    const res = update(u, [], { FAKE_COMPOSE_PULL_FAIL: '1', FAKE_MISSING: ':v1.3.0', FAKE_HEALTHY: 'v1.3.0' })
    // The exact name is missing, so it is given to the downloaded newest
    // release; here the stand-in tag succeeds and the update goes ahead.
    assert.ok(res.calls.includes(`tag ${REPO}:latest ${REPO}:v1.3.0`))
    assert.equal(res.status, 0, res.output)
  } finally {
    rmSync(u.root, { recursive: true, force: true })
  }
  const v = install()
  try {
    const res = update(v, [], { FAKE_COMPOSE_PULL_FAIL: '1', FAKE_MISSING: ':v1.3.0', FAKE_TAG_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not download .*:v1.3.0/)
    assert.match(res.output, /Nothing was changed./)
    assert.match(composeIn(v.dir), /:v1.2.0$/m)
    assert.equal(res.calls.some((c) => c.startsWith('compose up')), false)
    assert.deepEqual(leftovers(v.dir), [])
  } finally {
    rmSync(v.root, { recursive: true, force: true })
  }
})

test('each check that the app answers gives up after 5 seconds', { skip: !HAVE_BASH }, () => {
  // A server that takes the connection and never replies must not hold
  // the five-minute window open.
  const t = install()
  try {
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    const checks = res.calls.filter((c) => c.startsWith('curl '))
    assert.ok(checks.length > 0)
    for (const c of checks) assert.match(c, /--max-time 5/)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

// The backups an update made, by file name.
const backupsIn = (dir) => {
  const folder = path.join(dir, 'backups')
  return existsSync(folder) ? readdirSync(folder).filter((f) => f.endsWith('.tgz')) : []
}
const savedLine = /^Backup saved: (\/\S+\/backups\/(ottotester-v1\.2\.0-\d{8}-\d{6}\.tgz)) \(.+\)$/m

test('an update that can not be undone backs up first, names the backup, then updates', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_OLDEST: 'v1.3.0', FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.doesNotMatch(res.output, /Back up first/)
    const saved = res.output.match(savedLine)
    assert.ok(saved, `names the backup:\n${res.output}`)
    assert.deepEqual(backupsIn(t.dir), [saved[2]])
    assert.ok(res.output.indexOf(saved[0]) < res.output.indexOf('Restarting on v1.3.0'), 'backed up before the restart')
    const dump = res.calls.findIndex((c) => c.includes('mongodump'))
    const up = res.calls.indexOf('compose up -d')
    assert.ok(dump >= 0 && up > dump, 'the database was copied before the new version started')
    assert.match(composeIn(t.dir), /:v1\.3\.0$/m)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an update that can be undone makes no backup', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.equal(res.calls.some((c) => c.includes('mongodump') || c.startsWith('compose pause')), false)
    assert.deepEqual(backupsIn(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a backup that fails stops the update, and nothing changes', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_OLDEST: 'v1.3.0', FAKE_HEALTHY: 'v1.3.0', FAKE_DUMP_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not copy the database\./)
    assert.match(res.output, /So nothing was updated\. OttoTester is still on v1\.2\.0\./)
    assert.match(composeIn(t.dir), /:v1\.2\.0$/m)
    assert.equal(res.calls.some((c) => c.startsWith('compose up')), false)
    assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), t.helperBefore)
    assert.deepEqual(backupsIn(t.dir), [])
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an update that can not be undone, with a database outside the install, still needs --yes', { skip: !HAVE_BASH }, () => {
  const t = install({ env: 'OTTOTESTER_PORT=8090\nMONGODB_URI=mongodb://otto:s3cret@db.example.com:27017/otto\n' })
  try {
    const res = update(t, [], { FAKE_OLDEST: 'v1.3.0', FAKE_HEALTHY: 'v1.3.0' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /can't be undone automatically/)
    assert.match(res.output, /The database MONGODB_URI points at is outside this install/)
    assert.match(res.output, /Back it up where it lives, then run: \.\/ottotester update v1\.3\.0 --yes/)
    assert.doesNotMatch(res.output, /s3cret|db\.example\.com/)
    assert.match(composeIn(t.dir), /:v1\.2\.0$/m)
    assert.equal(res.calls.some((c) => c.startsWith('compose up') || c.includes('mongodump')), false)
    assert.deepEqual(leftovers(t.dir), [])

    const yes = update(t, ['--yes'], { FAKE_OLDEST: 'v1.3.0', FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(yes.status, 0, yes.output)
    assert.match(yes.output, savedLine)
    assert.match(composeIn(t.dir), /:v1\.3\.0$/m)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a new version that never answers, after an update that can not be undone, is left in place and names the restore', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, [], { FAKE_OLDEST: 'v1.3.0' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /left in place/)
    const saved = res.output.match(savedLine)
    assert.ok(saved, res.output)
    assert.ok(res.output.includes(`To go back to v1.2.0, run: ./ottotester restore ${saved[1]}`), res.output)
    assert.match(composeIn(t.dir), /:v1\.3\.0$/m)
    assert.equal(res.calls.filter((c) => c === 'compose up -d').length, 1)
    assert.equal(res.calls.some((c) => c.includes('version.js commit')), false)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an exact version is the one downloaded', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, ['v1.3.0'], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.ok(res.calls.includes(`pull -q ${REPO}:v1.3.0`))
    assert.equal(res.calls.some((c) => c.includes(':latest')), false)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an older version is refused, and nothing changes', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = update(t, ['v1.1.0'], { FAKE_NEW: 'v1.1.0', FAKE_HEALTHY: 'v1.1.0' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /older than the installed v1\.2\.0/)
    assert.match(composeIn(t.dir), /:v1\.2\.0$/m)
    assert.equal(res.calls.some((c) => c.startsWith('compose up')), false)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

// The license in the install folder: the terms of the version that runs.
// The stand-in prints "License for <image>" for each image's license.
const licenseIn = (dir) => {
  const file = path.join(dir, 'LICENSE')
  return existsSync(file) ? readFileSync(file, 'utf8') : null
}
const putLicense = (dir, image) => writeFileSync(path.join(dir, 'LICENSE'), `License for ${image}
`)

test("a successful update copies the new version's license into the install folder", { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    putLicense(t.dir, `${REPO}:v1.2.0`)
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.equal(licenseIn(t.dir), `License for ${REPO}:v1.3.0
`)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test("an update that goes back keeps the previous version's license", { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    putLicense(t.dir, `${REPO}:v1.2.0`)
    const res = update(t, [], { FAKE_HEALTHY: 'v1.2.0' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /back on v1\.2\.0/)
    assert.equal(licenseIn(t.dir), `License for ${REPO}:v1.2.0
`)
    assert.equal(res.calls.some((c) => c.startsWith(`run --rm --entrypoint sh ${REPO}:v1.3.0`)), false, "never read the rejected version's license")
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an update to the version already installed still copies its license', { skip: !HAVE_BASH }, () => {
  // An older helper may have run the update that put this one here, and it
  // knew nothing about the file.
  const t = install()
  try {
    const res = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /already on v1\.2\.0/)
    assert.equal(licenseIn(t.dir), `License for ${REPO}:v1.2.0
`)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a version with no license leaves no license file behind', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    putLicense(t.dir, `${REPO}:v1.2.0`)
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0', FAKE_LICENSE: 'absent' })
    assert.equal(res.status, 0, res.output)
    assert.equal(licenseIn(t.dir), null)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a license that can not be read keeps the file there was, and the update still finishes', { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    putLicense(t.dir, `${REPO}:v1.2.0`)
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0', FAKE_LICENSE: 'fail' })
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /OttoTester v1\.3\.0 is running/)
    assert.match(res.output, /Could not update the license file, LICENSE\. The one already here was kept\./)
    assert.equal(licenseIn(t.dir), `License for ${REPO}:v1.2.0
`)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a license file that can not be written keeps the one there was, and the update still finishes', { skip: !HAVE_BASH }, () => {
  // A directory where LICENSE.new would go: writing the copy fails, and so
  // does removing it afterwards. The helper runs with set -e, so either
  // failure would stop it if it weren't guarded.
  const t = install()
  try {
    putLicense(t.dir, `${REPO}:v1.2.0`)
    mkdirSync(path.join(t.dir, 'LICENSE.new'))
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /OttoTester v1\.3\.0 is running/)
    assert.match(res.output, /Could not update the license file, LICENSE\. The one already here was kept\./)
    assert.equal(licenseIn(t.dir), `License for ${REPO}:v1.2.0
`)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test("start copies the running version's license when the folder has none", { skip: !HAVE_BASH }, () => {
  const t = install()
  try {
    const res = runHelper(t, 'start', [], { FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(res.status, 0, res.output)
    assert.equal(licenseIn(t.dir), `License for ${REPO}:v1.2.0
`)
    assert.deepEqual(leftovers(t.dir), [])
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('the installers and both helpers use the same command to read the license (a text check, not a run)', () => {
  // install.sh and install.ps1 run once, before any helper exists, so the
  // tests above can't reach them. This pins that all four read the license
  // with the same command, whose exit 3 means "this image has none".
  const read = "if [ -f /app/LICENSE ]; then cat /app/LICENSE; else exit 3; fi"
  for (const file of ['scripts/install/install.sh', 'scripts/install/install.ps1', 'scripts/install/ottotester', 'scripts/install/ottotester.ps1']) {
    const text = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    assert.ok(text.includes(read), `${file} does not read the license with the shared command`)
    assert.ok(text.includes('LICENSE.new'), `${file} does not copy the license through LICENSE.new`)
  }
})

// An install from before database passwords. Its helper was the old one,
// which updated it without one, so the new helper turns it on the next time
// it runs: .env first (in one step), then sign-in is checked.
const OLD_ENV = 'OTTOTESTER_PORT=8090\nMONGODB_URI=mongodb://mongo:27017/ottotester\nMONGODB_BI_URI=mongodb://mongo:27017/ottotester_bi\n'
const envIn = (dir) => readFileSync(path.join(dir, '.env'), 'utf8')
const signedIn = (env, db) => {
  const password = /^MONGODB_PASSWORD=([0-9a-f]{48})$/m.exec(env)?.[1]
  return password !== undefined && env.includes(`\n${db === 'ottotester' ? 'MONGODB_URI' : 'MONGODB_BI_URI'}=mongodb://ottotester:${password}@mongo:27017/${db}?authSource=admin\n`)
}

test('an update to the version already installed turns on the database password, writing signed-in addresses an older release reads too', { skip: !HAVE_BASH }, () => {
  const t = install({ env: OLD_ENV })
  try {
    const res = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /The database password is saved in \.env as MONGODB_PASSWORD\./)
    const env = envIn(t.dir)
    assert.ok(signedIn(env, 'ottotester') && signedIn(env, 'ottotester_bi'), env.replace(/[0-9a-f]{48}/g, '<password>'))
    // The passwordless addresses are replaced, not left beside them.
    assert.doesNotMatch(env, /mongodb:\/\/mongo:27017/)
    // Then the database is started with it, an unsigned connection is
    // refused, and both addresses sign in, before OttoTester restarts.
    const mongo = res.calls.indexOf('compose up -d --no-deps mongo')
    const unsigned = res.calls.findIndex((c) => c.startsWith('compose exec -T mongo mongosh'))
    const check = res.calls.findIndex((c) => c.startsWith('compose exec -T -e DB_CHECK_URI mongo'))
    const up = res.calls.lastIndexOf('compose up -d')
    assert.ok(mongo >= 0 && unsigned > mongo && check > unsigned && up > check, res.calls.join('\n'))
    assert.equal(res.calls.some((c) => /[0-9a-f]{48}/.test(c)), false, 'the password is on no command line')
    assert.equal(existsSync(path.join(t.dir, '.env.new')), false)

    // A second run changes nothing in .env, checks again, and brings
    // OttoTester up: a run cut off after saving the password, before the
    // restart, is finished this way.
    const again = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(again.status, 0, again.output)
    assert.equal(envIn(t.dir), env)
    assert.ok(again.calls.includes('compose up -d'), 'brought OttoTester up with the saved password')
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('a database that still lets anyone in stops the run, and the next run carries on', { skip: !HAVE_BASH }, () => {
  const t = install({ env: OLD_ENV })
  try {
    const res = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0', FAKE_DB_OPEN: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /still lets anyone in without its password/)
    const env = envIn(t.dir)
    assert.ok(signedIn(env, 'ottotester'), 'the password stays saved for the next run')
    const again = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(again.status, 0, again.output)
    assert.equal(envIn(t.dir), env)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an update to a new version turns the password on before the new version starts', { skip: !HAVE_BASH }, () => {
  const t = install({ env: OLD_ENV })
  try {
    const res = update(t, [], { FAKE_HEALTHY: 'v1.3.0' })
    assert.equal(res.status, 0, res.output)
    assert.ok(signedIn(envIn(t.dir), 'ottotester'))
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

// An install on v1.1.46 updates with the helper it has, which knows nothing
// of passwords. That helper starts the new release on the open database,
// confirms it, and only then puts the new helper in place. A confirmed
// release then won't start on an open database (the stand-in app refuses
// like the server), and the new helper's start fixes it. A copy of the
// v1.1.46 helper is kept with the tests, since CI checks out no history.
const V1_1_46_HELPER = path.join(REPO_ROOT, 'scripts/__tests__/fixtures/ottotester-v1.1.46')

test('an install updated by the v1.1.46 helper comes up, gets the new helper, and start turns the password on', { skip: !HAVE_BASH }, () => {
  const t = install({ env: OLD_ENV })
  try {
    writeFileSync(path.join(t.dir, 'ottotester'), readFileSync(V1_1_46_HELPER, 'utf8'))
    const fake = { FAKE_NEW: 'v1.3.0', FAKE_HEALTHY: 'v1.3.0', FAKE_HELPER: HELPER }
    const first = update(t, [], fake)
    assert.equal(first.status, 0, first.output)
    // The new release answered on the open database, was confirmed, and the
    // new helper replaced the old one.
    assert.ok(first.calls.includes('compose exec -T app node dist/scripts/version.js commit'), first.calls.join('\n'))
    assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), readFileSync(HELPER, 'utf8'))
    assert.doesNotMatch(envIn(t.dir), /MONGODB_PASSWORD/)

    // Restarted now, the confirmed release refuses the open database: the
    // app never answers.
    const restarted = runHelper(t, 'start', [], { ...fake, FAKE_RUNNING: '' })
    assert.ok(signedIn(envIn(t.dir), 'ottotester') && signedIn(envIn(t.dir), 'ottotester_bi'), 'start saved the password')
    assert.equal(restarted.status, 0, restarted.output)
    // The database turns away a request without the password, and lets the
    // same request in with it; the app answers after that.
    const unsigned = restarted.calls.findIndex((c) => c.startsWith('compose exec -T mongo mongosh'))
    const signed = restarted.calls.findIndex((c) => c.startsWith('compose exec -T -e DB_CHECK_URI mongo'))
    const up = restarted.calls.lastIndexOf('compose up -d')
    assert.ok(unsigned >= 0 && signed > unsigned && up > signed, restarted.calls.join('\n'))
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('the stand-in database and app follow the password: open before it, closed after, and a confirmed release refuses an open one', { skip: !HAVE_BASH }, () => {
  const t = install({ env: OLD_ENV })
  try {
    writeFileSync(path.join(t.dir, 'ottotester'), readFileSync(V1_1_46_HELPER, 'utf8'))
    const fake = { FAKE_NEW: 'v1.3.0', FAKE_HEALTHY: 'v1.3.0', FAKE_HELPER: HELPER }
    assert.equal(update(t, [], fake).status, 0)
    // The old helper again, after the release is confirmed: it can't bring
    // the app up on the open database, so it goes back and fails.
    writeFileSync(path.join(t.dir, 'ottotester'), readFileSync(V1_1_46_HELPER, 'utf8'))
    writeFileSync(path.join(t.dir, 'docker-compose.yml'), `name: ottotester-install\nservices:\n  app:\n    image: ${REPO}:v1.2.0\n`)
    const stuck = update(t, [], fake)
    assert.notEqual(stuck.status, 0, stuck.output)
    assert.match(stuck.output, /did not start/)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('the built-in database is known by any spelling the server knows it by, and gets its password', { skip: !HAVE_BASH }, () => {
  const t = install({ env: 'OTTOTESTER_PORT=8090\nMONGODB_URI=mongodb://MONGO\nMONGODB_BI_URI=mongodb://ottotester@mongo:27017?directConnection=true\n' })
  try {
    const res = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(res.status, 0, res.output)
    const env = envIn(t.dir)
    assert.ok(signedIn(env, 'ottotester') && signedIn(env, 'ottotester_bi'), env.replace(/[0-9a-f]{48}/g, '<password>'))
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('an install whose databases are both outside it gets no password', { skip: !HAVE_BASH }, () => {
  const env = 'OTTOTESTER_PORT=8090\nMONGODB_URI=mongodb://u:p@db.example.com:27017/a\nMONGODB_BI_URI=mongodb://u:p@db.example.com:27017/b\n'
  const t = install({ env })
  try {
    const res = update(t, [], { FAKE_NEW: 'v1.2.0', FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(res.status, 0, res.output)
    assert.equal(envIn(t.dir), env)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('start turns the password on too', { skip: !HAVE_BASH }, () => {
  const t = install({ env: OLD_ENV })
  try {
    const res = runHelper(t, 'start', [], { FAKE_HEALTHY: 'v1.2.0' })
    assert.equal(res.status, 0, res.output)
    assert.ok(signedIn(envIn(t.dir), 'ottotester'))
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
})
