import * as React from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown from 'react-markdown'
import { X, ExternalLink } from 'lucide-react'
import { cn } from '@/lib/utils'

// Fallback splits on build mode so a production bundle never ships pointing at
// localhost. Dev fallback keeps the dev-server origin so frontend devs who
// haven't set the env var still see local docs; in any non-dev build the
// deployed docs origin is the only safe default.
//
// `||` (not `??`) on purpose: an empty-string VITE_DOCS_BASE_URL — a common
// misconfiguration — must be treated as unset and fall through to the
// mode-based default, not produce a same-origin `fetch('/help/...')`.
//
/** The public docs site. Also used directly for the few links that must
 * reach it even from an install with its own copy: notes for a release newer
 * than the one installed, which that copy cannot have yet. */
export const PUBLIC_DOCS_URL = 'https://docs.ottotester.ai'

// Exported so every link into the docs site uses this one address, such as
// the Release notes links on the Global Admin version panel.
//
// The self-hosted image sets it to the path `/docs`: the image carries its
// own copy of the docs and serves it from the install's own address, so its
// help matches its release and works with no internet. Our hosted app
// leaves it unset and reads the live site.
export const DOCS_BASE_URL =
  import.meta.env.VITE_DOCS_BASE_URL ||
  (import.meta.env.DEV ? 'http://localhost:4321' : PUBLIC_DOCS_URL)

/** The docs address as an absolute URL ending in `/`, so a docs-root path
 * resolves beneath it, even when the address itself has a path (`/docs`). A
 * path-only address resolves against the page's own address. */
function docsRoot(): URL {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
  return new URL(`${DOCS_BASE_URL.replace(/\/+$/, '')}/`, origin)
}

/** A docs-root path, as authored in the docs and in the help JSON
 * (`/quickstart/`, `/help/variants.json`), as an address under the docs
 * address. `new URL('/quickstart', base)` would drop the base's own path, so
 * the leading slash goes before resolving. */
export function docsUrl(path: string): string {
  return new URL(path.replace(/^\/+/, ''), docsRoot()).href
}

interface RelatedTopic {
  title: string
  description: string
  href: string
}

interface HelpTopicPayload {
  slug: string
  title: string
  summary: string
  canonicalUrl: string
  /** Optional curated next-actions list, surfaced inline in the
   * drawer as a tap-list under the summary. Populated by the topic
   * author via the `related` frontmatter block in the source MDX
   * (today only `how-to.mdx` opts in). Absence means "no list" —
   * the drawer does not synthesize one from body content. */
  related?: RelatedTopic[]
}

/** Single point of truth for "is this href docs-relative, and if
 * so, what's the absolute URL on the docs origin?" Used by both the
 * Markdown body anchor renderer (`DocsLink`) and the related-topics
 * list to avoid two implementations drifting apart.
 *
 * Returns `null` for hrefs that should not be linked at all
 * (typically unsafe schemes — `javascript:`, `data:`, …). Callers
 * render the original child text as plain prose in that case so
 * the author's intent isn't entirely silent.
 *
 * Resolution rules — order matters:
 *
 *   1. Protocol-relative (`//host/path`): passed through verbatim.
 *      The browser resolves the scheme from the current page; this
 *      is the standard semantics and must NOT be mangled by
 *      `${DOCS_BASE_URL}<href>` concatenation, which would have
 *      produced `${DOCS_BASE_URL}//host/path` (a different
 *      destination).
 *
 *   2. Scheme-bearing (`http:`, `https:`, `mailto:`, `tel:`, …):
 *      allowlisted to the four schemes a summary or related-list
 *      author would legitimately use. Everything else returns
 *      `null` — this blocks `javascript:` and `data:` URIs from
 *      becoming clickable affordances in the drawer. The
 *      enumeration is a hard allowlist by design; the cost of
 *      adding a new safe scheme later is one line, the cost of an
 *      XSS vector via `javascript:` is much higher.
 *
 *   3. Root-relative (`/path`): a docs-root path, placed under the
 *      docs address by `docsUrl`. `/quickstart` → docs address +
 *      `quickstart`, which in the self-hosted image is
 *      `/docs/quickstart`, not the app's own `/quickstart`.
 *
 *   4. Anything else (fragment `#anchor`, no-leading-slash `path`):
 *      resolved via `new URL(href, page)` against the topic's
 *      canonical page under the docs address. `#step-3` → canonical
 *      page + `#step-3`; `quickstart` → canonical page + `quickstart`.
 *      The fragment is the authored case today; the bare path is
 *      supported defensively. */
const SAFE_SCHEMES = new Set(['http:', 'https:', 'mailto:', 'tel:'])
const SCHEME_PREFIX = /^([a-z][a-z0-9+.-]*):/i

function resolveDocsHref(href: string, basePathname: string): string | null {
  if (!href) return null
  // Protocol-relative — browser-resolved scheme, never rewritten.
  if (href.startsWith('//')) return href
  // Scheme-bearing — allowlist gate.
  const schemeMatch = href.match(SCHEME_PREFIX)
  if (schemeMatch) {
    const scheme = `${schemeMatch[1].toLowerCase()}:`
    return SAFE_SCHEMES.has(scheme) ? href : null
  }
  // Docs-relative — a docs-root path goes under the docs address; a
  // fragment or a no-leading-slash path anchors at the canonical page.
  // The scheme is checked again on the parsed address: `new URL` drops
  // tabs, newlines and leading spaces, so `java\nscript:` slips past the
  // prefix check above and only shows its real scheme here.
  try {
    const resolved = href.startsWith('/') ? new URL(docsUrl(href)) : new URL(href, docsUrl(basePathname))
    return SAFE_SCHEMES.has(resolved.protocol) ? resolved.href : null
  } catch {
    return null
  }
}

/** Curated next-actions list rendered under the summary when the
 * topic carries a `related` frontmatter block. Each row links to a
 * deep docs URL (canonicalized via `resolveDocsHref`) in a new tab.
 * The card-rich body layout on the full docs page is intentionally
 * not mirrored here — the drawer is narrow + scrollable, so the
 * highest-value rendering is a clean two-line tap-list: bold title,
 * one-line description.
 *
 * The list is purposely outside the `prose`-style className block
 * around the Markdown summary so its rows don't pick up
 * underline-on-link styling — the description text reads better
 * unmarked. */
function RelatedList({ items }: { items: RelatedTopic[] }) {
  // Related hrefs are authored from the docs-root perspective (always
  // root-relative or scheme-bearing — see the `related` schema in
  // apps/docs/src/content.config.ts), so the resolver's base path
  // doesn't need to track the topic's canonical URL. Pass '/' so a
  // future careless `quickstart` (no leading slash) at least resolves
  // off the docs root rather than against the topic page.
  return (
    <ul className="mt-5 space-y-2 border-t pt-4" aria-label="Related actions">
      {items.map((item) => {
        const resolved = resolveDocsHref(item.href, '/')
        // Schema validation upstream guarantees a non-empty href, so
        // `resolved === null` can only happen if a topic author
        // somehow slipped an unsafe scheme past Zod (defense in
        // depth — skip the row entirely rather than render a
        // text-only stub that promises a click).
        if (resolved === null) return null
        return (
          <li key={item.href}>
            <a
              href={resolved}
              target="_blank"
              rel="noopener noreferrer"
              className="group block rounded-md px-2 py-1.5 -mx-2 hover:bg-muted focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <div className="text-sm font-medium text-foreground group-hover:text-primary">
                {item.title}
              </div>
              <div className="text-xs text-muted-foreground mt-0.5 leading-snug">
                {item.description}
              </div>
            </a>
          </li>
        )
      })}
    </ul>
  )
}

/** Anchor renderer factory for the Markdown summary. Captures the
 * topic's canonical URL so fragments and no-leading-slash relatives
 * inside the summary resolve against the right docs page. Returns
 * a per-render component that ReactMarkdown invokes per anchor.
 *
 * When `resolveDocsHref` returns `null` (unsafe scheme — see its
 * docstring for the allowlist), the navigation affordance is
 * dropped and the link's child text renders as plain prose. The
 * author's intent stays visible; the unsafe href cannot fire. */
function makeDocsLink(basePathname: string) {
  return function DocsLink(props: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
    const { href, children, ...rest } = props
    if (!href) return <a {...rest}>{children}</a>
    const resolved = resolveDocsHref(href, basePathname)
    if (resolved === null) return <span>{children}</span>
    return (
      <a
        {...rest}
        href={resolved}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </a>
    )
  }
}

type FetchState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; topic: HelpTopicPayload }
  | { status: 'error'; message: string }

interface HelpPanelProps {
  slug: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function HelpPanel({ slug, open, onOpenChange }: HelpPanelProps) {
  const [state, setState] = React.useState<FetchState>({ status: 'idle' })
  const closeButtonRef = React.useRef<HTMLButtonElement>(null)
  const previouslyFocusedRef = React.useRef<Element | null>(null)

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setState({ status: 'loading' })
    fetch(docsUrl(`/help/${encodeURIComponent(slug)}.json`))
      .then(async (res) => {
        if (!res.ok) throw new Error(`help fetch failed: ${res.status}`)
        return (await res.json()) as HelpTopicPayload
      })
      .then((topic) => {
        if (!cancelled) setState({ status: 'ready', topic })
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : 'unknown error'
          setState({ status: 'error', message })
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, slug])

  // Modal focus management: capture the previously focused element on open,
  // shift focus to the close button so keyboard users land somewhere inside
  // the dialog, and restore on close. ESC closes. A full tab-trap is a
  // follow-up.
  React.useEffect(() => {
    if (!open) return
    previouslyFocusedRef.current = document.activeElement
    closeButtonRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onOpenChange(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const previous = previouslyFocusedRef.current
      if (previous instanceof HTMLElement) previous.focus()
    }
  }, [open, onOpenChange])

  if (!open) return null
  // `createPortal` needs a real DOM node — bail in non-DOM environments
  // (SSR / prerender) rather than throwing. The client-only SPA always
  // has `document` at render time; this is a safety net, not a hot path.
  if (typeof document === 'undefined') return null

  // Portal to <body> so the modal escapes its mount point. Same fix as
  // `Dialog` (see `components/ui/dialog.tsx`): `position: fixed`
  // resolves against the nearest ancestor with a `transform`, `filter`,
  // or `backdrop-filter` — not the viewport. HelpPanel is mounted
  // inside the top `<header>`, which sets `backdrop-blur-sm`; without
  // the portal the whole drawer clips to the 56px header strip and
  // appears half-hidden. The dim overlay + the slide-in panel are both
  // `position: fixed`, so both need to escape the header's containing
  // block.
  return createPortal(
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Help">
      <div
        className="fixed inset-0 bg-black/30 backdrop-blur-xs"
        onClick={() => onOpenChange(false)}
      />
      <div
        className={cn(
          'fixed right-0 top-0 bottom-0 z-50 w-full max-w-md',
          'flex flex-col bg-background border-l shadow-xl',
          'animate-in slide-in-from-right',
        )}
      >
        <div className="flex items-start justify-between px-6 py-4 border-b shrink-0">
          <div className="min-w-0">
            <div className="text-xs uppercase tracking-wide text-muted-foreground">Help</div>
            {state.status === 'ready' && (
              <h2 className="text-lg font-semibold truncate">{state.topic.title}</h2>
            )}
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={() => onOpenChange(false)}
            className="rounded-sm opacity-70 hover:opacity-100 focus:outline-hidden focus:ring-2 focus:ring-ring"
            aria-label="Close help"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {state.status === 'loading' && (
            <p className="text-sm text-muted-foreground">Loading…</p>
          )}
          {state.status === 'error' && (
            <p className="text-sm text-destructive">
              Couldn't load help for <code>{slug}</code>: {state.message}
            </p>
          )}
          {state.status === 'ready' && (
            <>
              <div className="text-sm leading-6 space-y-3 [&_strong]:font-semibold [&_a]:text-primary [&_a]:underline">
                <ReactMarkdown
                  components={{ a: makeDocsLink(state.topic.canonicalUrl) }}
                >
                  {state.topic.summary}
                </ReactMarkdown>
              </div>
              {state.topic.related && state.topic.related.length > 0 && (
                <RelatedList items={state.topic.related} />
              )}
            </>
          )}
        </div>

        {state.status === 'ready' && (
          <div className="px-6 py-4 border-t shrink-0">
            <a
              href={docsUrl(state.topic.canonicalUrl)}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
            >
              Read full docs
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
