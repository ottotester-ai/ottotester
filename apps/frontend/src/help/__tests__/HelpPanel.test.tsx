/**
 * HelpPanel — smoke coverage. Pins:
 *   - fetch fires on open with the slug-derived URL
 *   - renders title + summary on success
 *   - renders error message on fetch failure
 *   - "Read full docs" link composes the canonical URL
 *   - does NOT fetch when closed
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, act, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { HelpPanel } from '../HelpPanel'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset()
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  cleanup()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('HelpPanel', () => {
  it('does not fetch when closed', () => {
    render(<HelpPanel slug="variants" open={false} onOpenChange={() => {}} />)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches /help/<slug>.json on open and renders title + summary', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'variants',
        title: "What's a variant",
        summary: 'A **variant** is a saved configuration.',
        canonicalUrl: '/variants/',
      }),
    )
    render(<HelpPanel slug="variants" open={true} onOpenChange={() => {}} />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: "What's a variant" })).toBeInTheDocument()
    })
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(/\/help\/variants\.json$/)
    expect(screen.getByText(/saved configuration/i)).toBeInTheDocument()
  })

  it('renders an error message when the fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }))
    render(<HelpPanel slug="missing" open={true} onOpenChange={() => {}} />)
    await waitFor(() => {
      expect(screen.getByText(/Couldn't load help for/i)).toBeInTheDocument()
    })
  })

  it('exposes a Read full docs link pointing at the canonical URL', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'variants',
        title: "What's a variant",
        summary: 'Summary body',
        canonicalUrl: '/variants/',
      }),
    )
    render(<HelpPanel slug="variants" open={true} onOpenChange={() => {}} />)
    const link = await screen.findByRole('link', { name: /Read full docs/i })
    expect(link.getAttribute('href')).toMatch(/\/variants\/$/)
  })

  it('rewrites relative links in the summary to absolute docs-origin URLs and opens them in a new tab', async () => {
    // Bug fix: a docs-authored link like `[Quickstart](/quickstart)`
    // was being rendered by ReactMarkdown as `<a href="/quickstart">`,
    // which the browser resolves against the FRONTEND origin (the
    // drawer's host shell) instead of the docs origin — landing the
    // user on `http://localhost:8090/quickstart` rather than
    // `http://localhost:4321/quickstart`. The custom `DocsLink`
    // renderer prepends `DOCS_BASE_URL` to anything that doesn't
    // already carry a scheme, and opens in a new tab to match the
    // existing "Read full docs" button at the drawer's footer.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'how-to',
        title: 'How do I…',
        summary:
          'New here? Start with the [Quickstart](/quickstart) — the cards below assume you have a workspace.',
        canonicalUrl: '/how-to/',
      }),
    )
    render(<HelpPanel slug="how-to" open={true} onOpenChange={() => {}} />)
    const link = await screen.findByRole('link', { name: /Quickstart/i })
    // The href is absolute, anchored at the docs origin — NOT the
    // frontend's same-origin '/quickstart'.
    expect(link.getAttribute('href')).toMatch(/\/\/[^/]+\/quickstart$/)
    expect(link.getAttribute('href')).not.toMatch(/^\/quickstart/)
    // New-tab + safe `rel` matches the Read-full-docs footer link's
    // shape so the drawer's host page is never replaced by a docs
    // navigation.
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
  })

  it('leaves protocol-relative links (//host/path) in the summary untouched', async () => {
    // Regression guard: a protocol-relative
    // href like `//cdn.example.com/foo` must NOT be rewritten as
    // `${DOCS_BASE_URL}//cdn.example.com/foo`, which would change
    // the destination. The browser resolves the scheme from the
    // current page; this is standard semantics.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'glossary',
        title: 'Glossary',
        summary: 'CDN-hosted asset: [logo](//cdn.example.com/logo.svg).',
        canonicalUrl: '/glossary/',
      }),
    )
    render(<HelpPanel slug="glossary" open={true} onOpenChange={() => {}} />)
    const link = await screen.findByRole('link', { name: /logo/i })
    expect(link.getAttribute('href')).toBe('//cdn.example.com/logo.svg')
  })

  it('drops the navigation affordance for unsafe schemes (javascript:, data:)', async () => {
    // Defense in depth: a malicious or
    // accidental `javascript:` href in a summary must NOT become a
    // clickable affordance. The author's visible text stays (so
    // the prose still reads sensibly) but the navigation is
    // dropped — rendered as a plain text span.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'glossary',
        title: 'Glossary',
        summary:
          'Two suspicious links: [alert](javascript:alert(1)) and [data](data:text/html,<h1>x).',
        canonicalUrl: '/glossary/',
      }),
    )
    render(<HelpPanel slug="glossary" open={true} onOpenChange={() => {}} />)
    // The text 'alert' is still in the document but NOT as a link.
    expect(await screen.findByText(/alert/)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /^alert$/i })).toBeNull()
    expect(screen.queryByRole('link', { name: /^data$/i })).toBeNull()
  })

  it('resolves fragment-only hrefs (#section) against the canonical topic URL', async () => {
    // A summary that authors `[earlier step](#step-3)` should land
    // the user on the docs canonical page's fragment, NOT scroll
    // the frontend host page (which has no such anchor). Resolves
    // through `new URL(href, base)` where the base includes the
    // topic's canonical URL.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'how-to',
        title: 'How do I…',
        summary:
          'See [step three](#step-3) once you have a workspace.',
        canonicalUrl: '/how-to/',
      }),
    )
    render(<HelpPanel slug="how-to" open={true} onOpenChange={() => {}} />)
    const link = await screen.findByRole('link', { name: /step three/i })
    // The href anchors at the docs origin, on the topic's canonical
    // page, with the fragment intact.
    expect(link.getAttribute('href')).toMatch(/\/\/[^/]+\/how-to\/#step-3$/)
  })

  it('leaves absolute-URL links (http/mailto) in the summary untouched', async () => {
    // Defensive: a summary that ever cites an external resource (a
    // Playwright doc page, a support email) must not get its scheme
    // mangled by the docs-base-URL rewrite.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'glossary',
        title: 'Glossary',
        summary:
          'Background reading: [Playwright fixtures](https://playwright.dev/docs/test-fixtures). Email [support](mailto:help@ottotester.ai) if stuck.',
        canonicalUrl: '/glossary/',
      }),
    )
    render(<HelpPanel slug="glossary" open={true} onOpenChange={() => {}} />)
    const pw = await screen.findByRole('link', { name: /Playwright fixtures/i })
    expect(pw.getAttribute('href')).toBe('https://playwright.dev/docs/test-fixtures')
    const email = screen.getByRole('link', { name: /support/i })
    expect(email.getAttribute('href')).toBe('mailto:help@ottotester.ai')
  })

  it('renders a related-topics list when the payload includes one', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'how-to',
        title: 'How do I…',
        summary: 'The verb-first hub: scan the cards by what you are trying to do.',
        canonicalUrl: '/how-to/',
        related: [
          {
            title: 'Run my first test',
            description: 'From a fresh account to a first passing test in about ten minutes.',
            href: '/quickstart',
          },
          {
            title: 'Add a variant for a new environment',
            description: 'Add a staging or prod URL alongside an existing application.',
            href: '/variants#add-a-variant',
          },
        ],
      }),
    )
    render(<HelpPanel slug="how-to" open={true} onOpenChange={() => {}} />)

    // Both titles appear, both descriptions appear.
    expect(await screen.findByText('Run my first test')).toBeInTheDocument()
    expect(screen.getByText(/first passing test in about ten minutes/i)).toBeInTheDocument()
    expect(screen.getByText('Add a variant for a new environment')).toBeInTheDocument()

    // Each row is a link that anchors at the docs origin (NOT the
    // frontend's same-origin path) and opens in a new tab. Fragment
    // hrefs (`#add-a-variant`) must survive the rewrite intact —
    // the docs page anchors are the load-bearing target.
    const firstRow = screen.getByRole('link', { name: /Run my first test/i })
    expect(firstRow.getAttribute('href')).toMatch(/\/\/[^/]+\/quickstart$/)
    expect(firstRow.getAttribute('target')).toBe('_blank')

    const secondRow = screen.getByRole('link', { name: /Add a variant/i })
    expect(secondRow.getAttribute('href')).toMatch(/\/\/[^/]+\/variants#add-a-variant$/)
  })

  it('skips related-list rows whose href carries an unsafe scheme (defense in depth)', async () => {
    // Schema validation in apps/docs/src/content.config.ts already
    // blocks `javascript:`/`data:` from ever shipping in the JSON,
    // but the drawer is a second layer in case (a) the schema is
    // ever loosened, (b) a payload is served from a non-Astro
    // pipeline, or (c) frontmatter validation is bypassed during
    // a hot reload. The unsafe row is skipped entirely; safe rows
    // alongside it still render.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'how-to',
        title: 'How do I…',
        summary: 'Pick an entry.',
        canonicalUrl: '/how-to/',
        related: [
          {
            title: 'Safe entry',
            description: 'A normal docs-relative row.',
            href: '/quickstart',
          },
          {
            title: 'Sneaky entry',
            description: 'Should not render as a link.',
            href: 'javascript:alert(1)',
          },
        ],
      }),
    )
    render(<HelpPanel slug="how-to" open={true} onOpenChange={() => {}} />)
    expect(await screen.findByRole('link', { name: /Safe entry/i })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Sneaky entry/i })).toBeNull()
    // The row's text content should also be absent — the schema-
    // validated upstream contract is "drop unsafe rows entirely,"
    // not "render text without a link," because the user has no
    // way to act on a non-clickable row in a tap-list. Distinct
    // from the body-Markdown path where unsafe schemes degrade to
    // a plain `<span>` to preserve the surrounding prose.
    expect(screen.queryByText('Sneaky entry')).toBeNull()
  })

  it('skips a related row whose unsafe scheme is hidden by a newline, a tab or a leading space', async () => {
    // `new URL` drops tabs, newlines and leading spaces before reading the
    // scheme, so these are `javascript:` once parsed though the prefix check
    // never sees one. The parsed address is checked too.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'how-to',
        title: 'How do I…',
        summary: 'Pick an entry.',
        canonicalUrl: '/how-to/',
        related: [
          { title: 'Safe entry', description: 'Fine.', href: '/quickstart' },
          { title: 'Newline entry', description: 'Unsafe.', href: 'java\nscript:alert(1)' },
          { title: 'Tab entry', description: 'Unsafe.', href: 'java\tscript:alert(2)' },
          { title: 'Space entry', description: 'Unsafe.', href: ' javascript:alert(3)' },
        ],
      }),
    )
    render(<HelpPanel slug="how-to" open={true} onOpenChange={() => {}} />)
    expect(await screen.findByRole('link', { name: /Safe entry/i })).toBeInTheDocument()
    for (const name of [/Newline entry/i, /Tab entry/i, /Space entry/i]) {
      expect(screen.queryByRole('link', { name })).toBeNull()
    }
    for (const link of screen.queryAllByRole('link')) {
      expect(link.getAttribute('href') ?? '').not.toMatch(/^javascript:/i)
    }
  })

  it('does NOT render a related-topics list when the payload omits one', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'variants',
        title: "What's a variant",
        summary: 'A variant is a saved configuration.',
        canonicalUrl: '/variants/',
      }),
    )
    render(<HelpPanel slug="variants" open={true} onOpenChange={() => {}} />)
    await screen.findByRole('heading', { name: "What's a variant" })
    // The semantic list landmark only appears when there's data —
    // a topic without `related` should NOT have an empty list
    // floating under its summary.
    expect(screen.queryByRole('list', { name: /Related actions/i })).toBeNull()
  })

  it('renders into document.body via a portal (not inside the caller tree)', () => {
    // Regression guard: the panel uses `position: fixed`, which
    // resolves against the nearest ancestor with a `transform`,
    // `filter`, or `backdrop-filter` — not the viewport. The top
    // `<header>` sets `backdrop-blur-sm`, so a non-portaled
    // HelpPanel mounted inside it clips to the 56px header strip
    // and appears half-hidden. The portal is what keeps the drawer
    // anchored to the viewport regardless of mount point.
    //
    // Mocked fetch never resolves on purpose — this test only cares
    // about the portal placement of the dialog wrapper, not the
    // loaded content. A resolving mock would fire a post-render
    // setState on a later microtask and surface as `act(...)`
    // warnings under React's strict-act mode (per Copilot review).
    fetchMock.mockReturnValueOnce(new Promise<Response>(() => {}))
    const { container } = render(
      <HelpPanel slug="variants" open={true} onOpenChange={() => {}} />,
    )
    // The component returns a portal, so the React render container
    // itself stays empty of help markup.
    expect(container.querySelector('[role="dialog"][aria-label="Help"]')).toBeNull()
    // But the dialog IS in the document, drawn at the page level.
    const dialog = document.querySelector('[role="dialog"][aria-label="Help"]')
    expect(dialog).not.toBeNull()
    // React Aria's Modal portals its backdrop to <body>, and the dialog sits
    // inside it, outside the caller's tree.
    expect(container.contains(dialog)).toBe(false)
    expect(document.body.contains(dialog)).toBe(true)
  })

  it('puts focus on Close when it opens, and keeps Tab inside it', async () => {
    fetchMock.mockReturnValueOnce(new Promise<Response>(() => {}))
    render(
      <>
        <button type="button">outside</button>
        <HelpPanel slug="variants" open={true} onOpenChange={() => {}} />
      </>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Help' })
    // Focus lands on Close, as before the move to the shared Drawer.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close help' })).toHaveFocus())
    await userEvent.tab()
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('closes on Escape', async () => {
    fetchMock.mockReturnValueOnce(new Promise<Response>(() => {}))
    const onOpenChange = vi.fn()
    render(<HelpPanel slug="variants" open={true} onOpenChange={onOpenChange} />)
    const dialog = screen.getByRole('dialog', { name: 'Help' })
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
    await userEvent.keyboard('{Escape}')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('cancels in-flight fetch state when closed before resolution', async () => {
    let resolveFn: ((res: Response) => void) | undefined
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFn = resolve
      }),
    )
    const onOpenChange = vi.fn()
    const { rerender } = render(
      <HelpPanel slug="variants" open={true} onOpenChange={onOpenChange} />,
    )
    rerender(<HelpPanel slug="variants" open={false} onOpenChange={onOpenChange} />)
    await act(async () => {
      resolveFn?.(
        jsonResponse({
          slug: 'variants',
          title: "What's a variant",
          summary: 'Summary',
          canonicalUrl: '/variants/',
        }),
      )
    })
    expect(screen.queryByRole('heading', { name: "What's a variant" })).not.toBeInTheDocument()
  })
})

// The self-hosted image sets the docs address to the path `/docs` and
// serves its own copy there. Every docs-root path must land under it, not
// on the app's own address. `DOCS_BASE_URL` is read when the module loads,
// so these load a fresh copy with the setting stubbed.
describe('HelpPanel with a path docs address (the self-hosted image)', () => {
  let Panel: typeof HelpPanel
  const origin = window.location.origin

  beforeEach(async () => {
    vi.stubEnv('VITE_DOCS_BASE_URL', '/docs')
    vi.resetModules()
    ;({ HelpPanel: Panel } = await import('../HelpPanel'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('fetches the topic from the install itself, under /docs', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ slug: 'variants', title: 'Variants', summary: 'x', canonicalUrl: '/variants/' }))
    render(<Panel slug="variants" open={true} onOpenChange={() => {}} />)
    await screen.findByRole('heading', { name: 'Variants' })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${origin}/docs/help/variants.json`)
    expect(screen.getByRole('link', { name: /Read full docs/i }).getAttribute('href')).toBe(`${origin}/docs/variants/`)
  })

  it('puts root paths, fragments and relative paths under /docs, and keeps the scheme rules', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        slug: 'fix-failing-test',
        title: 'Fix a failing test',
        summary:
          'See the [Quickstart](/quickstart), [step 3](#step-3), [a sibling](quickstart), '
          + '[GitHub](https://github.com/example) and [bad](javascript:alert(1)).',
        canonicalUrl: '/fix-failing-test/',
        related: [{ title: 'Add a variant', description: 'd', href: '/variants#add-a-variant' }],
      }),
    )
    render(<Panel slug="fix-failing-test" open={true} onOpenChange={() => {}} />)
    const href = async (name: RegExp) => (await screen.findByRole('link', { name })).getAttribute('href')
    expect(await href(/^Quickstart$/)).toBe(`${origin}/docs/quickstart`)
    expect(await href(/^step 3$/)).toBe(`${origin}/docs/fix-failing-test/#step-3`)
    expect(await href(/^a sibling$/)).toBe(`${origin}/docs/fix-failing-test/quickstart`)
    expect(await href(/^GitHub$/)).toBe('https://github.com/example')
    expect(screen.queryByRole('link', { name: /^bad$/ })).not.toBeInTheDocument()
    expect(await href(/Add a variant/)).toBe(`${origin}/docs/variants#add-a-variant`)
  })
})
