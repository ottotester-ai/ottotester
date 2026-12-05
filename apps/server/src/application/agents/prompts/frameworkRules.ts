/**
 * Framework-activated prompt rules. Maps detected frameworks to
 * concrete selector + wait + interaction guidance the LLM can act on
 * — not raw "this is Next.js" text injection.
 *
 * Inputs come from `IScanResult.framework`, which is a comma-joined
 * display-name list emitted by the framework detector in
 * `infrastructure/frameworkDetection/`. Each rule matches a
 * substring against the joined string with a case-insensitive regex;
 * multiple rules can fire for the same scan (an Angular + Tailwind +
 * Material UI app activates three rules; Next.js + Tailwind + shadcn
 * activates two, since the Next.js/React rule was removed).
 *
 * Detections without a rule block are silently ignored — the
 * `framework` string can carry display names for techs we have no
 * guidance for (CDNs, analytics, server tech), but only the rules
 * with concrete selector/wait/interaction signal get rendered.
 *
 * Each rule is one self-contained sentence (or two) about a specific
 * behavior; multiple rules across frameworks compose without
 * conflict because each names what to do and why, not what NOT to
 * do generally.
 */

// ── JavaScript frameworks (hydration / waits) ─────────────────────
//
// The prior `HYDRATION_WAIT_RULE` prescribed
// `await page.waitForTimeout(1000)` post-navigation. The auditor's
// `flakeResistance` rubric (auditor/stages/generator.prompt.ts:118)
// scores `await page.waitForTimeout(N)` as **High Risk (1)** and
// "multiple arbitrary sleeps" as **Brittle (0)** — top score (4) is
// "Playwright auto-waits exclusively. No arbitrary sleeps." The
// generator was following the framework rule, the auditor was
// downgrading the result, neither side knew about the other.
//
// Deleted. Playwright's actionability checks +
// content-asserted waits cover the hydration case as well as a
// fixed 1s sleep does, without poisoning the audit signal.
//
// The narrow class of failures the rule was probably masking —
// rate-limited / anti-bot apps where rapid-fire actions get
// rejected by the backend (USPTO TM Search, sam.gov) — is the
// right job for `Variant.browser.slowMotionMs` (per-variant, ~250-
// 500ms, applies to every action, set via the variant edit dialog).
// Operators on those variants should set `slowMotionMs`
// rather than rely on a hardcoded prompt sleep.

const ANGULAR_RULE =
  '`ng-*` and `data-ng-*` attributes are stable across Angular builds and can be used as selectors. ' +
  'Forms may use reactive validation — elements can appear enabled before validation completes; prefer ' +
  "asserting on the submit button's enabled state after filling all fields."

const VUE_RULE =
  '`data-v-*` attributes are CSS scoping hashes — they change on every build and must NOT be used as selectors. ' +
  'Use `getByRole`, `getByText`, or `getByLabel` instead.'

const SVELTE_RULE =
  'Svelte / SvelteKit apps compile classes to short hashes (`svelte-abc123`). Those hashes ' +
  'change every build and must NOT be used as selectors. Prefer `getByRole`, `getByText`, or ' +
  '`getByLabel` over class-based selectors entirely.'

const REMIX_RULE =
  'Remix apps use file-routing with server-side data loaders — navigations may not trigger ' +
  'a full page load. Use `page.waitForURL` over `page.waitForLoadState("load")` for client-side ' +
  'route changes.'

const ASTRO_RULE =
  'Astro defaults to zero-JS server-rendered pages. Selectors against initial HTML are stable; ' +
  "do NOT add hydration waits unless the page uses `client:*` directives. Interactive components " +
  'are explicit opt-ins, not the default.'

const SOLID_QWIK_RULE =
  'Solid / Qwik apps may resume execution lazily — interactive elements can be technically ' +
  'present but not yet hydrated. Trust `getByRole(...).click()` (Playwright auto-waits) over ' +
  'manual `waitForSelector` chains.'

// ── CSS frameworks / UI libraries (selector strategy) ────────────

const TAILWIND_RULE =
  'This app uses Tailwind CSS — class names are utility tokens (`flex`, `text-sm`, ' +
  '`bg-blue-500`), NOT semantic identifiers. Class-based selectors are brittle and meaningless. ' +
  'Use `getByRole`, `getByText`, `getByLabel`, or `[data-testid]` instead. ' +
  'NEVER write `.btn-primary`-style selectors against this codebase.'

const SHADCN_RULE =
  'shadcn/ui components are Radix UI primitives with Tailwind styling. They expose ' +
  '`[data-state]` attributes (`data-state="open"`, `data-state="checked"`) for state — ' +
  'prefer asserting on `data-state` over visual class changes. ' +
  '`role="dialog"`, `role="menu"`, `role="combobox"` are stable.'

const RADIX_RULE =
  'Radix UI primitives expose `[data-state]` and `[data-orientation]` attributes for runtime ' +
  'state. Prefer these over class names (Radix has no opinions on styling — classes vary across ' +
  'apps). Modals/popovers use `role="dialog"`; portals render outside the DOM tree — ' +
  '`page.getByRole("dialog")` finds them regardless of parent.'

const MATERIAL_UI_RULE =
  'Material UI components have stable `role`s and `aria-label`s but volatile class names ' +
  '(`MuiButton-root-xxxx`). Use `getByRole` / `getByLabel`; never selector-by-class. Form ' +
  '`TextField` wraps an `<input>` in a `<div>` — the role is `textbox`, name comes from `<label>`.'

const CHAKRA_RULE =
  'Chakra UI uses emotion-generated class names (`css-abc123`) which are build-volatile. ' +
  'Selectors must use `getByRole` / `getByLabel` / `getByText`. Modal/Drawer/Popover ' +
  'components render via portals; `getByRole("dialog")` finds them.'

const MANTINE_RULE =
  'Mantine components expose `data-*` props for state (`data-active`, `data-checked`) and ' +
  'stable `role`s. Class names are emotion-generated and volatile. Prefer role + name selectors.'

const BOOTSTRAP_RULE =
  'Bootstrap class names (`.btn`, `.btn-primary`, `.modal`) are stable across upgrades within ' +
  'a major version, but `getByRole` is still safer (e.g. `getByRole("button", { name: ... })` ' +
  'over `.btn-primary`). Modals use `.modal` + `.show` for visible state; prefer ' +
  '`page.locator(".modal.show")` over polling animation classes.'

const USWDS_DIALOG_RULE =
  'This app uses USWDS (U.S. Web Design System). Modal/dialog/drawer wrappers (`role="dialog"`) are ' +
  'zero-size layout anchors (offsetWidth=0, offsetHeight=0). Never `toBeVisible()` on the container — ' +
  'assert on a child element with real content inside the dialog. USWDS class prefixes (`usa-*`) ' +
  'ARE stable and safe to use as fallback selectors when role/name lookup fails.'

// ── Server-side frameworks (form / CSRF behavior) ────────────────

const RAILS_RULE =
  'Rails forms include a hidden `authenticity_token` input + a `<meta name="csrf-token">` tag. ' +
  'Playwright `page.locator("form").fill(...)` handles these transparently; do NOT submit ' +
  "forms via `fetch` from the test — the token rotates per-request and you'll get 422. " +
  'Use `page.click` on the submit button.'

const DJANGO_RULE =
  'Django forms include a `csrfmiddlewaretoken` hidden input. Same submit-via-button rule as Rails. ' +
  'Admin URLs are typically under `/admin/` with a specific login form; `id_username` and ' +
  "`id_password` are stable field IDs. Server-rendered pages don't need hydration waits."

const LARAVEL_RULE =
  'Laravel forms include a `_token` hidden field. Submit via button click, never via fetch. ' +
  'Default routes use the `web` middleware which enforces CSRF; the test must let Laravel ' +
  'set its session cookie first (any navigation does).'

// ── Build-tool signals (rare; here for completeness) ─────────────

const VITE_RULE =
  'Vite dev server has hot module replacement — a slow page may have HMR in flight. If a ' +
  'selector fails intermittently in dev mode only, add `await page.waitForLoadState("domcontentloaded")` ' +
  'before the interaction. Production builds do not have this concern.'

// ── Rule catalog ──────────────────────────────────────────────────
//
// Each entry: regex tested against the comma-joined display-name
// string from `IScanResult.framework`, paired with the rule it
// activates. Order matters only for the visual order in the emitted
// section; the rules don't conflict.

interface RuleEntry {
  /** Case-insensitive regex tested against the joined framework
   * display-name list. Match the detector's display name (e.g.
   * `Tailwind CSS`, `Material UI`, `Next.js`), allowing for
   * variations the detector might emit. */
  match: RegExp
  rule: string
}

// Exported for tests so guards can iterate the catalog directly
// (e.g. the `waitForTimeout`-regression guard) instead
// of maintaining a parallel enumeration of every rule. Not meant for
// production consumption — go through `getFrameworkRules` instead.
export const _RULES_FOR_TESTING: readonly RuleEntry[] = [
  // JS frameworks
  // (no Next.js / React rule today — the prior
  // hydration-wait rule fought the auditor's flakeResistance
  // rubric. See the comment block above the RULES table.)
  { match: /\bangular\b/i,                  rule: ANGULAR_RULE },
  { match: /\bvue(?:\.js)?\b|\bnuxt\b/i,    rule: VUE_RULE },
  { match: /\bsvelte(?:kit)?\b/i,           rule: SVELTE_RULE },
  { match: /\bremix\b/i,                    rule: REMIX_RULE },
  { match: /\bastro\b/i,                    rule: ASTRO_RULE },
  { match: /\bsolid(?:\.js)?\b|\bqwik\b/i,  rule: SOLID_QWIK_RULE },
  // CSS / UI libraries
  { match: /\btailwind(?:\s+css)?\b/i,      rule: TAILWIND_RULE },
  { match: /\bshadcn(?:[\/-]ui)?\b/i,       rule: SHADCN_RULE },
  { match: /\bradix(?:\s+ui)?\b/i,          rule: RADIX_RULE },
  { match: /\bmaterial(?:-|\s+)ui\b|\bmui\b/i, rule: MATERIAL_UI_RULE },
  { match: /\bchakra(?:\s+ui)?\b/i,         rule: CHAKRA_RULE },
  { match: /\bmantine\b/i,                  rule: MANTINE_RULE },
  { match: /\bbootstrap\b/i,                rule: BOOTSTRAP_RULE },
  { match: /\buswds\b|usa-/i,               rule: USWDS_DIALOG_RULE },
  // Server-side
  { match: /\bruby\s+on\s+rails\b|\brails\b/i, rule: RAILS_RULE },
  { match: /\bdjango\b/i,                   rule: DJANGO_RULE },
  { match: /\blaravel\b/i,                  rule: LARAVEL_RULE },
  // Build tools
  { match: /\bvite\b/i,                     rule: VITE_RULE },
]

/**
 * Returns a prompt section with framework-specific rules, or empty
 * string when the framework string is undefined / matches no rules.
 * Multiple frameworks can match (e.g. `"Angular, Tailwind CSS,
 * Material UI"` activates three rules; `"Next.js, Tailwind CSS,
 * shadcn/ui"` activates two — Next.js / React has no rule).
 */
export function getFrameworkRules(framework?: string): string {
  if (!framework) return ''
  const seen = new Set<string>()
  const matched: string[] = []
  for (const { match, rule } of _RULES_FOR_TESTING) {
    if (match.test(framework) && !seen.has(rule)) {
      matched.push(rule)
      seen.add(rule)
    }
  }
  return matched.length > 0
    ? `\n## Framework-Specific Guidance\n\n${matched.map(r => `- ${r}`).join('\n')}`
    : ''
}
