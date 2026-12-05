/**
 * A `render` wrapper that supplies a TanStack Query client, for tests of
 * screens that use one (for example, to mark the dashboard's coverage as
 * out of date after a save) but whose test is not about queries.
 *
 * Pass a client to inspect its cache afterwards; otherwise a fresh one
 * with retries off is made per call, so tests never share a cache.
 */
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

export function queryClientWrapper(
  client: QueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return function QueryClientWrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}
