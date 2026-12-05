/**
 * The self-host Compose file keeps the shape the release image depends on.
 *
 * The image build rewrites the placeholders in this file into the release's
 * own exact image names and tag, then ships the result for the installer
 * and the update helper to copy out. These checks hold the parts of the
 * file that the build and a running install rely on, each of which could
 * change with nothing visibly broken until an install misbehaved:
 *
 *   - exactly one placeholder each for the app, demo and embeddings images,
 *     or the rewrite pins nothing or the wrong thing
 *   - a project name other than the development stack's, or an install on
 *     a contributor's machine reuses the development database volume
 *   - the server's state folder mounted from ./data/, or test repos, run
 *     reports and uploaded files vanish with the container
 *   - the embedding service named `embeddings`, which is the address the
 *     server uses for the built-in model, starting with nothing to download
 *   - the Google, GitHub and Microsoft sign-in settings set to empty on the
 *     app, or a key added to an install's .env by hand would turn one on
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SOCIAL_SIGN_IN_SETTINGS } from '../installer/steps.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const compose = readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8')
const devCompose = readFileSync(path.join(REPO_ROOT, 'docker-compose.dev.yml'), 'utf8')
const dockerfile = readFileSync(path.join(REPO_ROOT, 'apps/server/Dockerfile'), 'utf8')
const embeddingsDockerfile = readFileSync(path.join(REPO_ROOT, 'tools/embeddings/Dockerfile'), 'utf8')

/** The lines that are not comments. */
const live = compose.split('\n').filter((l) => !/^\s*#/.test(l))

test('one image placeholder, on the app image line, which the image build rewrites', () => {
  const placeholders = live.filter((l) => l.includes('${OTTOTESTER_IMAGE'))
  assert.equal(placeholders.length, 1)
  assert.match(placeholders[0], /^\s{4}image: \$\{OTTOTESTER_IMAGE:\?[^}]*\}\s*$/)
  assert.ok(dockerfile.includes('s#${OTTOTESTER_IMAGE[^}]*}#'), 'the Dockerfile rewrite must match this placeholder')
})

test('one demo image placeholder, which the image build rewrites to the -demo image', () => {
  const placeholders = live.filter((l) => l.includes('${OTTOTESTER_DEMO_IMAGE'))
  assert.equal(placeholders.length, 1)
  // A default, not required: Compose reads the variables of services whose
  // profile is off too, so a required one would stop an app-only start.
  assert.match(placeholders[0], /^\s{4}image: \$\{OTTOTESTER_DEMO_IMAGE:-[^}]+\}\s*$/)
  assert.ok(dockerfile.includes('s#${OTTOTESTER_DEMO_IMAGE[^}]*}#'), 'the Dockerfile rewrite must match this placeholder')
  assert.ok(dockerfile.includes('${IMAGE_NAME}-demo:${IMAGE_TAG}'), 'the demo image is the app image name plus -demo')
})

test('the demo app is named demo, behind the demo profile', () => {
  // The seed script points the workspace at http://demo, so the service
  // name is part of the contract.
  const i = live.findIndex((l) => /^ {2}demo:\s*$/.test(l))
  assert.ok(i >= 0, 'a service named demo')
  assert.ok(live.slice(i, i + 6).some((l) => /profiles: \['demo'\]/.test(l)), 'behind the demo profile')
})

test('one embeddings image placeholder, required, which the image build rewrites to the -embeddings image', () => {
  const placeholders = live.filter((l) => l.includes('${OTTOTESTER_EMBEDDINGS_IMAGE'))
  assert.equal(placeholders.length, 1)
  // Required, like the app image: the service always runs, so a default
  // would name an image that does not exist.
  assert.match(placeholders[0], /^\s{4}image: \$\{OTTOTESTER_EMBEDDINGS_IMAGE:\?[^}]*\}\s*$/)
  assert.ok(dockerfile.includes('s#${OTTOTESTER_EMBEDDINGS_IMAGE[^}]*}#'), 'the Dockerfile rewrite must match this placeholder')
  assert.ok(dockerfile.includes('${IMAGE_NAME}-embeddings:${IMAGE_TAG}'), 'the embeddings image is the app image name plus -embeddings')
})

/** A service's lines in a Compose file's live lines, up to the next service. */
function serviceBlock(lines, name) {
  const start = lines.findIndex((l) => new RegExp(`^ {2}${name}:\\s*$`).test(l))
  assert.ok(start >= 0, `a service named ${name}`)
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((l) => /^ {0,2}\S/.test(l))
  return end < 0 ? rest : rest.slice(0, end)
}

test('the embedding service downloads nothing when it starts, in either Compose file', () => {
  const devLive = devCompose.split('\n').filter((l) => !/^\s*#/.test(l))
  for (const [file, lines] of [['docker-compose.yml', live], ['docker-compose.dev.yml', devLive]]) {
    const block = serviceBlock(lines, 'embeddings')
    for (const key of ['command', 'entrypoint', 'volumes']) {
      assert.ok(!block.some((l) => new RegExp(`^ {4}${key}:`).test(l)), `${file}: the embedding service has no ${key}; the image has everything it needs`)
    }
    assert.ok(!lines.some((l) => l.includes('huggingface.co')), `${file} downloads nothing from Hugging Face`)
    assert.ok(!lines.some((l) => /^ {2}embeddings-data:/.test(l)), `${file} declares no model volume`)
  }
  assert.ok(serviceBlock(devLive, 'embeddings').some((l) => /^ {4}build: tools\/embeddings\s*$/.test(l)), 'the dev stack builds the same image')
})

test('the embeddings image starts from a pinned base and checks the model file it adds', () => {
  assert.match(embeddingsDockerfile, /^FROM \S+@sha256:[0-9a-f]{64}\s*$/m, 'the base image is pinned by digest')
  assert.match(embeddingsDockerfile, /^ADD --checksum=sha256:[0-9a-f]{64}\b/m, 'the model file is checked by its fingerprint')
  // [\s\S] rather than ., which stops at the \r of a Windows checkout.
  assert.match(embeddingsDockerfile, /^HEALTHCHECK\b[\s\S]{0,200}localhost:80\/health/m, 'the health check asks the port the server listens on')
})

test('every other image is pinned to a digest or an exact x.y.z version', () => {
  const images = live.filter(
    (l) =>
      /^\s+image:/.test(l) &&
      !l.includes('${OTTOTESTER_IMAGE') &&
      !l.includes('${OTTOTESTER_DEMO_IMAGE') &&
      !l.includes('${OTTOTESTER_EMBEDDINGS_IMAGE'),
  )
  assert.ok(images.length >= 2)
  for (const line of images) {
    const pinned = /@sha256:[0-9a-f]{64}\s*$/.test(line) || /:\d+\.\d+\.\d+\s*$/.test(line)
    assert.ok(pinned, `${line.trim()} can move under a shipped install`)
  }
})

test('the project name differs from the development stack', () => {
  const name = live.find((l) => /^name:/.test(l))?.replace(/^name:\s*/, '').trim()
  assert.ok(name, 'the self-host file names its project')
  const devName = devCompose.split('\n').find((l) => /^name:/.test(l))?.replace(/^name:\s*/, '').trim() ?? 'ottotester'
  assert.notEqual(name, devName)
  assert.notEqual(name, 'ottotester')
})

test('the state folder is ./data/, and the server is told so', () => {
  assert.ok(live.some((l) => /^\s+- \.\/data:\/data\s*$/.test(l)), './data is mounted at /data')
  assert.ok(live.some((l) => /^\s+OTTOTESTER_STATE_DIR: \/data\s*$/.test(l)), 'OTTOTESTER_STATE_DIR is /data')
})

test('the embedding service keeps the name the server reaches it by', () => {
  assert.ok(live.some((l) => /^ {2}embeddings:\s*$/.test(l)))
})

test('the app gets every Google, GitHub and Microsoft sign-in setting as empty, and only here', () => {
  // The same list the installer takes out of .env, so the two can't drift.
  const app = serviceBlock(live, 'app')
  for (const name of SOCIAL_SIGN_IN_SETTINGS) {
    assert.ok(app.some((l) => new RegExp(`^ {6}${name}: ""\\s*$`).test(l)), `${name} is set to empty on the app`)
  }
  // The development stack is where a contributor tries sign-in out.
  const devLive = devCompose.split('\n').filter((l) => !/^\s*#/.test(l))
  for (const name of SOCIAL_SIGN_IN_SETTINGS) {
    assert.ok(!devLive.some((l) => new RegExp(`^\\s+${name}: ""`).test(l)), `the development stack leaves ${name} alone`)
  }
})
