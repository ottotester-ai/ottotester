/**
 * The demo application stays pinned and stays optional.
 *
 * **Why pinning is worth a test.** `tools/demo-app` builds on OrangeHRM's
 * published image. Before this it said `:latest`, which means an upstream
 * release can change what a newcomer's first run does, and change what every
 * model-comparison number was measured against, without a line moving in this
 * repository. That is the kind of drift nobody notices until the numbers stop
 * agreeing with each other.
 *
 * **Why the check names one image.** Other services here are pinned loosely on
 * purpose: `mongo:7`, `arizephoenix/phoenix:15`, `clamav/clamav:stable_base-debian13-slim`,
 * `axllent/mailpit:v1.21`. A rule against floating tags in general would fail
 * on all four and get deleted rather than argued with, so this asks only about
 * the image whose drift changes a measurement.
 *
 * **Why the profile is worth a test.** `docker-compose.dev.yml` is the file a
 * self-hoster brings the stack up from. An install with its own application
 * under test should not pay for a web server and a database it will never use,
 * and a profile that quietly stopped applying would cost them both with nothing
 * visibly broken.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const dockerfile = readFileSync(path.join(REPO_ROOT, 'tools/demo-app/Dockerfile'), 'utf8')
const compose = readFileSync(path.join(REPO_ROOT, 'docker-compose.dev.yml'), 'utf8')

/** The `FROM` line, ignoring the comment block above it. */
function baseImage(text) {
  const line = text.split('\n').find(l => l.trimStart().startsWith('FROM '))
  assert.ok(line, 'no FROM line in the demo Dockerfile')
  return line.trim().slice('FROM '.length).trim()
}

/**
 * The body of one compose service, stopping at the next one.
 *
 * The next service is the next line indented by exactly two spaces that is
 * neither deeper nor a comment. An earlier version sliced to `volumes:`
 * instead, which let a `profiles` on ANY later service satisfy a check about
 * this one, so `demo` could lose its own and the test would still pass.
 */
function serviceBody(name) {
  const start = compose.indexOf(`\n  ${name}:`)
  assert.notEqual(start, -1, `no \`${name}\` service in docker-compose.dev.yml`)
  const after = compose.slice(start + 1)
  const next = after.search(/\n {2}(?![ #])\S/)
  return next === -1 ? after : after.slice(0, next)
}

test('the demo image is pinned, not floating', () => {
  const from = baseImage(dockerfile)

  assert.ok(
    !from.endsWith(':latest'),
    `demo Dockerfile builds on ${from}. Pin it: a moving tag changes a newcomer's `
      + 'first run, and changes what the model-comparison numbers were measured against, '
      + 'with nothing in this repository moving.',
  )
  assert.match(
    from,
    /@sha256:[0-9a-f]{64}$|:\d+\.\d+/,
    `demo Dockerfile builds on ${from}. Pin it by digest, or by an exact version.`,
  )
})

test('the guard would catch the tag this replaced', () => {
  // The shape that was actually there. A test that only reads the current file
  // passes for as long as nobody edits it, and says nothing about whether it
  // would notice if somebody did.
  const planted = 'FROM orangehrm/orangehrm:latest'

  assert.ok(baseImage(planted).endsWith(':latest'))
  assert.doesNotMatch(baseImage(planted), /@sha256:[0-9a-f]{64}$|:\d+\.\d+/)
})

test('the demo app is behind a profile, so the default stack does not run it', () => {
  assert.match(
    serviceBody('demo'),
    /profiles:\s*\[\s*'demo'\s*\]/,
    'the demo service must sit behind the `demo` profile',
  )
})

test('the service body stops before the next service', () => {
  // Proves the boundary rather than assuming it: `mongo` is a later service
  // with no profile, so a body that ran past `demo` would pick up its keys.
  const body = serviceBody('demo')

  assert.ok(body.includes('container_name: ottotester-demo'))
  assert.ok(!body.includes('mongo-data:/data/db'), 'the slice ran past the demo service')
})

test('the demo app keeps its data across a restart', () => {
  // `pnpm stack:restart` is `up -d --force-recreate`. Without a volume that throws
  // away the installed database, its install marker and the reset snapshot, so
  // every restart reinstalls OrangeHRM from scratch.
  assert.match(serviceBody('demo'), /- demo-data:\/var\/lib\/mysql/)
  assert.match(compose, /^volumes:$[\s\S]*^ {2}demo-data:$/m)
})

test('the container has a fixed name, because the docs and the bake-off use it', () => {
  // Compose would otherwise derive it from the project name, which is the
  // clone's directory name. This clone is `otto3`, so the container would be
  // `otto3-demo-1` and every instruction naming it would be wrong here.
  assert.match(serviceBody('demo'), /container_name: ottotester-demo$/m)
})

test('the demo service publishes the port a person opens', () => {
  // The README tells a newcomer to open 8080. If the mapping moved, that
  // instruction becomes wrong in a way nothing else would catch.
  assert.match(serviceBody('demo'), /"8080:80"/)
})

test('the demo app carries its own license and says it covers only the demo app', () => {
  // The demo app is OrangeHRM, which we do not own, so its license covers the
  // image and the setup files beside it. Without the folder's own LICENSE the
  // repository's license would seem to reach it, and without the notice a
  // reader could take the GPL to cover OttoTester too.
  const dir = path.join(REPO_ROOT, 'tools/demo-app')
  const license = readFileSync(path.join(dir, 'LICENSE'), 'utf8')
  const notice = readFileSync(path.join(dir, 'NOTICE'), 'utf8')

  assert.match(license, /^\s*GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/)
  assert.match(notice, /GPL-3\.0-or-later/)
  assert.match(notice, /cover only the demo app/)
  assert.match(notice, /do not cover OttoTester/)
  assert.match(dockerfile, /^COPY LICENSE NOTICE \/usr\/share\/doc\/ottotester-demo\/$/m)
})
