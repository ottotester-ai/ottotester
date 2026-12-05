# Context: ottotester domain language

Domain vocabulary for code, comments, and issue discussion. Update lazily as new architecturally-load-bearing terms emerge during design or refactor work.

## Hint extraction

**HintExtractor** — stateless module that generalizes terminal test-script artifacts into durable rules for future test-script production. Two public methods, `extractFromFailures` (test scripts that ran and failed) and `extractFromHeals` (test scripts before/after healer modification), with a private generic core that admits future methods (e.g., `extractFromCriticRejections`) without restructuring. Lives at `apps/server/src/domain/hints/extractor.ts`. See ADR-0007 for the scope boundary.

**HintRuntimeTracker** — small per-run stateful module attached to `AgentContext`. Owns the deduplication set and the pending-failures queue used during a single run. Pipeline phases call `recordFailure(item)`; the orchestrator calls `drainPending()` at end of pipeline to feed `HintExtractor.extractFromFailures`. Lives at `apps/server/src/domain/hints/runtimeTracker.ts`.

**HintCandidate** — canonical output type of `HintExtractor`. Shape consumed by `upsertHints` for persistence to the hint corpus.

## Quality measurement

**Critic** — evaluates the quality of a single artifact and gates or flags. Output: verdict + failure categories. Examples: plan critic, generator critic, heal regression critic, hint critic. Critics consume one artifact at a time and produce a structured rejection / acceptance.

**Auditor** — measures dimensions across pipeline runs and posts numeric scores. Output: scores saved in the analytics database, which the dashboards read, with Phoenix annotations alongside for trace context. Tier 1 (deterministic) is always-on; Tier 2 (LLM-judged) is opt-in. Auditor data drives comparison dashboards and PR-level diff reporting.

## The three-concept boundary (ADR-0007)

`Critic`, `Auditor`, and `HintExtractor` are three distinct concepts that all touch generated test scripts but have categorically different jobs:

- **Critic** — "is this artifact good enough?" → verdict
- **Auditor** — "across runs, are we improving?" → numeric scores
- **HintExtractor** — "what general rule does this terminal artifact teach us?" → `HintCandidate[]`

Different outputs, different consumers. Do not collapse them. See ADR-0007.
