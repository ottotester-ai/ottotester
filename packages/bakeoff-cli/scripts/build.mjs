/**
 * Bundle the bake-off CLI into a single self-contained `dist/cli.js`.
 * esbuild inlines `commander`; the `@ottotester/shared-types`
 * imports are type-only and erased, so the output has ZERO runtime
 * node_modules dependencies — an operator copies one file and runs it
 * with `node dist/cli.js` (or via the `otto-bakeoff` bin) on any machine
 * with Node >= 18, no monorepo / pnpm install required.
 */
import { build } from 'esbuild'

await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  banner: {
    // Shebang so the bin is directly executable once linked / chmod +x'd.
    // The `createRequire` shim lets the bundled CJS dep (commander) do its
    // `require('node:events')` at runtime — esbuild's ESM output needs a
    // real `require` in scope, which an ESM module doesn't have natively.
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __ottoCreateRequire } from 'node:module';",
      'const require = __ottoCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'info',
})

console.log('bake-off CLI bundled → dist/cli.js')
