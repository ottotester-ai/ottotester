/**
 * Schema-level tests for the two plan artifacts.
 *
 * `agentEmittedPlanSchema` is what the `update_plan` tool validates
 * incoming args against — agents publish into this shape during their
 * loop, vocabulary `{pending, tried, failed, abandoned}` (no
 * `verified`). `canonicalPlanSchema` is what the verifier produces
 * after the post-loop Playwright run, vocabulary `{verified, failed,
 * abandoned}` — terminal only. Downstream consumers (extractor, BI)
 * read the canonical shape.
 *
 * Both schemas share the item-shape fields and the verdict vocabulary;
 * they differ in which item-status values are legal and what the
 * terminal-state validator demands. These tests cover the surface of
 * both, plus the new `mcpVerifiedDuringExploration` quality-of-evidence
 * flag the generator uses to preserve its MCP-during-exploration
 * observations across canonicalization.
 */
import { describe, it, expect } from 'vitest'
import {
  agentEmittedPlanSchema,
  agentEmittedItemSchema,
  agentEmittedItemStatusSchema,
  canonicalPlanSchema,
  canonicalItemSchema,
  canonicalItemStatusSchema,
  planItemCategorySchema,
  planFinalVerdictSchema,
  captureUpdatePlanCall,
  generatorAgentEmittedPlanSchema,
  generatorAgentEmittedPlanSchemaFor,
  itemsNotSeenWorking,
  itemsNotSeenWorkingInRawCall,
  type AgentEmittedPlan,
  type Plan,
} from '@server/application/agents/plan.js'
import { updatePlanInputSchema } from '@server/application/mcp/tools/updatePlan.js'

function validAgentItem(
  overrides: Partial<AgentEmittedPlan['items'][number]> = {},
): AgentEmittedPlan['items'][number] {
  return {
    id: 'item-1',
    category: 'selector',
    hypothesis: 'getByText("Closed") matches every status cell.',
    approach: 'Scope to the filter region.',
    status: 'pending',
    ...overrides,
  }
}

function validAgentPlan(overrides: Partial<AgentEmittedPlan> = {}): AgentEmittedPlan {
  return {
    summary: 'Diagnose and fix the strict-mode failure on getByText',
    items: [validAgentItem()],
    ...overrides,
  }
}

function validCanonicalItem(
  overrides: Partial<Plan['items'][number]> = {},
): Plan['items'][number] {
  return {
    id: 'item-1',
    category: 'selector',
    hypothesis: 'h',
    approach: 'a',
    status: 'verified',
    outcomeNotes: 'observed clean resolution',
    ...overrides,
  }
}

function validCanonicalPlan(overrides: Partial<Plan> = {}): Plan {
  return {
    summary: 's',
    items: [validCanonicalItem()],
    ...overrides,
  }
}

/* ── Status enums ───────────────────────────────────────────────────── */

describe('agentEmittedItemStatusSchema', () => {
  it('accepts the four agent-emitted statuses (no verified)', () => {
    for (const s of ['pending', 'tried', 'failed', 'abandoned']) {
      expect(agentEmittedItemStatusSchema.parse(s)).toBe(s)
    }
  })

  it('rejects verified — that status is reserved for the verifier', () => {
    expect(() => agentEmittedItemStatusSchema.parse('verified')).toThrow()
  })

  it('rejects unknown statuses', () => {
    expect(() => agentEmittedItemStatusSchema.parse('done')).toThrow()
  })
})

describe('canonicalItemStatusSchema', () => {
  it('accepts the three terminal canonical statuses', () => {
    for (const s of ['verified', 'failed', 'abandoned']) {
      expect(canonicalItemStatusSchema.parse(s)).toBe(s)
    }
  })

  it('rejects pending and tried — those are agent-emitted only', () => {
    expect(() => canonicalItemStatusSchema.parse('pending')).toThrow()
    expect(() => canonicalItemStatusSchema.parse('tried')).toThrow()
  })
})

describe('planItemCategorySchema', () => {
  it('accepts every hint category (shared between both schemas)', () => {
    for (const c of ['selector', 'assertion', 'timing', 'interaction', 'navigation', 'structure']) {
      expect(planItemCategorySchema.parse(c)).toBe(c)
    }
  })

  it('rejects categories outside the Hint vocabulary', () => {
    expect(() => planItemCategorySchema.parse('exploration')).toThrow()
  })
})

describe('planFinalVerdictSchema', () => {
  it('accepts complete / partial / failed', () => {
    for (const v of ['complete', 'partial', 'failed']) {
      expect(planFinalVerdictSchema.parse(v)).toBe(v)
    }
  })

  it('rejects unknown verdicts', () => {
    expect(() => planFinalVerdictSchema.parse('success')).toThrow()
  })
})

/* ── Agent-emitted item + plan ──────────────────────────────────────── */

describe('agentEmittedItemSchema', () => {
  it('round-trips a fully populated item including mcpVerifiedDuringExploration', () => {
    const item = validAgentItem({
      status: 'tried',
      outcomeNotes: 'edit applied',
      mcpVerifiedDuringExploration: true,
    })
    expect(agentEmittedItemSchema.parse(item)).toEqual(item)
  })

  it('accepts omitted mcpVerifiedDuringExploration (healer items never set it)', () => {
    const item = validAgentItem({ status: 'tried' })
    const parsed = agentEmittedItemSchema.parse(item)
    expect(parsed.mcpVerifiedDuringExploration).toBeUndefined()
  })

  it('rejects an empty id', () => {
    expect(() => agentEmittedItemSchema.parse(validAgentItem({ id: '' }))).toThrow()
  })

  it('rejects an item with status=verified — agents cannot self-report verification', () => {
    expect(() =>
      agentEmittedItemSchema.parse({
        ...validAgentItem(),
        status: 'verified' as unknown as 'pending',
      }),
    ).toThrow()
  })
})

describe('agentEmittedPlanSchema', () => {
  it('round-trips a minimal plan with one pending item and no verdict', () => {
    const plan = validAgentPlan()
    expect(agentEmittedPlanSchema.parse(plan)).toEqual(plan)
  })

  it('rejects duplicate item ids', () => {
    expect(() =>
      agentEmittedPlanSchema.parse(
        validAgentPlan({
          items: [validAgentItem({ id: 'dup' }), validAgentItem({ id: 'dup' })],
        }),
      ),
    ).toThrow(/unique/)
  })

  describe('outcomeNotes evidentiary discipline (agent-emitted)', () => {
    // `pending` and `tried` items legitimately have no outcome yet —
    // notes are optional there. `failed` and `abandoned` are settled
    // negative signal and must carry the reason.
    it('accepts pending without outcomeNotes', () => {
      expect(agentEmittedPlanSchema.parse(validAgentPlan({ items: [validAgentItem({ status: 'pending' })] }))).toBeTruthy()
    })

    it('accepts tried without outcomeNotes', () => {
      expect(agentEmittedPlanSchema.parse(validAgentPlan({ items: [validAgentItem({ status: 'tried' })] }))).toBeTruthy()
    })

    it('rejects failed without outcomeNotes', () => {
      expect(() =>
        agentEmittedPlanSchema.parse(validAgentPlan({ items: [validAgentItem({ status: 'failed' })] })),
      ).toThrow(/outcomeNotes/)
    })

    it('rejects abandoned without outcomeNotes', () => {
      expect(() =>
        agentEmittedPlanSchema.parse(validAgentPlan({ items: [validAgentItem({ status: 'abandoned' })] })),
      ).toThrow(/outcomeNotes/)
    })
  })

  describe('terminal-state consistency (agent-emitted vocabulary)', () => {
    // For agent-emitted plans the verdict semantics are:
    //   complete  every item tried
    //   partial   ≥1 tried AND ≥1 failed/abandoned
    //   failed    no tried (every item is failed or abandoned)
    it('accepts finalVerdict=complete with every item tried', () => {
      expect(
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'tried' }),
              validAgentItem({ id: 'b', status: 'tried' }),
            ],
            finalVerdict: 'complete',
          }),
        ),
      ).toBeTruthy()
    })

    it('rejects finalVerdict=complete with a pending item (work undone)', () => {
      expect(() =>
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'tried' }),
              validAgentItem({ id: 'b', status: 'pending' }),
            ],
            finalVerdict: 'complete',
          }),
        ),
      ).toThrow(/Terminal plan state is inconsistent/)
    })

    it('rejects finalVerdict=complete with a failed item alongside tried', () => {
      expect(() =>
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'tried' }),
              validAgentItem({ id: 'b', status: 'failed', outcomeNotes: 'gave up' }),
            ],
            finalVerdict: 'complete',
          }),
        ),
      ).toThrow(/Terminal plan state is inconsistent/)
    })

    it('accepts finalVerdict=partial with a tried + abandoned', () => {
      expect(
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'tried' }),
              validAgentItem({ id: 'b', status: 'abandoned', outcomeNotes: 'out of scope' }),
            ],
            finalVerdict: 'partial',
          }),
        ),
      ).toBeTruthy()
    })

    it('rejects finalVerdict=partial with no tried items', () => {
      expect(() =>
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'failed', outcomeNotes: 'edit rejected' }),
              validAgentItem({ id: 'b', status: 'abandoned', outcomeNotes: 'noop' }),
            ],
            finalVerdict: 'partial',
          }),
        ),
      ).toThrow(/Terminal plan state is inconsistent/)
    })

    it('accepts finalVerdict=failed with only failed/abandoned items', () => {
      expect(
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'failed', outcomeNotes: 'edit rejected' }),
              validAgentItem({ id: 'b', status: 'abandoned', outcomeNotes: 'gave up' }),
            ],
            finalVerdict: 'failed',
          }),
        ),
      ).toBeTruthy()
    })

    it('rejects finalVerdict=failed with any tried item', () => {
      expect(() =>
        agentEmittedPlanSchema.parse(
          validAgentPlan({
            items: [
              validAgentItem({ id: 'a', status: 'tried' }),
              validAgentItem({ id: 'b', status: 'failed', outcomeNotes: 'edit rejected' }),
            ],
            finalVerdict: 'failed',
          }),
        ),
      ).toThrow(/Terminal plan state is inconsistent/)
    })
  })
})

/* ── Canonical item + plan ──────────────────────────────────────────── */

describe('canonicalItemSchema', () => {
  it('round-trips an item with each terminal status', () => {
    for (const status of ['verified', 'failed', 'abandoned'] as const) {
      const item = validCanonicalItem({ status, outcomeNotes: `notes for ${status}` })
      expect(canonicalItemSchema.parse(item)).toEqual(item)
    }
  })

  it('preserves mcpVerifiedDuringExploration across canonicalization', () => {
    const item = validCanonicalItem({ mcpVerifiedDuringExploration: true })
    expect(canonicalItemSchema.parse(item).mcpVerifiedDuringExploration).toBe(true)
  })

  it('rejects pending — canonical is terminal-only', () => {
    expect(() =>
      canonicalItemSchema.parse({
        ...validCanonicalItem(),
        status: 'pending' as unknown as 'verified',
      }),
    ).toThrow()
  })
})

describe('canonicalPlanSchema', () => {
  it('round-trips a minimal plan', () => {
    const plan = validCanonicalPlan()
    expect(canonicalPlanSchema.parse(plan)).toEqual(plan)
  })

  it('requires every item to carry outcomeNotes (every item is terminal)', () => {
    expect(() =>
      canonicalPlanSchema.parse(
        validCanonicalPlan({
          items: [validCanonicalItem({ outcomeNotes: undefined })],
        }),
      ),
    ).toThrow(/outcomeNotes/)
  })

  describe('terminal-state consistency (canonical vocabulary)', () => {
    it('accepts finalVerdict=complete with every item verified', () => {
      expect(
        canonicalPlanSchema.parse(
          validCanonicalPlan({
            items: [
              validCanonicalItem({ id: 'a' }),
              validCanonicalItem({ id: 'b' }),
            ],
            finalVerdict: 'complete',
          }),
        ),
      ).toBeTruthy()
    })

    it('rejects finalVerdict=complete with a failed item', () => {
      expect(() =>
        canonicalPlanSchema.parse(
          validCanonicalPlan({
            items: [
              validCanonicalItem({ id: 'a' }),
              validCanonicalItem({ id: 'b', status: 'failed', outcomeNotes: 'r' }),
            ],
            finalVerdict: 'complete',
          }),
        ),
      ).toThrow(/inconsistent/)
    })

    it('accepts finalVerdict=partial with verified + failed mix', () => {
      expect(
        canonicalPlanSchema.parse(
          validCanonicalPlan({
            items: [
              validCanonicalItem({ id: 'a' }),
              validCanonicalItem({ id: 'b', status: 'failed', outcomeNotes: 'r' }),
            ],
            finalVerdict: 'partial',
          }),
        ),
      ).toBeTruthy()
    })

    it('accepts finalVerdict=failed with only failed/abandoned items', () => {
      expect(
        canonicalPlanSchema.parse(
          validCanonicalPlan({
            items: [
              validCanonicalItem({ id: 'a', status: 'failed', outcomeNotes: 'r' }),
              validCanonicalItem({ id: 'b', status: 'abandoned', outcomeNotes: 'noop' }),
            ],
            finalVerdict: 'failed',
          }),
        ),
      ).toBeTruthy()
    })
  })
})

/* ── captureUpdatePlanCall (the tool-call handler) ──────────────────── */

describe('captureUpdatePlanCall (shared healer + generator handler)', () => {
  it('returns ok=true with the parsed plan and a mid-loop ack on a valid agent-emitted call', () => {
    const args = {
      plan: {
        summary: 'fix the strict-mode failure',
        items: [
          {
            id: 'item-1',
            category: 'selector' as const,
            hypothesis: 'bare getByText matches every cell',
            approach: 'scope to the filter region',
            status: 'tried' as const,
          },
        ],
      },
    }
    const result = captureUpdatePlanCall(args, updatePlanInputSchema)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan).toEqual(args.plan)
    expect(result.ack).toContain('Plan captured.')
    expect(result.ack).toContain('1 item(s)')
    expect(result.ack).toContain('mid-loop')
  })

  it('accepts a terminal finalVerdict=complete with every item tried', () => {
    // The contradiction that motivated this: the prompt once told
    // the healer "use tried, never verified" but the schema required
    // every item to be verified for finalVerdict=complete. Both
    // statements are now true at the same time — the new agent-emitted
    // schema accepts tried as legitimate terminal for complete.
    const args = {
      plan: {
        summary: 'fix the strict-mode failure',
        items: [
          {
            id: 'item-1',
            category: 'selector' as const,
            hypothesis: 'h',
            approach: 'a',
            status: 'tried' as const,
          },
        ],
        finalVerdict: 'complete' as const,
      },
    }
    const result = captureUpdatePlanCall(args, updatePlanInputSchema)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.ack).toContain('finalVerdict=complete')
  })

  it('rejects verified as an agent-emitted status (verification is the verifier\'s job)', () => {
    const args = {
      plan: {
        summary: 'invalid — agents cannot claim verified',
        items: [
          {
            id: 'item-1',
            category: 'selector',
            hypothesis: 'h',
            approach: 'a',
            status: 'verified',
            outcomeNotes: 'pass',
          },
        ],
      },
    } as Record<string, unknown>
    const result = captureUpdatePlanCall(args, updatePlanInputSchema)
    expect(result.ok).toBe(false)
  })

  it('returns ok=false with an error ack on schema validation failure', () => {
    const badArgs = {
      plan: {
        summary: 'invalid',
        items: [
          {
            id: '',
            category: 'selector',
            hypothesis: 'h',
            approach: 'a',
            status: 'tried',
          },
        ],
      },
    } as Record<string, unknown>
    const result = captureUpdatePlanCall(badArgs, updatePlanInputSchema)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.ack).toContain('Error: update_plan args failed schema validation')
  })

  it('returns ok=false on completely malformed args (missing plan wrapper) without throwing', () => {
    const result = captureUpdatePlanCall(
      { summary: 'no wrapper', items: [] } as Record<string, unknown>,
      updatePlanInputSchema,
    )
    expect(result.ok).toBe(false)
  })
})

/* ── Steps the writer did not see working ────────────────────────────── */

describe('a final report with a step the writer did not see working', () => {
  const seen = validAgentItem({ id: 'p1', status: 'tried', mcpVerifiedDuringExploration: true })
  const unseen = validAgentItem({
    id: 'p2', status: 'tried', mcpVerifiedDuringExploration: false,
    outcomeNotes: 'Preview only shows a thumbnail; the Open text link opens the document.',
  })

  it('accepts partial on the shared schema, with every item tried', () => {
    expect(agentEmittedPlanSchema.safeParse(validAgentPlan({ items: [seen, unseen], finalVerdict: 'partial' })).success).toBe(true)
  })

  it('still refuses partial when every tried item was seen working and nothing failed', () => {
    expect(agentEmittedPlanSchema.safeParse(validAgentPlan({ items: [seen], finalVerdict: 'partial' })).success).toBe(false)
  })

  it('refuses complete from the writer, naming the rule', () => {
    const r = generatorAgentEmittedPlanSchema.safeParse(validAgentPlan({ items: [seen, unseen], finalVerdict: 'complete' }))
    expect(r.success).toBe(false)
    expect(r.error?.message).toMatch(/complete is not allowed/)
  })

  it('refuses a final writer report with a tried item missing the flag, but not a mid-loop one', () => {
    const noFlag = validAgentItem({ id: 'p3', status: 'tried' })
    expect(generatorAgentEmittedPlanSchema.safeParse(validAgentPlan({ items: [seen, noFlag], finalVerdict: 'complete' })).success).toBe(false)
    expect(generatorAgentEmittedPlanSchema.safeParse(validAgentPlan({ items: [seen, noFlag] })).success).toBe(true)
  })

  it('leaves the healer alone: no flag, complete is accepted', () => {
    const healed = validAgentItem({ status: 'tried' })
    expect(updatePlanInputSchema.safeParse({ plan: validAgentPlan({ items: [healed], finalVerdict: 'complete' }) }).success).toBe(true)
  })

  it('lists only the tried items flagged false', () => {
    expect(itemsNotSeenWorking(validAgentPlan({ items: [seen, unseen] })).map(i => i.id)).toEqual(['p2'])
    expect(itemsNotSeenWorking(undefined)).toEqual([])
  })
})

describe('the writer report refusals name the items, and a refused report still counts', () => {
  const unseen = validAgentItem({ id: 'viewer', status: 'tried', mcpVerifiedDuringExploration: false, outcomeNotes: 'Preview only shows a thumbnail.' })

  it('names the items missing the flag, and the unseen items behind a refused complete', () => {
    const missing = generatorAgentEmittedPlanSchema.safeParse(validAgentPlan({
      items: [validAgentItem({ id: 'search', status: 'tried' })], finalVerdict: 'complete',
    }))
    expect(missing.error?.message).toMatch(/Missing on: search\./)
    const complete = generatorAgentEmittedPlanSchema.safeParse(validAgentPlan({ items: [unseen], finalVerdict: 'complete' }))
    expect(complete.error?.message).toMatch(/\(viewer\)/)
  })

  it('reads the unseen items out of a refused call, ignoring everything else', () => {
    const refused = { plan: { summary: 's', finalVerdict: 'complete', items: [
      unseen,
      validAgentItem({ id: 'seen', status: 'tried', mcpVerifiedDuringExploration: true }),
      { id: 'junk', status: 'tried', mcpVerifiedDuringExploration: false },
      'not an item',
    ] } }
    expect(generatorAgentEmittedPlanSchema.safeParse(refused.plan).success).toBe(false)
    expect(itemsNotSeenWorkingInRawCall(refused).map(i => i.id)).toEqual(['viewer'])
    expect(itemsNotSeenWorkingInRawCall({})).toEqual([])
  })
})

describe('a step that hands a value on (ADR 0041)', () => {
  const handsOn = (key: string) => validAgentItem({
    id: 'hand-on', status: 'tried', mcpVerifiedDuringExploration: false, handsOn: key,
    outcomeNotes: 'Read the id off the page and handed it on.',
  })
  const seenItem = validAgentItem({ id: 'p1', status: 'tried', mcpVerifiedDuringExploration: true })
  const keys = new Set(['employeeId'])

  it('is exempt from "seen working" when it names one of the handOn fields of the test', () => {
    const plan = validAgentPlan({ items: [seenItem, handsOn('employeeId')], finalVerdict: 'complete' })
    expect(generatorAgentEmittedPlanSchemaFor(keys).safeParse(plan).success).toBe(true)
    expect(itemsNotSeenWorking(plan, keys)).toEqual([])
    expect(itemsNotSeenWorkingInRawCall({ plan }, keys)).toEqual([])
  })

  it('is refused when it names any other key, and is not exempt', () => {
    const plan = validAgentPlan({ items: [seenItem, handsOn('employeeName')] })
    const r = generatorAgentEmittedPlanSchemaFor(keys).safeParse(plan)
    expect(r.success).toBe(false)
    expect(r.error?.message).toContain("handsOn must name one of this test's handOn fields (employeeId). Wrong on: hand-on (employeeName).")
    expect(itemsNotSeenWorking(plan, keys).map(i => i.id)).toEqual(['hand-on'])
  })

  it('is refused on a test that hands nothing on', () => {
    const plan = validAgentPlan({ items: [seenItem, handsOn('employeeId')] })
    expect(generatorAgentEmittedPlanSchema.safeParse(plan).error?.message).toContain('and this test has none')
  })
})

describe('the step an item not seen working is for', () => {
  const seenItem = validAgentItem({ id: 'p1', status: 'tried', mcpVerifiedDuringExploration: true })
  const unseenAt = (step?: number) => validAgentItem({
    id: 'viewer', status: 'tried', mcpVerifiedDuringExploration: false,
    outcomeNotes: 'Preview only shows a thumbnail.', ...(step !== undefined ? { step } : {}),
  })
  const forThree = generatorAgentEmittedPlanSchemaFor(new Set(), 3)

  it('is required on the final report, naming the item, but not mid-loop', () => {
    const r = forThree.safeParse(validAgentPlan({ items: [seenItem, unseenAt()], finalVerdict: 'partial' }))
    expect(r.error?.message).toContain('needs step: the number of the test step it is for, from 1. Missing on: viewer.')
    expect(forThree.safeParse(validAgentPlan({ items: [seenItem, unseenAt()] })).success).toBe(true)
  })

  it("must be one of the test's steps, a whole number from 1", () => {
    expect(forThree.safeParse(validAgentPlan({ items: [seenItem, unseenAt(3)], finalVerdict: 'partial' })).success).toBe(true)
    expect(forThree.safeParse(validAgentPlan({ items: [seenItem, unseenAt(4)], finalVerdict: 'partial' })).error?.message)
      .toContain("step must be one of this test's steps, 1 to 3. Wrong on: viewer (4).")
    expect(forThree.safeParse(validAgentPlan({ items: [seenItem, unseenAt(0)], finalVerdict: 'partial' })).success).toBe(false)
    expect(forThree.safeParse(validAgentPlan({ items: [seenItem, unseenAt(1.5)], finalVerdict: 'partial' })).success).toBe(false)
  })

  it('is not required when the number of steps is not known', () => {
    expect(generatorAgentEmittedPlanSchema.safeParse(validAgentPlan({ items: [seenItem, unseenAt()], finalVerdict: 'partial' })).success).toBe(true)
  })

  it('carries the plain sentence on what the app did', () => {
    const item = { ...unseenAt(2), seenInApp: 'Preview only shows a thumbnail.' }
    const plan = forThree.parse(validAgentPlan({ items: [seenItem, item], finalVerdict: 'partial' }))
    expect(itemsNotSeenWorking(plan)[0]).toMatchObject({ step: 2, seenInApp: 'Preview only shows a thumbnail.' })
  })
})
