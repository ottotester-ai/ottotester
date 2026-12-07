/**
 * RouterLink — React Aria's `Link`, moving through React Router.
 *
 * React Aria's links navigate through a `RouterProvider`. This wraps each
 * link in one built from the router it sits in, so an in-app path moves
 * without a page load wherever the link is: in the app, or in a test's
 * `MemoryRouter`. Outside any router (a stand-alone page) it is a plain
 * link. Ctrl, Cmd and middle-click still open a new tab, which React Aria
 * handles.
 *
 * Only an in-app path (one starting with "/", but not "//") goes through
 * the router. Anything else, such as `https:`, `mailto:` or an editor's
 * `cursor://` or `vscode:` link, is left as it is: the router would read
 * it as an app path.
 *
 * Used by `Button` and `Chip` for their `href`. A screen wants one of
 * those, not this.
 */
import * as React from 'react'
import { Link as AriaLink, RouterProvider, type LinkProps } from 'react-aria-components'
import { useHref, useInRouterContext, useNavigate } from 'react-router-dom'

function WithRouter({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate()
  return (
    <RouterProvider navigate={(to) => navigate(to)} useHref={(to) => useHref(to)}>
      {children}
    </RouterProvider>
  )
}

/** A path inside this app: "/runs/1", not "//host/x" or "cursor://x". */
export function isAppPath(href: string | undefined): boolean {
  return typeof href === 'string' && href.startsWith('/') && !href.startsWith('//')
}

export const RouterLink = React.forwardRef<HTMLAnchorElement, LinkProps>((props, ref) => {
  const link = <AriaLink ref={ref} {...props} />
  return useInRouterContext() && isAppPath(props.href) ? <WithRouter>{link}</WithRouter> : link
})
RouterLink.displayName = 'RouterLink'
