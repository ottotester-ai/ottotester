/**
 * Framework detection from a page the scanner already fetched: its HTML,
 * its response headers and, for a page that is only an empty shell, the
 * start of its entry script.
 *
 * **One table of our own signatures.** Each framework has the strings its
 * own output always carries: an attribute it writes into the page, a
 * global its devtools look up by name, a folder its build puts files in,
 * a cookie or form field it sets. They were written from what each
 * framework emits, not copied from another ruleset. The table covers
 * every framework the agents' prompt rules act on (`frameworkRules.ts`),
 * plus the families the telemetry summary counts (`appShape.ts`). A
 * framework that leaves no reliable trace has no entry: a guess that
 * fires on the wrong app sends the agents the wrong advice.
 *
 * **Why not a ruleset package.** This module used Wappalyzer's rules
 * until the engine had to stay free of copyleft packages, and those rules
 * are GPL. They named thousands of technologies, but the agents act on
 * fewer than twenty, and names with no prompt rule (CDNs, analytics, web
 * servers) changed nothing they did. Keeping our own table is one way to
 * do the job instead of two.
 *
 * **The public shape is `DetectedTech`.** The scanner joins display names
 * into one string (`joinedDisplayNames`), which the prompt rules and the
 * telemetry summary match by name. A display name here must keep
 * matching those, so changing one is a change to both.
 *
 * **Why infrastructure, not application:** reading which framework built
 * a page is a horizontal capability that any system would write nearly
 * verbatim. It sits beside `llm/`, `auth/` and `observability/`.
 */

export interface DetectedTechCategory {
  slug: string
  name: string
}

/** One detected technology. */
export interface DetectedTech {
  /** Kebab-case stable key, such as `'next-js'` or `'tailwind-css'`. */
  slug: string
  /** The name the scanner joins into `IScanResult.framework`, such as
   * `'Next.js'`. The prompt rules and the telemetry summary match it. */
  displayName: string
  /** Never set by our own signatures; kept so the shape doesn't change
   * for a reader that shows one. */
  version?: string
  /** 0–100. Every signature here is an exact match on something the
   * framework itself emits, so every detection is 100. */
  confidence: number
  categories: DetectedTechCategory[]
}

export interface DetectInput {
  url: string
  html: string
  /** HTTP response headers from the fetch. Matched case-insensitively. */
  headers: Record<string, string>
}

type CategoryKey = 'javascript' | 'ui' | 'css' | 'server' | 'build'

const CATEGORIES: Record<CategoryKey, DetectedTechCategory> = {
  javascript: { slug: 'javascript-frameworks', name: 'JavaScript frameworks' },
  ui: { slug: 'ui-frameworks', name: 'UI frameworks' },
  css: { slug: 'css-frameworks', name: 'CSS frameworks' },
  server: { slug: 'web-frameworks', name: 'Web frameworks' },
  build: { slug: 'build-tools', name: 'Build tools' },
}

interface Signature {
  slug: string
  displayName: string
  category: CategoryKey
  /** Matched against the page's HTML. */
  page?: RegExp
  /** Matched against `name: value` lines of the response headers, names
   * lower-cased, so a pattern can name the header it reads. */
  headers?: RegExp
  /** Matched against the start of the entry script of an empty shell. */
  bundle?: RegExp
}

/**
 * The signatures, in the order their names are reported.
 *
 * The bundle patterns are names something outside the bundle looks up,
 * so a minifier cannot rename them without breaking the thing that reads
 * them: mostly devtools globals a browser extension finds by name, plus
 * `ng-version`, an attribute Angular writes into the page, and
 * `__NEXT_DATA__`, the key Next's client reads back out of it. `useState`
 * also matched the first bundle we tested and is deliberately absent: it
 * is a local name that survives by luck, and the first build that renames
 * it would take the signature with it. The same reasoning picks the page
 * patterns: an attribute, class or path the framework's own code or CSS
 * depends on.
 */
const SIGNATURES: readonly Signature[] = [
  // JavaScript frameworks.
  {
    slug: 'next-js', displayName: 'Next.js', category: 'javascript',
    page: /\b__NEXT_DATA__\b|\/_next\/static\//,
    headers: /^x-powered-by: .*\bnext\.js\b/im,
    bundle: /__NEXT_DATA__|__next_f\b/,
  },
  {
    slug: 'nuxt-js', displayName: 'Nuxt.js', category: 'javascript',
    page: /\bid=["']__nuxt["']|\bwindow\.__NUXT__\b|\/_nuxt\//,
  },
  {
    slug: 'react', displayName: 'React', category: 'javascript',
    page: /\bdata-reactroot\b|\/react(?:-dom)?(?:\.production)?(?:\.min)?\.js\b/,
    bundle: /__REACT_DEVTOOLS_GLOBAL_HOOK__/,
  },
  {
    slug: 'vue', displayName: 'Vue.js', category: 'javascript',
    page: /\bdata-v-[0-9a-f]{8}\b|\bdata-server-rendered=["']true["']|\/vue(?:\.global|\.runtime)?(?:\.prod)?(?:\.min)?\.js\b/,
    bundle: /__VUE_DEVTOOLS_GLOBAL_HOOK__|__VUE__/,
  },
  {
    slug: 'angular', displayName: 'Angular', category: 'javascript',
    page: /\bng-version=/,
    bundle: /ng-version|__NG_DEVTOOLS_GLOBAL_HOOK__/,
  },
  {
    slug: 'sveltekit', displayName: 'SvelteKit', category: 'javascript',
    page: /\bdata-sveltekit-[a-z]+|\/_app\/immutable\/|\b__sveltekit_[a-z0-9]+/,
  },
  {
    slug: 'svelte', displayName: 'Svelte', category: 'javascript',
    page: /\bclass=["'][^"']*\bsvelte-[a-z0-9]{6,}\b/,
    bundle: /__SVELTE_DEVTOOLS_GLOBAL_HOOK__|__svelte__/,
  },
  {
    slug: 'remix', displayName: 'Remix', category: 'javascript',
    page: /\b__remixContext\b|\b__remixManifest\b|\b__remixRouteModules\b/,
    bundle: /__remixContext|__remixManifest/,
  },
  {
    slug: 'astro', displayName: 'Astro', category: 'javascript',
    page: /<meta\s+name=["']generator["']\s+content=["']Astro\b|<astro-island\b|\/_astro\//,
  },
  {
    slug: 'solid', displayName: 'Solid', category: 'javascript',
    page: /\b_\$HY\b|\bdata-hk=["']/,
    bundle: /_\$HY\b/,
  },
  {
    slug: 'qwik', displayName: 'Qwik', category: 'javascript',
    page: /\bq:container=|\bq:version=/,
  },
  {
    slug: 'jquery', displayName: 'jQuery', category: 'javascript',
    page: /\/jquery(?:-\d[\w.-]*)?(?:\.slim)?(?:\.min)?\.js\b/i,
    bundle: /\bjquery:\s*["']\d/,
  },
  // UI component libraries.
  {
    slug: 'radix-ui', displayName: 'Radix UI', category: 'ui',
    page: /\bdata-radix-[a-z-]+/,
    bundle: /data-radix-[a-z-]+/,
  },
  {
    slug: 'material-ui', displayName: 'Material UI', category: 'ui',
    page: /\bMui[A-Z][A-Za-z]+-root\b/,
    bundle: /["'`]Mui(?:Button|Box|Typography|Paper|Dialog|TextField)["'`]/,
  },
  {
    slug: 'chakra-ui', displayName: 'Chakra UI', category: 'ui',
    page: /\bchakra-(?:ui-(?:light|dark)|button|stack|text|heading|container)\b|--chakra-/,
    bundle: /--chakra-|chakra-ui-(?:light|dark)/,
  },
  {
    slug: 'mantine', displayName: 'Mantine', category: 'ui',
    page: /\bdata-mantine-color-scheme\b|--mantine-|\bmantine-[A-Z][A-Za-z]+-root\b/,
    bundle: /--mantine-|data-mantine-color-scheme/,
  },
  // CSS frameworks.
  {
    slug: 'tailwind-css', displayName: 'Tailwind CSS', category: 'css',
    page: /--tw-[a-z]/,
    bundle: /--tw-[a-z]/,
  },
  {
    slug: 'bootstrap', displayName: 'Bootstrap', category: 'css',
    page: /\/bootstrap(?:\.bundle)?(?:\.min)?\.(?:css|js)\b|\bdata-bs-(?:toggle|target|dismiss)=/,
    bundle: /data-bs-(?:toggle|target|dismiss)/,
  },
  {
    slug: 'uswds', displayName: 'USWDS', category: 'css',
    page: /\bclass=["'][^"']*\busa-(?:banner|header|footer|button|nav|card|alert|form|input|identifier)\b|\/uswds(?:\.min)?\.(?:css|js)\b/,
  },
  // Server-side web frameworks.
  {
    slug: 'ruby-on-rails', displayName: 'Ruby on Rails', category: 'server',
    page: /<meta\s+name=["']csrf-param["']\s+content=["']authenticity_token["']/,
    headers: /^set-cookie: _[a-z0-9_]+_session=/im,
  },
  {
    slug: 'django', displayName: 'Django', category: 'server',
    page: /\bname=["']csrfmiddlewaretoken["']/,
    headers: /^set-cookie: (?:csrftoken|django_language)=/im,
  },
  {
    slug: 'laravel', displayName: 'Laravel', category: 'server',
    headers: /^set-cookie: laravel_session=/im,
  },
  // Build tools.
  {
    slug: 'vite', displayName: 'Vite', category: 'build',
    page: /["']\/@vite\/client["']/,
    bundle: /__vite__mapDeps|__vitePreload/,
  },
]

function toTech(sig: Signature): DetectedTech {
  return { slug: sig.slug, displayName: sig.displayName, confidence: 100, categories: [CATEGORIES[sig.category]] }
}

/** The headers as `name: value` lines, names lower-cased. A header sent
 * several times arrives joined, so each part gets its own line. */
function headerLines(headers: Record<string, string>): string {
  const lines: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    for (const part of String(value).split(/\n|,(?=\s*[A-Za-z0-9_.-]+=)/)) {
      lines.push(`${name.toLowerCase()}: ${part.trim()}`)
    }
  }
  return lines.join('\n')
}

/**
 * Which frameworks a fetched page shows, from its HTML and headers.
 *
 * Never throws: a page that matches nothing gives `[]`, and the scan goes
 * on without a framework, the same as before.
 */
export function detectTechnologies(input: DetectInput): DetectedTech[] {
  const lines = headerLines(input.headers)
  return SIGNATURES
    .filter(sig => (sig.page?.test(input.html) ?? false) || (sig.headers?.test(lines) ?? false))
    .map(toTech)
}

/**
 * Which frameworks the start of a built bundle shows.
 *
 * A bundler emits one content-hashed chunk with everything minified
 * inside, so an empty shell page shows nothing of what it is built with.
 * Deliberately narrow: it answers "which framework is in here", not
 * "what is this app built with", since a bundle names its dependencies
 * only where they leak a name something else reads.
 */
export function detectTechnologiesInBundle(bundleText: string): DetectedTech[] {
  return SIGNATURES.filter(sig => sig.bundle?.test(bundleText) ?? false).map(toTech)
}

/** Merge two detection lists, keeping one entry per slug, the first
 * list's on a collision. */
export function mergeDetections(
  primary: readonly DetectedTech[],
  secondary: readonly DetectedTech[],
): DetectedTech[] {
  const bySlug = new Map(primary.map(t => [t.slug, t]))
  for (const t of secondary) if (!bySlug.has(t.slug)) bySlug.set(t.slug, t)
  return [...bySlug.values()]
}

/** Comma-joined display names. `IScanResult.framework` is a string, and
 * the prompt rules and the telemetry summary match names inside it. */
export function joinedDisplayNames(detections: readonly DetectedTech[]): string {
  return detections.map(t => t.displayName).join(', ')
}
