/**
 * Delete old release images from GitHub's container registry, keeping the
 * newest releases and everything they need. Run by the "Image cleanup"
 * workflow, started by hand; see that workflow for when and how.
 *
 * Why this is careful. A release publishes each image for Intel and ARM
 * machines. GitHub stores each half, and each build record, as its own
 * untagged version, and the tagged version only lists them. On GitHub's
 * package screen those parts look exactly like leftover junk. Delete one
 * and that release stops downloading. A ready-made "delete untagged
 * versions" action makes exactly that mistake, so the keep rule here reads
 * what each kept version lists from the registry before anything goes.
 *
 * The rules:
 * - Releases are picked from the app image's tags, newest by version number,
 *   and the same tags are kept in the embeddings and demo images. Each app
 *   release names its companions by its own tag, so the three stay together.
 *   A companion tag with no matching app tag (a release that failed halfway)
 *   is deleted.
 * - Only untagged versions and versions tagged exactly like a release
 *   (`vX.Y.Z`) can be deleted. A version with any other tag, `latest` or a
 *   build cache, is kept with what it lists.
 * - Every check runs before the first delete. Any failure stops the run with
 *   nothing deleted. After the deletes, every kept version is read back.
 *
 * Talks only to GitHub's packages API and the registry, with the token it is
 * given. The plan itself is `planImageCleanup`, a pure function, so the tests
 * pin the rules without the network.
 */
import { pathToFileURL } from 'node:url'

/** The three images a release publishes, the app first: releases are picked
 * from its tags. */
export const IMAGES = ['ottotester', 'ottotester-embeddings', 'ottotester-demo']

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/

/** The kinds of manifest that list other manifests. */
const LIST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]

const MANIFEST_TYPES = [
  ...LIST_TYPES,
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/** Where to change it when GitHub refuses this workflow an image. Which fix
 * applies depends on the credential: the built-in token needs the package
 * setting, and a personal token in IMAGE_PUBLISH_TOKEN needs its own
 * permissions and the Admin role on the package for its owner. */
const ACCESS_HINT = (image) =>
  `With the built-in token: in the ${image} package's settings on GitHub, under Manage Actions access, give this repository the Admin role. `
  + 'With the IMAGE_PUBLISH_TOKEN secret: that token needs the read:packages and delete:packages permissions, '
  + `and its owner needs the Admin role on the ${image} package.`

/** A reason to stop with nothing deleted. Its message is written for the
 * person reading the run's log. */
export class CleanupStop extends Error {}

/** The number of releases to keep, from the workflow's input: a whole number,
 * 1 or more. Checked before anything is read. */
export function parseKeep(raw) {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    throw new CleanupStop(`"Releases to keep" must be a whole number, 1 or more. It was "${text}". Nothing was read or deleted.`)
  }
  return Number(text)
}

/** Compare two release tags by version number, newest first. */
function newerFirst(a, b) {
  const [, ...x] = RELEASE_TAG.exec(a)
  const [, ...y] = RELEASE_TAG.exec(b)
  for (let i = 0; i < 3; i++) {
    if (Number(x[i]) !== Number(y[i])) return Number(y[i]) - Number(x[i])
  }
  return 0
}

/** The newest `keep` release tags among `tags`, by version number. */
export function newestReleases(tags, keep) {
  return [...new Set(tags.filter((t) => RELEASE_TAG.test(t)))].sort(newerFirst).slice(0, keep)
}

/**
 * Decide what each image keeps and deletes.
 *
 * `versions[image]` is every version of that image, as `{ id, digest, tags }`.
 * `listed[image][digest]` is what a tagged version lists (the digests of its
 * parts), or null when it could not be read. Only tagged versions need an
 * entry.
 *
 * Returns `{ releases, images }`, where `images[image]` is `{ keep, remove }`
 * and `remove` puts tagged versions first. Throws `CleanupStop` when the app
 * image has no release tags, when a companion image lacks a kept release's
 * tag, or when a version to keep could not be read.
 */
export function planImageCleanup({ keep, versions, listed }) {
  const [app, ...companions] = IMAGES
  const releases = newestReleases(versions[app].flatMap((v) => v.tags), keep)
  if (releases.length === 0) {
    throw new CleanupStop(`The ${app} image has no release tags, so there is no release to keep. Nothing was deleted.`)
  }
  for (const image of companions) {
    const tags = new Set(versions[image].flatMap((v) => v.tags))
    const missing = releases.filter((t) => !tags.has(t))
    if (missing.length > 0) {
      throw new CleanupStop(
        `The ${image} image has no ${missing.join(', ')}, which the app image has. That release may not have finished publishing. Nothing was deleted.`,
      )
    }
  }

  const images = {}
  for (const image of IMAGES) {
    const anchors = versions[image].filter((v) => v.tags.some((t) => releases.includes(t) || !RELEASE_TAG.test(t)))
    const kept = new Set()
    for (const anchor of anchors) {
      const parts = listed[image]?.[anchor.digest]
      if (!Array.isArray(parts)) {
        throw new CleanupStop(`Could not read ${image}:${anchor.tags[0]} from the registry, so what it needs is unknown. Nothing was deleted.`)
      }
      kept.add(anchor.digest)
      for (const digest of parts) kept.add(digest)
    }
    const remove = versions[image].filter((v) => !kept.has(v.digest))
    images[image] = {
      keep: versions[image].filter((v) => kept.has(v.digest)),
      // Tagged first, so a release goes before the parts it listed.
      remove: [...remove.filter((v) => v.tags.length > 0), ...remove.filter((v) => v.tags.length === 0)],
      // Every digest a kept version needs, including any the package list
      // does not show, for the read-back.
      needs: [...kept],
    }
  }
  return { releases, images }
}

/** How a version is named in the log: its tags, or "untagged". */
export function describeVersion(v) {
  return `${v.tags.length ? v.tags.join(', ') : 'untagged'} (${v.digest.slice(0, 19)})`
}

/** GitHub's packages API and the registry, for one owner and token. */
function client({ owner, token, fetchImpl }) {
  const api = `https://api.github.com/orgs/${owner}/packages/container`
  const apiHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const registryTokens = new Map()

  /** Every version of an image, every page. Anything short of the full list
   * stops the run: a version missing from it could be one a kept release
   * needs, or one left behind. */
  async function listVersions(image) {
    const out = []
    let url = `${api}/${image}/versions?per_page=100`
    while (url) {
      let res
      try {
        res = await fetchImpl(url, { headers: apiHeaders })
      } catch (err) {
        throw new CleanupStop(`Could not list the ${image} image's versions (${err?.message ?? err}). Nothing was deleted.`)
      }
      if (!res.ok) {
        const hint = res.status === 401 || res.status === 403 || res.status === 404 ? ` ${ACCESS_HINT(image)}` : ''
        throw new CleanupStop(`Could not list the ${image} image's versions (GitHub answered ${res.status}). Nothing was deleted.${hint}`)
      }
      const page = await res.json()
      if (!Array.isArray(page)) throw new CleanupStop(`GitHub's list of ${image} versions could not be read. Nothing was deleted.`)
      for (const v of page) {
        out.push({ id: v.id, digest: v.name, tags: v.metadata?.container?.tags ?? [] })
      }
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1]
    }
    return out
  }

  async function registryToken(image) {
    if (!registryTokens.has(image)) {
      const res = await fetchImpl(`https://ghcr.io/token?service=ghcr.io&scope=repository:${owner}/${image}:pull`, {
        headers: { Authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` },
      })
      if (!res.ok) throw new Error(`the registry answered ${res.status} for a ${image} token`)
      registryTokens.set(image, (await res.json()).token)
    }
    return registryTokens.get(image)
  }

  /** The digests of every version a version needs, or null when any of them
   * cannot be read. A single image lists none. A list that names another
   * list is followed all the way down, so nothing a kept release reaches is
   * deleted. Only manifests count: a build cache lists its layers the same
   * way, and those are files, not versions. */
  async function readParts(image, digest, seen = new Set([digest])) {
    try {
      const res = await fetchImpl(`https://ghcr.io/v2/${owner}/${image}/manifests/${digest}`, {
        headers: { Authorization: `Bearer ${await registryToken(image)}`, Accept: MANIFEST_TYPES },
      })
      if (!res.ok) return null
      const body = await res.json()
      const parts = []
      for (const m of body.manifests ?? []) {
        if (m.mediaType && !MANIFEST_TYPES.includes(m.mediaType)) continue
        if (seen.has(m.digest)) continue
        seen.add(m.digest)
        parts.push(m.digest)
        if (LIST_TYPES.includes(m.mediaType)) {
          const below = await readParts(image, m.digest, seen)
          if (below === null) return null
          parts.push(...below)
        }
      }
      return parts
    } catch {
      return null
    }
  }

  /** Whether the registry still serves a version. */
  async function isReadable(image, digest) {
    try {
      const res = await fetchImpl(`https://ghcr.io/v2/${owner}/${image}/manifests/${digest}`, {
        method: 'HEAD',
        headers: { Authorization: `Bearer ${await registryToken(image)}`, Accept: MANIFEST_TYPES },
      })
      return res.ok
    } catch {
      return false
    }
  }

  async function deleteVersion(image, v) {
    let res
    try {
      res = await fetchImpl(`${api}/${image}/versions/${v.id}`, { method: 'DELETE', headers: apiHeaders })
    } catch (err) {
      throw new Error(`Deleting ${image} ${describeVersion(v)} failed (${err?.message ?? err}).`)
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new Error(`GitHub would not let this workflow delete ${image} ${describeVersion(v)} (it answered ${res.status}). ${ACCESS_HINT(image)}`)
    }
    if (!res.ok) throw new Error(`Deleting ${image} ${describeVersion(v)} failed (GitHub answered ${res.status}).`)
  }

  return { listVersions, readParts, isReadable, deleteVersion }
}

/** Every digest a kept version needs that the registry no longer serves. */
async function unreadable(plan, gh) {
  const missing = []
  for (const image of IMAGES) {
    for (const digest of plan.images[image].needs) {
      if (!(await gh.isReadable(image, digest))) missing.push(`${image} ${digest.slice(0, 19)}`)
    }
  }
  return missing
}

/**
 * The whole cleanup: check the keep count, read everything, plan, check,
 * then delete (unless `preview`) and read back.
 *
 * Throws `CleanupStop` for any refusal before the first delete, and a plain
 * error if a delete or the read-back fails. `log` takes one line at a time.
 */
export async function runCleanup({ owner, token, keep: rawKeep, preview, fetchImpl = fetch, log = console.log }) {
  const keep = parseKeep(rawKeep)
  const gh = client({ owner: owner.toLowerCase(), token, fetchImpl })

  const versions = {}
  const listed = {}
  for (const image of IMAGES) {
    versions[image] = await gh.listVersions(image)
    listed[image] = {}
    for (const v of versions[image].filter((x) => x.tags.length > 0)) {
      listed[image][v.digest] = await gh.readParts(image, v.digest)
    }
  }

  const plan = planImageCleanup({ keep, versions, listed })
  const before = await unreadable(plan, gh)
  if (before.length > 0) {
    throw new CleanupStop(`A version a kept release needs cannot be read from the registry: ${before.join('; ')}. Nothing was deleted.`)
  }

  log(`Keeping ${plan.releases.join(', ')}${preview ? '. Preview only: nothing will be deleted.' : '.'}`)
  for (const image of IMAGES) {
    const { keep: kept, remove } = plan.images[image]
    log(`${image}: keep ${kept.length}, ${preview ? 'would delete' : 'delete'} ${remove.length}`)
    for (const v of remove) log(`  ${preview ? 'would delete' : 'delete'} ${describeVersion(v)}`)
  }
  if (preview) return plan

  for (const image of IMAGES) {
    for (const v of plan.images[image].remove) await gh.deleteVersion(image, v)
  }
  const after = await unreadable(plan, gh)
  if (after.length > 0) {
    throw new Error(`After the deletes, a version a kept release needs cannot be read: ${after.join('; ')}.`)
  }
  log('Deleted. Every kept release still reads back from the registry.')
  return plan
}

async function main() {
  try {
    await runCleanup({
      owner: process.env.IMAGE_OWNER ?? '',
      token: process.env.GH_TOKEN ?? '',
      keep: process.env.KEEP,
      preview: process.env.PREVIEW !== 'false',
    })
  } catch (err) {
    console.log(`::error::${err?.message ?? err}`)
    process.exit(1)
  }
}

// Run only when invoked directly, not when the tests import the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
