import { defineConfig, passthroughImageService } from 'astro/config';
import starlight from '@astrojs/starlight';
import { CONSENT_KEY, CONSENT_VERSION } from './src/lib/consent.ts';
import { basePrefix, withBase } from './src/lib/baseLinks.mjs';

// Where the site is served from. The public site (Cloudflare) is at the
// root and leaves this unset. The self-hosted app image builds its own copy
// with `/docs/` and serves it from the install's own address, so the help
// there matches the release and works with no internet. Astro puts every
// link it makes under this path; the links authors wrote in pages get it
// after the build (scripts/serve-under-base.mjs).
const basePath = process.env.DOCS_BASE_PATH || '/';
const prefix = basePrefix(basePath);

// Google Analytics 4 — anonymous pageview tracking for the docs site, wired
// through Google Consent Mode v2. The GA vendor is caged in this head-tag
// block; a near-identical mirror lives in the company website's analytics
// component (Starlight has no per-app head component, so it injects via this
// config `head` array instead) — keep the consent + `gtag('config', …)`
// options in sync across both.
//
// Kill switch: emits nothing unless BOTH `WEB_ANALYTICS_ENABLED === 'true'`
// AND `GA_MEASUREMENT_ID` are set in the build environment. Leave either
// unset/false to disable analytics entirely — no script, no cookies, and (via
// the DocsFooter override) no consent bar. Anonymous: GA4 does not log/store
// IPs (coarse geo only), Google ad signals + ad personalization off, no user
// identity. Pageviews only.
//
// Consent Mode ordering (the invariant): the default-denied script + any saved
// choice MUST run before gtag.js so nothing is stored before the visitor
// decides, and the saved-choice update MUST precede `config` so a returning
// visitor who accepted isn't sent a denied-then-corrected first pageview. Hence
// three ordered entries: default → loader → config. The banner that collects
// the choice lives in the DocsFooter override; CONSENT_KEY / CONSENT_VERSION are
// imported from the same lib/consent.ts the banner uses, so the head read and
// the banner write can't drift.
const gaId =
  process.env.WEB_ANALYTICS_ENABLED === 'true' ? process.env.GA_MEASUREMENT_ID : undefined;
const analyticsHead = gaId
  ? [
      {
        // 1. Consent Mode default (analytics denied) + apply any saved choice —
        //    before gtag.js and before config.
        tag: 'script',
        content:
          `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}` +
          `gtag('consent','default',{ad_storage:'denied',ad_user_data:'denied',` +
          `ad_personalization:'denied',analytics_storage:'denied'});` +
          `try{var raw=localStorage.getItem('${CONSENT_KEY}');if(raw){var rec=JSON.parse(raw);` +
          `if(rec&&rec.version===${CONSENT_VERSION}&&(rec.analytics==='granted'||rec.analytics==='denied'))` +
          `gtag('consent','update',{analytics_storage:rec.analytics});}}catch(e){}`,
      },
      {
        // 2. Load gtag.js
        tag: 'script',
        attrs: { async: true, src: `https://www.googletagmanager.com/gtag/js?id=${gaId}` },
      },
      {
        // 3. Init + config. No anonymize_ip: it's a Universal Analytics flag GA4
        //    ignores (GA4 doesn't log/store IPs by design) — don't re-add it.
        tag: 'script',
        content:
          `gtag('js',new Date());gtag('config','${gaId}',` +
          `{allow_google_signals:false,allow_ad_personalization_signals:false});`,
      },
    ]
  : [];

export default defineConfig({
  // Images are served as they are, with no resizing. The default image
  // service needs `sharp`, whose image library is under the LGPL, and no
  // copyleft package may be in the workspace (see AGENTS.md).
  image: { service: passthroughImageService() },
  // A copy served under a path lives at whatever address its install has,
  // so it has no fixed site address: no canonical links or sitemap that
  // would point at the public site, at a path the public site doesn't have.
  site: prefix ? undefined : 'https://docs.ottotester.ai',
  base: basePath,
  // Redirects preserve external bookmarks and in-product links to the
  // pre-restructure slugs. Keep entries here whenever
  // a public help page slug changes.
  redirects: Object.fromEntries(
    Object.entries({
      '/first-test/': '/quickstart/',
      '/workspace-setup/': '/set-up-a-workspace/',
      '/fixing-failing-script/': '/fix-failing-test/',
      '/reading-reports/': '/read-run-report/',
      '/test-plans/': '/test-authoring-templates/',
      '/test-cases/': '/tests/',
    }).map(([from, to]) => [from, withBase(to, basePath)]),
  ),
  integrations: [
    starlight({
      title: 'OttoTester docs',
      description: 'Help and reference documentation for OttoTester.',
      logo: {
        light: './src/assets/brand/wordmark-light.png',
        dark: './src/assets/brand/wordmark-dark.png',
        replacesTitle: true,
      },
      favicon: '/favicon.ico',
      // Override the footer to add the cookie-consent bar + "Cookie settings"
      // reopen link. Renders Starlight's default footer unchanged.
      components: {
        Footer: './src/components/DocsFooter.astro',
      },
      head: [
        // A small hand-drawn SVG of the tab icon (under 1 KB). The old one was a
        // 1.77 MB picture in an SVG wrapper, which is why this link was once left out.
        { tag: 'link', attrs: { rel: 'icon', type: 'image/svg+xml', href: withBase('/favicon.svg', basePath) } },
        { tag: 'link', attrs: { rel: 'apple-touch-icon', href: withBase('/apple-touch-icon.png', basePath) } },
        ...analyticsHead,
      ],
      customCss: ['./src/styles/custom.css'],
      sidebar: [
        {
          label: 'Get started',
          items: [
            { slug: 'what-is-ottotester' },
            { slug: 'quickstart' },
            { slug: 'your-own-copy' },
            { slug: 'faq' },
            { slug: 'glossary' },
          ],
        },
        {
          label: 'How do I…',
          items: [
            { slug: 'how-to' },
            { slug: 'set-up-a-workspace' },
            { slug: 'set-up-authentication' },
            { slug: 'schedule-recurring-runs' },
            { slug: 'connect-ci-cd' },
            { slug: 'run-from-ci' },
            { slug: 'coding-agents' },
            { slug: 'fix-failing-test' },
            { slug: 'read-run-report' },
            { slug: 'back-up-and-restore' },
          ],
        },
        {
          label: 'Concepts',
          items: [
            { slug: 'organizations' },
            { slug: 'applications' },
            { slug: 'reference-docs' },
            { slug: 'candidate-tests' },
            { slug: 'issue-tracking' },
            { slug: 'variants' },
            { slug: 'test-authoring-templates' },
            { slug: 'tests' },
            { slug: 'test-suites' },
            { slug: 'fixtures-and-test-data' },
            { slug: 'test-runs-and-reports' },
            { slug: 'healing-and-hints' },
            { slug: 'replay-templates' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { slug: 'roles-and-permissions' },
            { slug: 'api-tokens' },
            { slug: 'environment-variables' },
            { slug: 'settings' },
            { slug: 'agent-prompts' },
            { slug: 'traces' },
            { slug: 'telemetry' },
            { slug: 'license' },
            { slug: 'release-notes' },
          ],
        },
      ],
      pagefind: true,
    }),
  ],
});
