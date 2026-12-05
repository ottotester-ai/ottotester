/**
 * Put the site's base path in front of docs-root links.
 *
 * The docs are written with links from the site root (`/quickstart/`). The
 * public site is served at the root, so those links work as written. The
 * self-hosted image serves its own copy under `/docs/`, and Astro adds that
 * base only to the links it builds itself (the sidebar, the search, its
 * assets), not to links an author wrote in a page. Without this, a link in
 * the image's copy would open the app's own `/quickstart/` instead of the
 * docs page.
 *
 * Applied to the built pages rather than inside the Markdown step: Astro's
 * default Markdown processor no longer runs rehype plugins without an extra
 * package, and the built HTML is the one place that sees every link, from a
 * Markdown link, a raw `<a>` in an `.mdx` page or a component.
 *
 * Plain JavaScript so the Astro config, the build step and a Node test can
 * all load it.
 */

/** The base without its trailing slash: `''` for the root, `'/docs'` for the
 * image's copy. */
export function basePrefix(base) {
  return (base || '/').replace(/\/+$/, '')
}

/** `href` with the base in front, when it is a docs-root link that lacks it.
 * A link that already starts with the base, a protocol-relative link
 * (`//host`), and every other kind of address are left alone. */
export function withBase(href, base) {
  const prefix = basePrefix(base)
  if (!prefix || typeof href !== 'string') return href
  if (!href.startsWith('/') || href.startsWith('//')) return href
  if (href === prefix || /^[/#?]/.test(href.slice(prefix.length)) && href.startsWith(prefix)) return href
  return `${prefix}${href}`
}

/** Every docs-root address in a built page's `href`, `src`, `data` and
 * `poster`, and each address in a `srcset`, with the base in front. Astro
 * writes attributes with double quotes. */
export function addBaseToHtml(html, base) {
  if (!basePrefix(base)) return html
  return html
    .replace(/(\s(?:href|src|data|poster)=")(\/[^"]*)"/g, (_, attr, href) => `${attr}${withBase(href, base)}"`)
    .replace(/(\ssrcset=")([^"]*)"/g, (_, attr, set) => `${attr}${srcsetCandidates(set).map((c) => c.raw.replace(c.url, withBase(c.url, base))).join(',')}"`)
}

/** The candidates of a `srcset` value ("a.png 1x, b.png 2x"): each one's
 * text as written and its address. */
export function srcsetCandidates(value) {
  return value.split(',').map((raw) => ({ raw, url: raw.trim().split(/\s+/)[0] ?? '' })).filter((c) => c.url)
}
