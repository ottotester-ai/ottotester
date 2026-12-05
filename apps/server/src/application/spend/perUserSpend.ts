/**
 * perUserSpend — the ONE resolver that turns an `OrgUsage.byUser` map into
 * display-ready per-user spend rows.
 *
 * ## Why this module exists (one builder, two surfaces)
 *
 * Two composers need the same `byUser` → rows resolution:
 *
 *   • `creditView.ts` — the customer AI-credit card (who spent credits this
 *     period), gated dark until launch.
 *   • `usageView.ts` — the always-visible Org → Usage tab's per-user AI
 *     breakdown.
 *
 * The resolution lived in `creditView.ts` first. Rather than have the
 * plan-usage composer import from the credit-card composer — a sideways
 * coupling of two peer read-surfaces, and a "credits"-named type on a
 * surface that shows dollars when the flag is off — the shared resolver is
 * extracted here, named for what it produces (per-user SPEND, a neutral
 * `costCents`), and BOTH composers call it. One builder, no duplicate.
 *
 * The `costCents` figure is unit-neutral: the caller decides whether to show
 * it as dollars or AI credits (1 credit = 1 cent). This module never picks a
 * unit — it only attributes spend to people.
 *
 * Layer placement: `application/billing/` — orchestration composing the
 * org-usage repository's per-user map + the user-lookup helper. Sibling of
 * `creditView.ts` and `usageView.ts`. One-directional imports only
 * (application → domain / infrastructure).
 */
import { SYSTEM_USER_KEY } from '@server/domain/spend/orgUsageRepository.js'
import { resolveUsersByIds } from '@server/infrastructure/users/userLookups.js'

/** One line of the per-user spend breakdown.
 *
 *  - `user`   — a real team member; `label` is their email (or name).
 *  - `system` — automated spend with no human trigger (scheduled / CI /
 *               background), grouped under one row.
 *  - `former` — spend attributed to an account that no longer exists;
 *               `label` is a neutral placeholder. */
export interface PerUserSpendRow {
  kind: 'user' | 'system' | 'former'
  label: string
  /** This member (or the system bucket) spent this period, in integer
   *  cents. Unit-neutral — the caller renders it as dollars or credits. */
  costCents: number
}

/** The per-user spend breakdown for a period. `rows` + the running total
 * reconcile: the sum of `rows[].costCents` equals `totalCents`, which
 * equals the period's attributed spend (the same `agentCostCents` meter). */
export interface PerUserSpend {
  rows: PerUserSpendRow[]
  /** Sum of all rows — the period total, for reconciliation. */
  totalCents: number
}

/** Build the per-user spend breakdown from an `OrgUsage.byUser` map,
 * resolving each real user id to a display label.
 *
 *  - The reserved `system` key (spend with no human trigger) →
 *    one "System / automated" row.
 *  - A resolvable id → the user's email (or name).
 *  - An id that no longer resolves (deleted account) → a neutral
 *    "Former user" row, so the spend is never dropped and the rows still
 *    reconcile to the period total.
 *
 * Rows are sorted by spend, descending, with the system row pinned last
 * (it reads as a footnote to the human rows). User resolution is fail-soft
 * (`resolveUsersByIds` returns `{}` on any DB hiccup) — a lookup blip
 * degrades labels to "Former user", it never fails the view or drops spend.
 *
 * `periodTotalCents` is the period's total attributed spend
 * (`OrgUsage.agentCostCents`), used only to guarantee reconciliation. If
 * the `byUser` map doesn't account for all of it — legacy docs from before
 * per-user attribution, or a period whose spend predates the
 * rebuild — the shortfall is folded into the "System / automated" bucket
 * (the same place unattributed spend goes), so the rows always
 * reconcile to the total instead of rendering an empty (or short)
 * breakdown against a non-zero total. Omit it (or pass the map's own sum)
 * when there is nothing extra to reconcile against. */
export async function composePerUserSpend(
  byUser: Record<string, { costCents: number }> | undefined,
  periodTotalCents?: number,
): Promise<PerUserSpend> {
  const entries = Object.entries(byUser ?? {}).filter(
    ([, v]) => v && typeof v.costCents === 'number' && v.costCents > 0,
  )
  const attributedCents = entries.reduce((sum, [, v]) => sum + v.costCents, 0)

  // Resolve only the real ids — the reserved system key is not a user.
  const userIds = entries.map(([key]) => key).filter((key) => key !== SYSTEM_USER_KEY)
  const resolved = await resolveUsersByIds(userIds)

  const rows: PerUserSpendRow[] = entries.map(([key, v]) => {
    if (key === SYSTEM_USER_KEY) {
      return { kind: 'system', label: 'System / automated', costCents: v.costCents }
    }
    const user = resolved[key]
    if (!user) {
      // Attribution preserved: the spend still shows, under a neutral
      // label, rather than vanishing when an account is deleted.
      return { kind: 'former', label: 'Former user', costCents: v.costCents }
    }
    const label = user.email ?? user.name ?? 'Team member'
    return { kind: 'user', label, costCents: v.costCents }
  })

  rows.sort((a, b) => {
    if (a.kind === 'system' && b.kind !== 'system') return 1
    if (b.kind === 'system' && a.kind !== 'system') return -1
    return b.costCents - a.costCents
  })

  // Reconciliation fallback: close any POSITIVE gap between the
  // period total and what `byUser` attributed by adding it to System —
  // so a doc that metered spend but has no (or partial) per-user
  // attribution still reconciles instead of showing an empty breakdown.
  // A fully-attributed period (sum at or above the total) is untouched.
  // System already sorts last, so merging into / appending it keeps order.
  const gap = (periodTotalCents ?? attributedCents) - attributedCents
  if (gap > 0) {
    const systemRow = rows.find((r) => r.kind === 'system')
    if (systemRow) {
      systemRow.costCents += gap
    } else {
      rows.push({ kind: 'system', label: 'System / automated', costCents: gap })
    }
  }

  return { rows, totalCents: attributedCents + Math.max(0, gap) }
}
