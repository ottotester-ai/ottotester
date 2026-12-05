/**
 * The app's shape, as the pool describes it.
 *
 * Four coarse facts: which framework families the app is built on,
 * whether it renders in the browser, how people sign in, and roughly how
 * many tests exist. One rule covers this one field, which is
 * why it has its own file: every value comes from a closed set, and no
 * free text can reach the record.
 *
 * **Coarse is the point, not a compromise.** The pool answers "which
 * model heals well on an app like mine". A band and a family answer that.
 * A version number, an exact test count or a framework nobody else runs
 * would start to name one customer, which ADR 0031 forbids, and would
 * split the pool into segments too thin to rank.
 *
 * **The engine stores display names, not slugs.** `detectTechnologies`
 * produces both, and the scanner keeps only the comma-joined display
 * names on `IScanResult.framework` (`scanner.ts:425`), because the prompt
 * rules match against that string. So the mapping here reads display
 * names. It matches the way `frameworkRules.ts` does, with a
 * case-insensitive regex against the joined string, and deliberately does
 * not reuse that table: it maps to prompt guidance rather than to
 * families, it has no React or jQuery entry at all, and it carries a
 * dozen entries this closed set has no room for.
 *
 * **Nothing here reads the database.** The caller passes what it read, in
 * the same shape `modelName.ts` takes `supplierResells`, so the closed-set
 * test can state a whole app in one literal.
 *
 * Layer: `domain/`. It is a description of the install's own application
 * and holds no I/O.
 */

/** The framework families the pool ranks by. A closed set: the receiver
 * refuses anything else, and a value outside it could name one customer. */
export const APP_FRAMEWORKS = [
  'react',
  'angular',
  'vue',
  'svelte',
  'next-js',
  'jquery',
  'other',
] as const
export type AppFramework = (typeof APP_FRAMEWORKS)[number]

/** How people get in. */
export const AUTH_TYPES = ['none', 'form', 'sso', 'other'] as const
export type AuthType = (typeof AUTH_TYPES)[number]

/** Roughly how many tests the variant has. Bands, never a count. */
export const TEST_COUNT_BANDS = ['0', '1-10', '10-50', '50-100', '100-500', '500+'] as const
export type TestCountBand = (typeof TEST_COUNT_BANDS)[number]

/** The whole field, exactly as the receiver's `AppShape` defines it. */
export interface AppShape {
  frameworks: AppFramework[]
  spa: boolean
  authType: AuthType
  testCountBand: TestCountBand
}

/**
 * What the caller read off the variant's scan.
 *
 * **The field is `variant.scan`, not `variant.scanResult`.** The type is
 * `IScanResult` and the field it is stored under is `scan`
 * (`Variant.ts:139`). Named here because reading the type's name instead
 * of the field's returns undefined for every variant and produces a
 * plausible record saying nothing was detected. That is what happened
 * when this mapping was first checked against live rows.
 *
 * Every field optional, because a variant that has never been scanned has
 * no scan at all and that is the ordinary state rather than an error: of
 * 69 variants in this install, 53 have never been scanned. Deliberately
 * narrower than `IScanResult`: this file cannot see
 * `applicationSummary`, `authCandidates[].url` or anything else on that
 * row, so no future edit here can reach content the record must never
 * carry.
 */
export interface ScanFacts {
  /** The comma-joined display names, e.g. `'Next.js, USWDS'`. */
  framework?: string
  /** `'spa'` or `'server-rendered'`, empty when never scanned. */
  renderingType?: string
  /** Field names seen on a sign-in form, e.g. `['username', 'password']`. */
  authFields?: string[]
  /** Only the source of each off-origin sign-in entry point. The URL is
   * never passed in: it carries an identity provider's tenant, which
   * must not leave an install. */
  authCandidates?: { source: 'redirect' | 'href' | 'planner' }[]
  /** Whether the scanner concluded a sign-in gates the page. `null`
   * means it couldn't tell. Kept apart from a missing value: the scan
   * ran, but its answer is unknown. */
  authRequired?: boolean | null
}

/** The maximum the receiver accepts. Six families can in principle all
 * fire on one micro-frontend, so the list is cut rather than risking a
 * 400 on a record that cannot be resent. */
const MAX_FRAMEWORKS = 5

/**
 * A family, and the display names that mean it.
 *
 * Tested in the fixed order below, so the same scan always produces the
 * same list. Two groupings are inherited from `frameworkRules.ts` rather
 * than invented here: Nuxt counts as Vue and SvelteKit counts as Svelte,
 * because a meta-framework's testing behavior is its base framework's.
 * Next.js is the exception the receiver's own enum makes: it is React
 * underneath, and the detector may see both, so an app on it can
 * arrive carrying `react` and `next-js` together. That is honest and the
 * contract allows it.
 */
const FAMILIES: readonly { family: Exclude<AppFramework, 'other'>; match: RegExp }[] = [
  // `\breact\b` does not match inside "Preact", because there is no word
  // boundary between the P and the r. "React Router" does match, and is
  // React.
  { family: 'react', match: /\breact\b/i },
  { family: 'angular', match: /\bangular(?:js)?\b/i },
  { family: 'vue', match: /\bvue(?:\.js)?\b|\bnuxt(?:\.js)?\b/i },
  { family: 'svelte', match: /\bsvelte(?:kit)?\b/i },
  { family: 'next-js', match: /\bnext\.?js\b/i },
  { family: 'jquery', match: /\bjquery\b/i },
]

/**
 * Technologies that are real detections but say nothing about how an app
 * is built: web servers, content delivery networks, operating systems,
 * transport and security facts, and build tools.
 *
 * Needed because `other` has to mean "built on a framework we have no
 * name for". Checked against this install's own rows: of sixteen scanned
 * variants, three report `'Apache HTTP Server, HSTS, UNIX'` and two more
 * report only a web server and an operating system. Without this list all
 * five would say `other`, and the bucket meant to hold Ember and Rails
 * apps would mostly hold Nginx.
 *
 * A build tool belongs here for a different reason: Vite and Webpack are
 * genuinely about the app, and they still do not tell you whether it is
 * React or Vue, which is the only thing this field is asked.
 *
 * The list will always be incomplete, and being wrong costs a slightly
 * noisy bucket rather than anything leaving the install.
 */
const NOT_A_FRAMEWORK: readonly RegExp[] = [
  // Web servers
  /^apache(?:\s+http\s+server)?$/i,
  /^nginx$/i,
  /^(?:microsoft-)?iis$/i,
  /^litespeed$/i,
  /^caddy$/i,
  // Delivery networks and firewalls
  /^cloudflare$/i,
  /^sucuri$/i,
  /^akamai$/i,
  /^fastly$/i,
  // Operating systems
  /^unix$/i,
  /^ubuntu$/i,
  /^debian$/i,
  /^cent\s?os$/i,
  /^red\s?hat$/i,
  /^windows\s+server$/i,
  // Transport and security facts
  /^hsts$/i,
  /^http\/[23]$/i,
  /^openssl$/i,
  // Build tools: about the app, and silent on which framework it is
  /^webpack$/i,
  /^vite$/i,
  /^rollup(?:\.js)?$/i,
  /^parcel$/i,
  /^esbuild$/i,
]

/**
 * Which families the scan found.
 *
 * Three outcomes, and the difference between them is the point.
 *
 * Empty says the scan saw nothing that describes the app: it never ran,
 * it found nothing, or everything it found was a web server and an
 * operating system.
 *
 * A list of families is the ordinary answer.
 *
 * `other` says it found something that does describe the app and none of
 * the six families explain it. That is the segment worth being able to
 * look at, and it only stays worth looking at if infrastructure stays out
 * of it.
 *
 * A technology outside the six does NOT add `other` to a list that
 * already names a family. Real scans list a CSS library, an analytics
 * script and a web server alongside the framework, so the other rule
 * would fire on nearly every record and the bucket would mean nothing.
 */
export function toFrameworks(framework?: string): AppFramework[] {
  const joined = typeof framework === 'string' ? framework.trim() : ''
  if (joined === '') return []

  const found = FAMILIES.filter(({ match }) => match.test(joined)).map(({ family }) => family)
  if (found.length > 0) return found.slice(0, MAX_FRAMEWORKS)

  // The scanner joins display names with a comma and a space
  // (`joinedDisplayNames`), so this splits them back apart. A display
  // name carrying its own comma would split wrongly, which costs a
  // bucket rather than anything more.
  const named = joined
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  const describesTheApp = named.some((part) => !NOT_A_FRAMEWORK.some((re) => re.test(part)))

  return describesTheApp ? ['other'] : []
}

/**
 * How people sign in.
 *
 * Read in precedence order, because more than one signal can be true at
 * once and the set has four values to say it with:
 *
 * 1. A redirect off-origin, or a helper a run confirmed, means signing in
 *    demonstrably happens somewhere else. That is single sign-on however
 *    the app's own page looks.
 * 2. A password field on the app's own page is an ordinary form.
 * 3. An off-origin link and no local form is still single sign-on: the
 *    only way in that anybody saw leads elsewhere. A link ranks below a
 *    local form on purpose, because "sign in with a social account"
 *    sitting next to a username and password is a form app offering an
 *    extra door.
 * 4. Something gates the page and none of the above explains it. Two
 *    email fields and no password land here.
 * 5. Nothing suggests signing in at all.
 *
 * **A variant that was never scanned is `other`, not `none`.** `none` is
 * a claim that an app has no sign-in, and it cannot be made about an app
 * nobody looked at. Putting the unknowns in the bucket that already means
 * "we cannot name this" spoils less than putting them in a positive
 * answer would.
 *
 * **A scan that couldn't tell (`authRequired: null`) is `other` too, but
 * only at step 5.** Whatever the scan did see still decides first: a
 * redirect is `sso` and a password field is `form`, unknown or not.
 * `null` only stops "nothing was seen" from being read as `none`.
 */
export function toAuthType(scan?: ScanFacts | null): AuthType {
  if (!scan) return 'other'

  const candidates = scan.authCandidates ?? []
  const fields = scan.authFields ?? []

  const signsInElsewhere = candidates.some(
    (c) => c.source === 'redirect' || c.source === 'planner',
  )
  if (signsInElsewhere) return 'sso'

  if (fields.some((f) => f.toLowerCase() === 'password')) return 'form'

  if (candidates.length > 0) return 'sso'

  if (scan.authRequired) return 'other'

  // Nothing was seen, and the scan couldn't tell whether that is because
  // there is nothing to see.
  if (scan.authRequired === null) return 'other'

  // Nothing was seen. This is only `none` when a scan actually ran, which
  // `renderingType` records: the scanner always writes one, and a variant
  // with no scan has no `scanResult` to reach this line with.
  return typeof scan.renderingType === 'string' && scan.renderingType !== '' ? 'none' : 'other'
}

/**
 * Which band a test count falls in.
 *
 * The labels share their edges, so a rule is needed: each band's upper
 * number belongs to that band. Ten tests are `1-10`, eleven are `10-50`.
 *
 * A count that is not a whole number at or above zero is a bug upstream
 * rather than a real app, and reads as `0` rather than throwing partway
 * through building a record.
 */
export function toTestCountBand(testCount: number): TestCountBand {
  if (!Number.isFinite(testCount) || testCount <= 0) return '0'
  if (testCount <= 10) return '1-10'
  if (testCount <= 50) return '10-50'
  if (testCount <= 100) return '50-100'
  if (testCount <= 500) return '100-500'
  return '500+'
}

/**
 * The whole field.
 *
 * `spa` has no third state in the contract, so an app nobody scanned
 * arrives as `false`. That is the one place this file has to assert
 * something it does not know, and it is recorded here rather than left
 * for a reader to discover: the `spa` split is only meaningful across
 * scanned installs.
 */
export function toAppShape(scan: ScanFacts | null | undefined, testCount: number): AppShape {
  return {
    frameworks: toFrameworks(scan?.framework),
    spa: scan?.renderingType === 'spa',
    authType: toAuthType(scan),
    testCountBand: toTestCountBand(testCount),
  }
}
