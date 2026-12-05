#!/usr/bin/env node
/**
 * Finish a docs build that is served under a base path, then check it.
 *
 *   node apps/docs/scripts/serve-under-base.mjs <built folder> <base path>
 *
 * Run by the app image's build, which serves its own copy of the docs at
 * `/docs/` (see apps/server/Dockerfile). Two steps:
 *
 * 1. Adds the base to every docs-root link in the built pages. Astro adds it
 *    only to the links it makes itself; see src/lib/baseLinks.mjs.
 * 2. Checks the result, and fails the build on anything wrong:
 *    - a link to another page of the docs that leaves the base (it would
 *      open the app) or matches no built page;
 *    - a link to the public docs site (the copy must stand on its own);
 *    - anything a page loads from another host: a script, a style sheet, an
 *      icon, an image, a font. A plain link a reader clicks is fine;
 *    - the self-host install scripts, which only the public site hands out;
 *    - a search index whose entry file is missing, empty or broken. Its
 *      search box would find nothing and say nothing. One image build has
 *      written that file empty while the same build run again did not, so
 *      the check stops such a build instead of shipping it.
 *
 * Lives with the docs site because it is about how that site is built; the
 * image build is its only caller today. Built-ins only.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addBaseToHtml, basePrefix, srcsetCandidates } from '../src/lib/baseLinks.mjs'

/** The public docs site's host. The image's copy must never send a reader
 * there for another docs page. */
const PUBLIC_DOCS_HOST = 'docs.ottotester.ai'
const INSTALLERS = ['install.sh', 'install.ps1']

/** Tags whose address the browser loads by itself, as opposed to a link a
 * reader follows. `link` counts only for the kinds that fetch. */
const LOADS = new Set(['script', 'img', 'source', 'iframe', 'video', 'audio', 'embed', 'object', 'track'])
const LINK_RELS_THAT_LOAD = /\b(stylesheet|icon|apple-touch-icon|preload|modulepreload|prefetch|manifest)\b/i

function filesUnder(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) out.push(...filesUnder(full))
    else out.push(full)
  }
  return out
}

/** Attributes whose address the browser loads by itself, on any tag. An
 * `href` loads only on the tags and `link` kinds above. */
const LOADING_ATTRS = new Set(['src', 'data', 'poster', 'srcset'])

/** Every address in a page: which tag carries it, the attribute, the value,
 * and the tag's `rel`. Each address in a `srcset` is its own entry. Built
 * pages are machine-written with double quotes, so a pattern is enough. */
function addressesIn(html) {
  const found = []
  for (const tag of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const [, name, attrs] = tag
    const rel = /\brel="([^"]*)"/.exec(attrs)?.[1] ?? ''
    for (const attr of attrs.matchAll(/\s(href|src|data|poster|srcset)="([^"]*)"/g)) {
      const values = attr[1] === 'srcset' ? srcsetCandidates(attr[2]).map((c) => c.url) : [attr[2]]
      for (const value of values) found.push({ tag: name.toLowerCase(), attr: attr[1], value, rel })
    }
  }
  return found
}

/** Whether a docs address (already without the base, from the site root)
 * matches a built file. */
function builtFileFor(root, urlPath) {
  const clean = decodeURIComponent(urlPath.split(/[?#]/)[0])
  const candidates = clean.endsWith('/')
    ? [path.join(root, clean, 'index.html')]
    : [path.join(root, clean), path.join(root, clean, 'index.html'), path.join(root, `${clean}.html`)]
  return candidates.some((c) => existsSync(c) && statSync(c).isFile())
}

/** Add the base to the built pages. Returns how many pages changed. */
export function addBase(root, base) {
  let changed = 0
  for (const file of filesUnder(root).filter((f) => f.endsWith('.html'))) {
    const html = readFileSync(file, 'utf8')
    const next = addBaseToHtml(html, base)
    if (next !== html) {
      writeFileSync(file, next)
      changed++
    }
  }
  return changed
}

/** What is wrong with the built search index, or null when it is good. */
function searchIndexProblem(root) {
  const file = path.join(root, 'pagefind', 'pagefind-entry.json')
  if (!existsSync(file)) return 'The search index is missing: pagefind/pagefind-entry.json was not built.'
  try {
    const entry = JSON.parse(readFileSync(file, 'utf8'))
    if (Object.keys(entry?.languages ?? {}).length > 0) return null
  } catch {
    // Empty or not JSON: reported below.
  }
  return 'The search index is broken: pagefind/pagefind-entry.json is empty or names no language, so search would find nothing. Build again.'
}

/** Everything wrong with a built copy served under `base`, as sentences a
 * person can act on. Empty when the copy is good. */
export function problemsIn(root, base) {
  const prefix = basePrefix(base)
  const problems = []
  const search = searchIndexProblem(root)
  if (search) problems.push(search)
  for (const name of INSTALLERS) {
    if (existsSync(path.join(root, name))) problems.push(`${name} is in the built docs. Only the public docs site hands out the install scripts.`)
  }
  for (const file of filesUnder(root)) {
    const page = path.relative(root, file).split(path.sep).join('/')
    if (file.endsWith('.css')) {
      for (const m of readFileSync(file, 'utf8').matchAll(/url\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/g)) {
        problems.push(`${page} loads ${m[1]} from another host.`)
      }
      continue
    }
    if (!file.endsWith('.html')) continue
    // The address this page is served at, for resolving relative links.
    const pageUrl = `${prefix}/${page.replace(/(^|\/)index\.html$/, '$1')}`
    for (const { tag, attr, value, rel } of addressesIn(readFileSync(file, 'utf8'))) {
      if (!value || value.startsWith('#') || /^(mailto|tel|data|javascript):/i.test(value)) continue
      if (/^(https?:)?\/\//i.test(value)) {
        const host = new URL(value, 'https://placeholder.invalid').host
        if (host === PUBLIC_DOCS_HOST) problems.push(`${page} links to the public docs site: ${value}`)
        else if (LOADING_ATTRS.has(attr) || LOADS.has(tag) || (tag === 'link' && LINK_RELS_THAT_LOAD.test(rel))) problems.push(`${page} loads ${value} from another host.`)
        continue
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(value)) continue
      const resolved = new URL(value, `https://placeholder.invalid${pageUrl}`).pathname
      if (prefix && resolved !== prefix && !resolved.startsWith(`${prefix}/`)) {
        problems.push(`${page} links to ${value}, which is outside ${prefix}/ and would open the app.`)
        continue
      }
      if (!builtFileFor(root, resolved.slice(prefix.length) || '/')) problems.push(`${page} links to ${value}, which matches no built page.`)
    }
  }
  return problems
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, base] = process.argv.slice(2)
  if (!root || !base) {
    console.error('Usage: node serve-under-base.mjs <built folder> <base path>')
    process.exit(2)
  }
  const changed = addBase(root, base)
  const problems = problemsIn(root, base)
  if (problems.length > 0) {
    console.error(`The docs built for ${base} have ${problems.length} problem(s):`)
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(1)
  }
  console.log(`Docs ready under ${base}: added the base to ${changed} page(s); every link checked.`)
}
