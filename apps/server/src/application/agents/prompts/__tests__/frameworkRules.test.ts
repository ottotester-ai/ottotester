/**
 * frameworkRules — input is the comma-joined display-name list
 * emitted by `infrastructure/frameworkDetection/`. The catalog covers
 * about 18 frameworks: CSS and UI libraries (Tailwind, shadcn, Material
 * UI and others), JavaScript frameworks (Svelte, Remix, Astro and
 * others), and server-side stacks (Rails, Django, Laravel).
 *
 * Pin the load-bearing matchers so a regex tweak to one rule
 * doesn't silently break detection for the others, and check that the
 * real detector's names turn the rules on.
 */
import { describe, it, expect } from 'vitest'
import { getFrameworkRules, _RULES_FOR_TESTING } from '../frameworkRules.js'
import { detectTechnologies, joinedDisplayNames } from '@server/infrastructure/frameworkDetection/index.js'
import { SAMPLE_PAGES } from '@server/infrastructure/frameworkDetection/__tests__/pages.js'

describe('getFrameworkRules — empty + no-match cases', () => {
  it('returns empty string when framework is undefined', () => {
    expect(getFrameworkRules(undefined)).toBe('')
  })

  it('returns empty string when framework matches nothing in the catalog', () => {
    expect(getFrameworkRules('Drupal, Joomla, FrontPage')).toBe('')
  })

  it('emits the section heading exactly once even with multiple matches', () => {
    const out = getFrameworkRules('Next.js, Tailwind CSS, shadcn/ui')
    expect(out).toMatch(/## Framework-Specific Guidance/)
    expect(out.match(/## Framework-Specific Guidance/g)).toHaveLength(1)
  })
})

describe('getFrameworkRules — JS framework matches', () => {
  it('Next.js + React emits NO framework section (the hydration-wait rule was deleted)', () => {
    // The prior `HYDRATION_WAIT_RULE` fought the auditor's
    // flakeResistance rubric — generator was prescribed
    // `await page.waitForTimeout(1000)`, auditor scored that
    // pattern as Brittle/HighRisk. Rule deleted.
    // Operators of rate-limited / anti-bot apps should configure
    // `Variant.browser.slowMotionMs` instead — that's the proper
    // executor-level pacing knob.
    const out = getFrameworkRules('Next.js, React')
    expect(out).toBe('')
  })

  it('no catalog rule prescribes `waitForTimeout` (auditor-contradiction guard, exhaustive)', () => {
    // Regression guard for the deleted hydration-wait rule: any
    // rule that prescribes a fixed `waitForTimeout` will be flagged
    // as Brittle (0) or High Risk (1) by the auditor's
    // flakeResistance rubric.
    // Iterates the catalog directly so a future rule addition is
    // covered automatically — no parallel enum to keep in sync.
    expect(_RULES_FOR_TESTING.length).toBeGreaterThan(0)
    for (const { rule, match } of _RULES_FOR_TESTING) {
      expect(rule, `rule matched by ${match} must not prescribe waitForTimeout`).not.toMatch(/waitForTimeout/)
    }
  })

  it('Svelte and SvelteKit both fire the Svelte rule', () => {
    expect(getFrameworkRules('SvelteKit')).toMatch(/svelte-abc123/)
    expect(getFrameworkRules('Svelte')).toMatch(/svelte-abc123/)
  })

  it('Remix activates the Remix-specific waitForURL rule', () => {
    expect(getFrameworkRules('Remix')).toMatch(/waitForURL/)
  })

  it('Astro emits the no-hydration-by-default rule', () => {
    expect(getFrameworkRules('Astro')).toMatch(/zero-JS server-rendered/)
  })
})

describe('getFrameworkRules — CSS / UI library matches', () => {
  it('Tailwind CSS triggers the utility-class warning', () => {
    const out = getFrameworkRules('Tailwind CSS')
    expect(out).toMatch(/Tailwind/)
    expect(out).toMatch(/utility tokens/)
    expect(out).toMatch(/NEVER write `\.btn-primary`/)
  })

  it('shadcn/ui triggers the data-state preference rule', () => {
    const out = getFrameworkRules('shadcn/ui')
    expect(out).toMatch(/shadcn\/ui/)
    expect(out).toMatch(/data-state/)
  })

  it('Material UI triggers the role+label rule', () => {
    const out = getFrameworkRules('Material UI')
    expect(out).toMatch(/MuiButton-root/)
  })

  it('Bootstrap triggers its rule (stable classes within major version)', () => {
    const out = getFrameworkRules('Bootstrap')
    expect(out).toMatch(/Bootstrap class names/)
  })

  it('USWDS keeps the dialog wrapper rule', () => {
    const out = getFrameworkRules('USWDS')
    expect(out).toMatch(/zero-size layout anchors/)
  })
})

describe('getFrameworkRules — server-side stacks', () => {
  it('Ruby on Rails activates the CSRF rule', () => {
    const out = getFrameworkRules('Ruby on Rails')
    expect(out).toMatch(/authenticity_token/)
  })

  it('Django activates its CSRF rule', () => {
    const out = getFrameworkRules('Django')
    expect(out).toMatch(/csrfmiddlewaretoken/)
  })

  it('Laravel activates its `_token` rule', () => {
    const out = getFrameworkRules('Laravel')
    expect(out).toMatch(/`_token` hidden field/)
  })
})

describe('getFrameworkRules — multi-detection composition', () => {
  it('a realistic Next.js + Tailwind + shadcn app emits two rules in one section (no hydration rule)', () => {
    const out = getFrameworkRules('Next.js, React, Tailwind CSS, shadcn/ui')
    // Section header
    expect(out).toMatch(/## Framework-Specific Guidance/)
    // Tailwind + shadcn rules present
    expect(out).toMatch(/utility tokens/)
    expect(out).toMatch(/data-state/)
    // Next.js + React no longer contribute a rule (Track A deletion).
    expect(out).not.toMatch(/client-side hydration/)
  })

  it('silently ignores display names with no matching rule', () => {
    // Names we have no guidance for, such as a CDN or analytics, must
    // not stop matching rules from firing.
    const out = getFrameworkRules('Cloudflare, Google Analytics, Tailwind CSS')
    expect(out).toMatch(/utility tokens/)
    // No "Cloudflare-Specific" stray header.
    expect(out).not.toMatch(/Cloudflare-/)
  })
})

describe('getFrameworkRules — with the real detector', () => {
  const rulesFor = (framework: string) =>
    _RULES_FOR_TESTING.filter(({ match }) => match.test(framework)).map(({ rule }) => rule)

  it.each(SAMPLE_PAGES.map(p => [p.name, p] as const))('%s turns on the rule for each name the detector reports', (_name, page) => {
    const framework = joinedDisplayNames(detectTechnologies({ url: 'https://example.test/', html: page.html, headers: page.headers ?? {} }))
    const out = getFrameworkRules(framework)
    for (const rule of rulesFor(framework)) expect(out).toContain(rule)
    if (page.expected.length === 0) expect(out).toBe('')
  })

  it('every rule but shadcn is turned on by some sample page', () => {
    // shadcn/ui leaves no mark of its own; its pages show Radix, which
    // has a rule of its own.
    const reached = new Set<string>()
    for (const page of SAMPLE_PAGES) {
      const framework = joinedDisplayNames(detectTechnologies({ url: 'https://example.test/', html: page.html, headers: page.headers ?? {} }))
      for (const rule of rulesFor(framework)) reached.add(rule)
    }
    const missed = _RULES_FOR_TESTING.filter(({ rule }) => !reached.has(rule)).map(({ match }) => String(match))
    expect(missed).toEqual([String(/\bshadcn(?:[\/-]ui)?\b/i)])
  })
})
