/**
 * `useOrgEntitlements` + `useHasFeature`.
 *
 * Fetches the current org's effective entitlements via
 * `orgEntitlementsAPI.getByOrgId` and exposes both the raw object and
 * the convenience `hasFeature(key)` predicate. Every gated frontend
 * surface (Slack integration, SSO, etc.) consumes one of these.
 *
 * The fetch fires once per (orgId) and caches in module state for
 * the session — entitlements rarely change during a session, and a
 * stale read for a few minutes is acceptable (the next route reload
 * picks up the change). For real-time invalidation, the admin
 * Billing UI's "Edit plan" / "Publish new version" actions can
 * `invalidateOrgEntitlements(orgId)` after a successful save.
 *
 * Returning `null` while loading + an empty feature set on error is
 * the safer default for gating — features render LOCKED until the
 * read confirms they're unlocked, so a transient API failure can't
 * accidentally show a paid surface.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  orgEntitlementsAPI,
  type OrgEntitlementsResponse,
} from '@/lib/api'

/** Per-orgId entitlements cache + the in-flight promise so multiple
 * components mounting at once share one fetch. */
const cache = new Map<string, Promise<OrgEntitlementsResponse>>()

function fetchEntitlements(orgId: string): Promise<OrgEntitlementsResponse> {
  let p = cache.get(orgId)
  if (!p) {
    p = orgEntitlementsAPI.getByOrgId(orgId).catch((err) => {
      // Drop the failed promise from cache so a retry fires a fresh
      // request rather than reusing the rejection forever.
      cache.delete(orgId)
      throw err
    })
    cache.set(orgId, p)
  }
  return p
}

/** Clear the cached entitlements for an org — call after a save that
 * changed the org's plan / override. */
export function invalidateOrgEntitlements(orgId: string): void {
  cache.delete(orgId)
}

export interface UseOrgEntitlementsResult {
  /** Loaded entitlements, or `null` while fetching / on error. */
  entitlements: OrgEntitlementsResponse | null
  /** Lock-state predicate. Returns `false` while loading so gated
   * surfaces render locked until the read confirms entitlement. */
  hasFeature: (key: string) => boolean
  /** True while the initial fetch is in flight (no cached data). */
  loading: boolean
  /** Error string from the initial fetch, if any. The hook still
   * returns `hasFeature: () => false` in this state so the gating
   * stays safe. */
  error: string | null
}

export function useOrgEntitlements(
  orgId: string | undefined,
): UseOrgEntitlementsResult {
  const [data, setData] = useState<OrgEntitlementsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  // Which org the results above belong to. The effect below resets them
  // only after a render, so on the first render after `orgId` changes they
  // still describe the previous org. Comparing against this hides them
  // until the current org's answer arrives, so no caller (a redirect, a
  // gated tab) ever acts on the previous org's features.
  const [loadedFor, setLoadedFor] = useState<string | undefined>(undefined)

  useEffect(() => {
    if (!orgId) {
      setData(null)
      setError(null)
      setLoading(false)
      return
    }
    let cancelled = false
    // Clear the previous org's entitlements immediately so `hasFeature`
    // returns false for the duration of the in-flight fetch rather than
    // reflecting the PRIOR org. Without this, switching orgs briefly
    // evaluates features against the old org and can flash a gated
    // surface (e.g. the Run Budgets tab) before the new org's read
    // resolves — this honors the documented "false while loading"
    // contract the hook already promises.
    setData(null)
    setError(null)
    setLoading(true)
    fetchEntitlements(orgId)
      .then((r) => {
        if (cancelled) return
        setData(r)
        setError(null)
        setLoadedFor(orgId)
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : 'Failed to read entitlements')
        setLoadedFor(orgId)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [orgId])

  // With no org there is nothing to load and nothing to report, so it is
  // not loading and has no features, whatever an earlier org returned.
  const current = orgId !== undefined && loadedFor === orgId
  const featureSet = useMemo(() => {
    return new Set(current ? data?.features ?? [] : [])
  }, [data, current])

  const hasFeature = useMemo(() => {
    return (key: string) => featureSet.has(key)
  }, [featureSet])

  return {
    entitlements: current ? data : null,
    hasFeature,
    loading: orgId === undefined ? false : loading || !current,
    error: current ? error : null,
  }
}
