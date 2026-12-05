/**
 * Pages shaped like each framework's real output, for the detector's
 * tests. Each is cut down from what that framework's own starter project
 * serves: the same attributes, paths, cookies and script names, with the
 * content removed. `expected` is the display name the detector must
 * report; `headers` are the response headers it came with.
 */

export interface SamplePage {
  name: string
  html: string
  headers?: Record<string, string>
  expected: string[]
}

export const SAMPLE_PAGES: readonly SamplePage[] = [
  {
    name: 'Next.js, server-rendered',
    html: `<!DOCTYPE html><html><head><link rel="preload" href="/_next/static/media/font.woff2" as="font"/>
<script src="/_next/static/chunks/webpack-4e3a.js" defer=""></script></head>
<body><div id="__next"><main><h1>Welcome</h1></main></div>
<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}},"page":"/"}</script></body></html>`,
    headers: { 'x-powered-by': 'Next.js' },
    expected: ['Next.js'],
  },
  {
    name: 'Nuxt',
    html: `<!DOCTYPE html><html><head><link rel="modulepreload" href="/_nuxt/entry.8a1b.js"></head>
<body><div id="__nuxt"><div data-v-3f1e2a7b class="page">Hello</div></div>
<script>window.__NUXT__={serverRendered:true}</script></body></html>`,
    expected: ['Nuxt.js', 'Vue.js'],
  },
  {
    name: 'Vue, server-rendered',
    html: `<!DOCTYPE html><html><body><div id="app" data-server-rendered="true"><p data-v-7ba5bd90>Hi</p></div></body></html>`,
    expected: ['Vue.js'],
  },
  {
    name: 'Angular',
    html: `<!DOCTYPE html><html lang="en"><head><base href="/"></head>
<body><app-root ng-version="18.2.0"><div class="toolbar">App</div></app-root>
<script src="main-4XJ2.js" type="module"></script></body></html>`,
    expected: ['Angular'],
  },
  {
    name: 'SvelteKit',
    html: `<!DOCTYPE html><html><head><link href="/_app/immutable/entry/start.Bq1.js" rel="modulepreload"></head>
<body data-sveltekit-preload-data="hover"><div style="display: contents"><h1 class="svelte-1x5k2ab">Hello</h1></div>
<script>{ __sveltekit_1abc = { base: "" }; }</script></body></html>`,
    expected: ['SvelteKit', 'Svelte'],
  },
  {
    name: 'Remix',
    html: `<!DOCTYPE html><html><body><main>Hi</main>
<script>window.__remixContext = {"url":"/"};</script>
<script type="module">import * as route0 from "/build/root-ABC.js"; window.__remixRouteModules = {"root":route0};</script></body></html>`,
    expected: ['Remix'],
  },
  {
    name: 'Astro',
    html: `<!DOCTYPE html><html><head><meta name="generator" content="Astro v5.1.0"><link rel="stylesheet" href="/_astro/index.Dk2.css"></head>
<body><astro-island uid="Z1" component-url="/_astro/Counter.js"></astro-island></body></html>`,
    expected: ['Astro'],
  },
  {
    name: 'Solid',
    html: `<!DOCTYPE html><html><body><div data-hk="0-0-0"><button data-hk="0-0-1">Count</button></div>
<script>window._$HY||(_$HY={events:[],completed:new WeakSet,r:{}})</script></body></html>`,
    expected: ['Solid'],
  },
  {
    name: 'Qwik',
    html: `<!DOCTYPE html><html q:container="paused" q:version="1.5.0" q:render="ssr"><body><button on:click="app_s_abc.js">Go</button></body></html>`,
    expected: ['Qwik'],
  },
  {
    name: 'jQuery from a CDN',
    html: `<!DOCTYPE html><html><body><script src="https://code.jquery.com/jquery-3.7.1.min.js"></script></body></html>`,
    expected: ['jQuery'],
  },
  {
    name: 'Radix UI',
    html: `<!DOCTYPE html><html><body><div id="root"><button data-state="closed" aria-haspopup="menu">Open</button>
<div data-radix-popper-content-wrapper="" style="position:fixed"></div></div></body></html>`,
    expected: ['Radix UI'],
  },
  {
    name: 'Material UI',
    html: `<!DOCTYPE html><html><body><div id="root"><button class="MuiButtonBase-root MuiButton-root MuiButton-contained css-1hw9j7s">Save</button></div></body></html>`,
    expected: ['Material UI'],
  },
  {
    name: 'Chakra UI',
    html: `<!DOCTYPE html><html><head><style>:root{--chakra-colors-blue-500:#3182ce}</style></head>
<body class="chakra-ui-light"><button class="chakra-button css-1x2y3z">Go</button></body></html>`,
    expected: ['Chakra UI'],
  },
  {
    name: 'Mantine',
    html: `<!DOCTYPE html><html data-mantine-color-scheme="light"><body><button class="mantine-Button-root m_77c9d27d">Go</button></body></html>`,
    expected: ['Mantine'],
  },
  {
    name: 'Tailwind CSS',
    html: `<!DOCTYPE html><html><head><style>*,::before,::after{--tw-border-spacing-x:0;--tw-ring-offset-width:0px}</style></head>
<body><div class="flex items-center p-4">Hi</div></body></html>`,
    expected: ['Tailwind CSS'],
  },
  {
    name: 'Bootstrap',
    html: `<!DOCTYPE html><html><head><link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet"></head>
<body><button class="navbar-toggler" data-bs-toggle="collapse" data-bs-target="#nav">Menu</button></body></html>`,
    expected: ['Bootstrap'],
  },
  {
    name: 'USWDS',
    html: `<!DOCTYPE html><html><head><link rel="stylesheet" href="/assets/css/uswds.min.css"></head>
<body><section class="usa-banner" aria-label="Official website of the United States government"></section>
<header class="usa-header usa-header--basic"></header></body></html>`,
    expected: ['USWDS'],
  },
  {
    name: 'Ruby on Rails',
    html: `<!DOCTYPE html><html><head><meta name="csrf-param" content="authenticity_token" />
<meta name="csrf-token" content="abc" /></head><body></body></html>`,
    headers: { 'set-cookie': '_myapp_session=abc; path=/; HttpOnly' },
    expected: ['Ruby on Rails'],
  },
  {
    name: 'Django',
    html: `<!DOCTYPE html><html><body><form method="post"><input type="hidden" name="csrfmiddlewaretoken" value="abc"></form></body></html>`,
    headers: { 'set-cookie': 'csrftoken=abc; expires=Wed, 01 Dec 2027 10:00:00 GMT; Path=/' },
    expected: ['Django'],
  },
  {
    name: 'Laravel',
    html: `<!DOCTYPE html><html><head><meta name="csrf-token" content="abc"></head><body></body></html>`,
    headers: { 'set-cookie': 'XSRF-TOKEN=abc; path=/, laravel_session=def; path=/; httponly' },
    expected: ['Laravel'],
  },
  {
    name: 'Vite dev server',
    html: `<!DOCTYPE html><html><head><script type="module" src="/@vite/client"></script></head>
<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
    expected: ['Vite'],
  },
  {
    name: 'A plain page',
    html: `<!DOCTYPE html><html><head><title>Hello</title></head><body><h1>Hello</h1><p>Nothing special.</p></body></html>`,
    headers: { server: 'nginx' },
    expected: [],
  },
]
