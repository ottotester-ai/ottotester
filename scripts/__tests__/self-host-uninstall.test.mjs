/**
 * `./ottotester uninstall`, the self-host helper's remove-everything command
 * (scripts/install/ottotester).
 *
 * Runs the real helper in a scratch install against the shared stand-in
 * Docker (selfHostStandIn.mjs), so these check the command's flow: the
 * warning and the question, --yes, nothing to answer with, the order of
 * Docker calls, an outside database named as kept without its address, a
 * shared image kept, and a failed step keeping the helper and .env so
 * running it again finishes the job.
 *
 * What they cannot show is a container, volume, image or root-owned file
 * actually going: the stand-in reports success without changing anything.
 * That was checked by hand with real Docker. The PowerShell helper is not
 * run here at all; nothing in CI runs it.
 *
 * Needs bash, which the CI runner and Git for Windows both have; skips
 * otherwise.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { HAVE_BASH, REPO, REPO_ROOT, install, runHelper } from './selfHostStandIn.mjs'

const IMAGES = `${REPO}:v1.2.0 ${REPO}-embeddings:v1.2.0 mongo:7.0.31`
const VOLUMES = 'ottotester-install_mongo-data ottotester-install_clamav-data'
const uninstall = (t, args, fake = {}, input = '') =>
  runHelper(t, 'uninstall', args, { FAKE_IMAGES: IMAGES, FAKE_VOLUMES: VOLUMES, ...fake }, input)
const removedAnything = (calls) => calls.some((c) => / down |^volume rm|^rmi |^compose run/.test(c))

function withInstall(opts, fn) {
  const t = install(opts)
  try {
    fn(t)
  } finally {
    rmSync(t.root, { recursive: true, force: true })
  }
}

test('warns that the data goes for good, points to update, and asks before anything', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    const res = uninstall(t, [], {}, 'nope\n')
    assert.notEqual(res.status, 0)
    assert.match(res.output, /its database, with every test, run and upload \(Docker volume ottotester-install_mongo-data\)/)
    assert.match(res.output, /It can't be undone, and the data can't be got back\./)
    assert.match(res.output, /To move to a new version instead, run \.\/ottotester update\. It keeps everything\./)
    assert.match(res.output, /Type delete to remove it/)
    assert.match(res.output, /You didn't type delete\./)
    assert.match(res.output, /Nothing was changed\./)
    assert.equal(removedAnything(res.calls), false)
    assert.equal(res.calls.some((c) => c.includes(' stop')), false)
    assert.ok(existsSync(path.join(t.dir, 'data', 'report.html')))
  })
})

test('with nothing to answer with and no --yes, it changes nothing', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    const res = uninstall(t, [])
    assert.notEqual(res.status, 0)
    assert.match(res.output, /There was nothing to answer with\./)
    assert.match(res.output, /uninstall --yes/)
    assert.equal(removedAnything(res.calls), false)
    assert.ok(existsSync(t.dir))
  })
})

test('typing delete removes it: stop, clear the saved files, remove, then the folder', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    const res = uninstall(t, [], {}, 'delete\n')
    assert.equal(res.status, 0, res.output)
    const at = (pattern) => res.calls.findIndex((c) => pattern.test(c))
    const stop = at(/^compose --profile demo stop$/)
    const clear = at(/^compose run --rm --no-deps -T --user 0 --entrypoint sh app -c find \/data -mindepth 1 -delete$/)
    const down = at(/^compose --profile demo down -v --remove-orphans$/)
    assert.ok(stop >= 0 && clear > stop && down > clear, `stop, then clear, then remove:\n${res.calls.join('\n')}`)
    for (const v of VOLUMES.split(' ')) assert.ok(res.calls.includes(`volume rm ${v}`), v)
    for (const i of IMAGES.split(' ')) assert.ok(res.calls.includes(`rmi ${i}`), i)
    assert.match(res.output, /Removed its containers, volumes and images\./)
    assert.match(res.output, /To install it again: curl -fsSL https:\/\/docs\.ottotester\.ai\/install\.sh \| bash/)
    assert.equal(existsSync(t.dir), false, 'the install folder is gone')
  })
})

test('--yes skips the question but still warns', { skip: !HAVE_BASH }, () => {
  withInstall({}, (t) => {
    const res = uninstall(t, ['--yes'])
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /can't be undone/)
    assert.doesNotMatch(res.output, /Type delete/)
    assert.equal(existsSync(t.dir), false)
  })
})

test("removes OttoTester's own images under every name, and other suppliers' only under the Compose file's", { skip: !HAVE_BASH }, () => {
  // The installer downloads `latest` and names it after the release, and an
  // update leaves the older release behind.
  withInstall({}, (t) => {
    const res = uninstall(t, ['--yes'], {
      FAKE_OTHER_IMAGES: `${REPO}:latest ${REPO}:v1.1.0 ${REPO}-demo:v1.2.0 mongo:7.0.30 someone/else:1`,
    })
    assert.equal(res.status, 0, res.output)
    for (const i of [`${REPO}:latest`, `${REPO}:v1.1.0`, `${REPO}-demo:v1.2.0`, 'mongo:7.0.31']) {
      assert.ok(res.calls.includes(`rmi ${i}`), i)
    }
    assert.equal(res.calls.includes('rmi mongo:7.0.30'), false)
    assert.equal(res.calls.includes('rmi someone/else:1'), false)
  })
})

test('removes the volume older installs left, which the Compose file no longer names', { skip: !HAVE_BASH }, () => {
  withInstall({}, (t) => {
    const res = uninstall(t, ['--yes'], { FAKE_OLD_VOLUMES: 'ottotester-install_embeddings-data' })
    assert.equal(res.status, 0, res.output)
    assert.ok(res.calls.includes('volume rm ottotester-install_embeddings-data'))
  })
})

test('keeps a database outside the install, and never prints its address', { skip: !HAVE_BASH }, () => {
  const env = 'MONGODB_URI=mongodb://admin:secret@db.example.com:27017/ottotester\nMONGODB_BI_URI=mongodb://mongo:27017/ottotester_bi\n'
  withInstall({ env }, (t) => {
    const res = uninstall(t, ['--yes'])
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /The database MONGODB_URI points at is outside this install, and is kept\./)
    assert.match(res.output, /Kept the database MONGODB_URI points at, outside this install\./)
    assert.doesNotMatch(res.output, /db\.example\.com|secret/)
    assert.doesNotMatch(res.output, /MONGODB_BI_URI points/)
  })
})

test('keeps an image another container uses, removes the rest, and says so', { skip: !HAVE_BASH }, () => {
  withInstall({}, (t) => {
    const res = uninstall(t, ['--yes'], { FAKE_SHARED: 'mongo:7.0.31' })
    assert.equal(res.status, 0, res.output)
    assert.equal(res.calls.includes('rmi mongo:7.0.31'), false)
    assert.ok(res.calls.includes(`rmi ${REPO}:v1.2.0`))
    assert.match(res.output, /Kept the image mongo:7\.0\.31: another container on this machine uses it\./)
    assert.equal(existsSync(t.dir), false)
  })
})

test('any other failure stops with what is left, keeps the helper and .env, and a second run finishes', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    const first = uninstall(t, ['--yes'], { FAKE_RMI_FAIL: `${REPO}:v1.2.0`, FAKE_SHARED: 'mongo:7.0.31' })
    assert.notEqual(first.status, 0)
    assert.match(first.output, /Could not remove everything\. Still here:/)
    assert.match(first.output, new RegExp(`image ${REPO}:v1\\.2\\.0`))
    // An image kept on purpose is named in the failure too.
    assert.match(first.output, /image mongo:7\.0\.31, kept on purpose: another container uses it/)
    assert.match(first.output, /This helper and \.env are kept\. Run \.\/ottotester uninstall again to finish\./)
    assert.doesNotMatch(first.output, /Removed its containers/)
    assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), t.helperBefore)
    assert.ok(existsSync(path.join(t.dir, '.env')))

    const second = uninstall(t, ['--yes'])
    assert.equal(second.status, 0, second.output)
    assert.equal(existsSync(t.dir), false)
  })
})

test('a Docker that stops answering after the stop is never reported as success', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    const res = uninstall(t, ['--yes'], { FAKE_DOWN_AFTER_STOP: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /its containers: Docker didn't answer, so they can't be checked/)
    assert.match(res.output, /its volumes: Docker didn't answer, so they can't be checked/)
    assert.doesNotMatch(res.output, /Removed its containers|OttoTester is gone/)
    assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), t.helperBefore)
    assert.ok(existsSync(path.join(t.dir, '.env')))
  })
})

// A folder whose contents can't be deleted. Only on Linux and macOS, as a
// user other than root: Windows ignores the permission, and root ignores
// it everywhere.
const CAN_LOCK = HAVE_BASH && process.platform !== 'win32' && process.getuid?.() !== 0

test('a file that will not delete leaves the helper and .env for a second run', { skip: !CAN_LOCK }, () => {
  withInstall({}, (t) => {
    const locked = path.join(t.dir, 'locked')
    mkdirSync(locked)
    writeFileSync(path.join(locked, 'kept.txt'), 'x')
    chmodSync(locked, 0o555)
    try {
      const res = uninstall(t, ['--yes'])
      assert.notEqual(res.status, 0)
      assert.match(res.output, /Could not delete everything in .*\. Still there:/)
      assert.match(res.output, /locked/)
      assert.match(res.output, /This helper and \.env are kept\./)
      assert.equal(readFileSync(path.join(t.dir, 'ottotester'), 'utf8'), t.helperBefore)
      assert.ok(existsSync(path.join(t.dir, '.env')))
      assert.ok(existsSync(path.join(t.dir, 'docker-compose.yml')))

      chmodSync(locked, 0o755)
      const second = uninstall(t, ['--yes'])
      assert.equal(second.status, 0, second.output)
      assert.equal(existsSync(t.dir), false)
    } finally {
      if (existsSync(locked)) chmodSync(locked, 0o755)
    }
  })
})

test('a container that will not go is a failure too', { skip: !HAVE_BASH }, () => {
  withInstall({}, (t) => {
    const res = uninstall(t, ['--yes'], { FAKE_LEFT_CONTAINERS: 'abc123' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /containers of ottotester-install/)
    assert.ok(existsSync(path.join(t.dir, 'ottotester')))
  })
})

test('when OttoTester can not be stopped, nothing is removed', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    const res = uninstall(t, ['--yes'], { FAKE_STOP_FAIL: '1' })
    assert.notEqual(res.status, 0)
    assert.match(res.output, /Could not stop OttoTester\. Is Docker running\?/)
    assert.match(res.output, /Nothing was removed\./)
    assert.equal(removedAnything(res.calls), false)
    assert.ok(existsSync(path.join(t.dir, 'data', 'report.html')))
  })
})

test('keeps backups/ and the folder around it, names its full path, and says how to restore', { skip: !HAVE_BASH }, () => {
  withInstall({ data: true }, (t) => {
    mkdirSync(path.join(t.dir, 'backups'))
    writeFileSync(path.join(t.dir, 'backups', 'ottotester-v1.2.0-20261120-231502.tgz'), 'a backup')
    const res = uninstall(t, ['--yes'])
    assert.equal(res.status, 0, res.output)
    assert.match(res.output, /Backups in \/\S+\/install\/backups are kept\. To make one first, run: \.\/ottotester backup/)
    assert.match(res.output, /Removed OttoTester, and kept your backups in \/\S+\/install\/backups\./)
    assert.match(res.output, /OTTOTESTER_DIR="\/\S+\/install" bash/)
    assert.match(res.output, /Then run: \/\S+\/install\/ottotester restore/)
    assert.deepEqual(readdirSync(t.dir), ['backups'])
    assert.equal(readFileSync(path.join(t.dir, 'backups', 'ottotester-v1.2.0-20261120-231502.tgz'), 'utf8'), 'a backup')
  })
})

test('anything but --yes after uninstall shows the usage', { skip: !HAVE_BASH }, () => {
  withInstall({}, (t) => {
    const res = uninstall(t, ['--force'])
    assert.equal(res.status, 2)
    assert.match(res.output, /uninstall \[--yes\]/)
    assert.equal(res.calls.length, 0)
  })
})

test('both helpers offer uninstall, with the warning and the pointer to update', () => {
  for (const [file, update] of [['scripts/install/ottotester', './ottotester update'], ['scripts/install/ottotester.ps1', '.\\ottotester.ps1 update']]) {
    const text = readFileSync(path.join(REPO_ROOT, file), 'utf8')
    assert.match(text, /uninstall \[--yes\]/, file)
    assert.ok(text.includes(`To move to a new version instead, run ${update}. It keeps everything.`), file)
    assert.ok(text.includes("It can't be undone, and the data can't be got back."), file)
    assert.ok(text.includes('_embeddings-data'), file)
  }
})
