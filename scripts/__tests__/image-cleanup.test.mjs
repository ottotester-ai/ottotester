/**
 * The image cleanup: what it keeps, what it deletes, and when it refuses.
 *
 * The keep rule is pinned through `planImageCleanup` alone. The refusals
 * that need the network (an incomplete list, a refused delete, a part that
 * stops reading) run the whole cleanup against a stand-in for GitHub's
 * packages API and the registry, and check that nothing was deleted.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { CleanupStop, IMAGES, newestReleases, parseKeep, planImageCleanup, runCleanup } from '../image-cleanup.mjs'

const [APP, EMBEDDINGS, DEMO] = IMAGES

/** One release as GitHub stores it: a tagged version listing its Intel and
 * ARM halves and their two build records, each its own untagged version. */
function release(tag, n, extraTags = []) {
  const parts = ['amd64', 'arm64', 'rec1', 'rec2'].map((p) => ({ id: n * 10 + 1 + ['amd64', 'arm64', 'rec1', 'rec2'].indexOf(p), digest: `sha256:${tag}-${p}`, tags: [] }))
  const top = { id: n * 10, digest: `sha256:${tag}-index`, tags: [tag, ...extraTags] }
  return { top, parts, versions: [top, ...parts], listed: { [top.digest]: parts.map((p) => p.digest) } }
}

/** All three images holding the same releases, oldest first; the last one
 * also carries `latest`. */
function threeImages(tags) {
  const versions = {}
  const listed = {}
  for (const [i, image] of IMAGES.entries()) {
    versions[image] = []
    listed[image] = {}
    tags.forEach((tag, j) => {
      const r = release(tag, (i + 1) * 100 + j, j === tags.length - 1 ? ['latest'] : [])
      versions[image].push(...r.versions)
      Object.assign(listed[image], r.listed)
    })
  }
  return { versions, listed }
}

const digests = (vs) => vs.map((v) => v.digest).sort()

describe('what a cleanup keeps', () => {
  test('the newest release keeps its Intel, ARM and build-record versions; older releases and their parts go', () => {
    const { versions, listed } = threeImages(['v1.1.8', 'v1.1.9'])
    const plan = planImageCleanup({ keep: 1, versions, listed })
    assert.deepEqual(plan.releases, ['v1.1.9'])
    for (const image of IMAGES) {
      assert.deepEqual(
        digests(plan.images[image].keep),
        ['amd64', 'arm64', 'index', 'rec1', 'rec2'].map((p) => `sha256:v1.1.9-${p}`).sort(),
        image,
      )
      assert.equal(plan.images[image].remove.length, 5, image)
      assert.deepEqual(plan.images[image].remove[0].tags, ['v1.1.8'], `${image}: the release goes before its parts`)
    }
  })

  test('an untagged version no kept release lists is deleted', () => {
    const { versions, listed } = threeImages(['v1.1.9'])
    versions[APP].push({ id: 999, digest: 'sha256:stray', tags: [] })
    const plan = planImageCleanup({ keep: 1, versions, listed })
    assert.deepEqual(digests(plan.images[APP].remove), ['sha256:stray'])
  })

  test('keeping 2 keeps the two newest releases in every image', () => {
    const { versions, listed } = threeImages(['v1.1.7', 'v1.1.8', 'v1.1.9'])
    const plan = planImageCleanup({ keep: 2, versions, listed })
    assert.deepEqual(plan.releases, ['v1.1.9', 'v1.1.8'])
    for (const image of IMAGES) {
      assert.deepEqual(plan.images[image].remove.filter((v) => v.tags.length).map((v) => v.tags[0]), ['v1.1.7'], image)
      assert.equal(plan.images[image].keep.length, 10, image)
    }
  })

  test('newest is by version number, so v1.1.10 ranks above v1.1.9', () => {
    assert.deepEqual(newestReleases(['v1.1.9', 'v1.1.10', 'v1.2.0', 'latest', 'v1.10.0'], 3), ['v1.10.0', 'v1.2.0', 'v1.1.10'])
  })

  test('releases come from the app image: an embeddings tag with no app tag to match is deleted', () => {
    const { versions, listed } = threeImages(['v1.1.9'])
    const halfway = release('v1.1.10', 900)
    versions[EMBEDDINGS].push(...halfway.versions)
    Object.assign(listed[EMBEDDINGS], halfway.listed)
    const plan = planImageCleanup({ keep: 1, versions, listed })
    assert.deepEqual(plan.releases, ['v1.1.9'])
    assert.ok(plan.images[EMBEDDINGS].remove.some((v) => v.tags.includes('v1.1.10')))
    assert.ok(plan.images[EMBEDDINGS].keep.some((v) => v.tags.includes('v1.1.9')))
  })

  test('a version with a tag that is not a release, and what it lists, are kept', () => {
    const { versions, listed } = threeImages(['v1.1.8', 'v1.1.9'])
    versions[APP].push(
      { id: 800, digest: 'sha256:cache', tags: ['buildcache'] },
      { id: 801, digest: 'sha256:cache-part', tags: [] },
    )
    listed[APP]['sha256:cache'] = ['sha256:cache-part']
    const plan = planImageCleanup({ keep: 1, versions, listed })
    const kept = digests(plan.images[APP].keep)
    assert.ok(kept.includes('sha256:cache') && kept.includes('sha256:cache-part'), kept.join(' '))
  })
})

describe('when a cleanup refuses', () => {
  test('a keep count that is not a whole number of 1 or more', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', '', ' ', undefined]) {
      assert.throws(() => parseKeep(bad), CleanupStop, String(bad))
    }
    assert.equal(parseKeep(' 2 '), 2)
  })

  test('an app image with no release tags', () => {
    const { versions, listed } = threeImages(['v1.1.9'])
    versions[APP] = [{ id: 1, digest: 'sha256:x', tags: ['latest'] }]
    assert.throws(() => planImageCleanup({ keep: 1, versions, listed }), CleanupStop)
  })

  test('a companion image without a kept release tag', () => {
    const { versions, listed } = threeImages(['v1.1.9'])
    versions[DEMO] = versions[DEMO].filter((v) => !v.tags.includes('v1.1.9'))
    assert.throws(() => planImageCleanup({ keep: 1, versions, listed }), /ottotester-demo image has no v1\.1\.9/)
  })

  test('a version to keep that could not be read', () => {
    const { versions, listed } = threeImages(['v1.1.9'])
    listed[EMBEDDINGS]['sha256:v1.1.9-index'] = null
    assert.throws(() => planImageCleanup({ keep: 1, versions, listed }), /Could not read ottotester-embeddings:v1\.1\.9/)
  })
})

/**
 * A stand-in for GitHub's packages API and the registry, holding the given
 * images. Lists come back two versions a page. Records every delete, and
 * removes the deleted version from what it serves.
 */
function standIn({ versions, listed }, { failPage, refuseDelete, loseAfterDelete } = {}) {
  const store = structuredClone(versions)
  const deletes = []
  const json = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  })
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url)
    const method = opts.method ?? 'GET'
    if (u.host === 'ghcr.io' && u.pathname === '/token') return json(200, { token: 't' })
    const manifest = /^\/v2\/[^/]+\/([^/]+)\/manifests\/(.+)$/.exec(u.pathname)
    if (manifest) {
      const [, image, digest] = manifest
      if (loseAfterDelete && deletes.length > 0 && digest === loseAfterDelete) return json(404, {})
      if (!store[image].some((v) => v.digest === digest)) return json(404, {})
      const parts = listed[image][digest] ?? []
      // A digest named "...list" is itself a list of manifests.
      const mediaType = (d) => d.endsWith('list') ? 'application/vnd.oci.image.index.v1+json' : 'application/vnd.oci.image.manifest.v1+json'
      return json(200, { manifests: parts.map((d) => ({ digest: d, mediaType: mediaType(d) })) })
    }
    const list = /^\/orgs\/[^/]+\/packages\/container\/([^/]+)\/versions$/.exec(u.pathname)
    if (list && method === 'GET') {
      const image = list[1]
      const page = Number(u.searchParams.get('page') ?? '1')
      if (failPage && image === failPage.image && page === failPage.page) return json(500, {})
      const all = store[image]
      const slice = all.slice((page - 1) * 2, page * 2)
      const next = page * 2 < all.length ? { link: `<https://api.github.com${u.pathname}?per_page=100&page=${page + 1}>; rel="next"` } : {}
      return json(200, slice.map((v) => ({ id: v.id, name: v.digest, metadata: { container: { tags: v.tags } } })), next)
    }
    const one = /^\/orgs\/[^/]+\/packages\/container\/([^/]+)\/versions\/(\d+)$/.exec(u.pathname)
    if (one && method === 'DELETE') {
      const [, image, id] = one
      if (refuseDelete) return json(403, {})
      deletes.push(`${image}/${id}`)
      store[image] = store[image].filter((v) => String(v.id) !== id)
      return json(204, null)
    }
    throw new Error(`unexpected ${method} ${url}`)
  }
  return { fetchImpl, deletes, store }
}

const run = (s, overrides = {}) =>
  runCleanup({ owner: 'Example-Org', token: 'tok', keep: '1', preview: false, fetchImpl: s.fetchImpl, log: () => {}, ...overrides })

describe('a whole cleanup', () => {
  test('deletes the old releases, reads every page, and leaves the kept ones readable', async () => {
    const s = standIn(threeImages(['v1.1.8', 'v1.1.9']))
    await run(s)
    assert.equal(s.deletes.length, 15)
    for (const image of IMAGES) assert.deepEqual(s.store[image].map((v) => v.tags[0] ?? '-').filter((t) => t !== '-'), ['v1.1.9'])
  })

  test('a preview deletes nothing and names each version it would delete, tagged or untagged', async () => {
    const s = standIn(threeImages(['v1.1.8', 'v1.1.9']))
    const lines = []
    await run(s, { preview: true, log: (l) => lines.push(l) })
    assert.equal(s.deletes.length, 0)
    assert.ok(lines.some((l) => /would delete v1\.1\.8 /.test(l)), lines.join('\n'))
    assert.ok(lines.some((l) => /would delete untagged /.test(l)), lines.join('\n'))
  })

  test('a list that cannot be read in full stops the run with nothing deleted', async () => {
    const s = standIn(threeImages(['v1.1.8', 'v1.1.9']), { failPage: { image: DEMO, page: 3 } })
    await assert.rejects(run(s), CleanupStop)
    assert.equal(s.deletes.length, 0)
  })

  test('a missing companion tag stops the run with nothing deleted', async () => {
    const images = threeImages(['v1.1.8', 'v1.1.9'])
    images.versions[EMBEDDINGS] = images.versions[EMBEDDINGS].filter((v) => !v.tags.includes('v1.1.9'))
    const s = standIn(images)
    await assert.rejects(run(s), CleanupStop)
    assert.equal(s.deletes.length, 0)
  })

  test('a bad keep count stops the run before anything is read', async () => {
    let calls = 0
    await assert.rejects(
      runCleanup({ owner: 'o', token: 't', keep: '0', preview: false, fetchImpl: async () => { calls++ }, log: () => {} }),
      CleanupStop,
    )
    assert.equal(calls, 0)
  })

  test('a refused delete names the image and the package setting to change', async () => {
    const s = standIn(threeImages(['v1.1.8', 'v1.1.9']), { refuseDelete: true })
    await assert.rejects(run(s), /would not let this workflow delete ottotester .*Manage Actions access/)
  })

  test('a list inside a kept release is followed all the way down', async () => {
    const images = threeImages(['v1.1.8', 'v1.1.9'])
    images.versions[APP].push(
      { id: 901, digest: 'sha256:inner-list', tags: [] },
      { id: 902, digest: 'sha256:deep', tags: [] },
    )
    images.listed[APP]['sha256:v1.1.9-index'].push('sha256:inner-list')
    images.listed[APP]['sha256:inner-list'] = ['sha256:deep']
    const s = standIn(images)
    await run(s)
    assert.ok(s.store[APP].some((v) => v.digest === 'sha256:deep'), 'the version the inner list names is kept')
    assert.ok(s.store[APP].some((v) => v.digest === 'sha256:inner-list'))
  })

  test('a kept part that stops reading after the deletes fails the run', async () => {
    const s = standIn(threeImages(['v1.1.8', 'v1.1.9']), { loseAfterDelete: 'sha256:v1.1.9-arm64' })
    await assert.rejects(run(s), /After the deletes, a version a kept release needs cannot be read/)
  })
})
