import { defineConfig, configDefaults } from 'vitest/config'
import path from 'path'

// `@server/*` mirrors the tsconfig `paths` entry. Vitest doesn't read
// tsconfig paths automatically (it goes through Vite's resolver), so
// we mirror the alias here. Keep these two in sync.
const root = path.resolve(import.meta.dirname)

export default defineConfig({
  resolve: {
    alias: {
      '@server': path.resolve(root, 'src'),
    },
  },
  test: {
    root,
    // 30s per-test ceiling, up from vitest's 5s default. A handful
    // of unit files spawn real `git` (via simple-git) or parse real PDF/
    // DOCX fixtures; under the full suite's parallelism on a busy or
    // slower host those individual tests run 5–13s and cross the 5s line,
    // flaking a different set each run. The ceiling is not a duration — a
    // passing test never waits for it — so raising it costs no wall-clock;
    // it only lets a genuine hang surface in 30s instead of 5s, across
    // ~7,000 tests. Global (not per-file) so a new slow file inherits it
    // rather than flaking until someone remembers to annotate it. Both
    // projects inherit via `extends: true`.
    testTimeout: 30_000,
    setupFiles: [path.resolve(root, 'vitest.setup.ts')],
    // Sweeps orphan `ottotester[-_]*` databases off the test Mongo
    // after the suite finishes, including the cases where a test
    // process crashed and `afterAll` never fired.
    globalSetup: [path.resolve(root, 'vitest.globalSetup.ts')],
    globals: false,
    // Two projects. The integration tests drive production code
    // that uses the GLOBAL default `mongoose` connection. Run in parallel,
    // one integration file can repoint that single shared connection
    // mid-run of another (vitest reuses workers and the `mongoose` external
    // dep persists in them), so reads land in the wrong DB and tests that
    // rely on prior state (the webhook idempotency case) flake. We pin the
    // integration files to run serially relative to EACH OTHER. They still
    // run concurrently with the (parallel) unit project, so the serial
    // chain — a small minority of files, all I/O-bound on Mongo — fits
    // inside the unit window and adds ~no wall-clock. The real connectors
    // are exactly the `*.integration.test.ts` files.
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts'],
          exclude: [...configDefaults.exclude, 'src/**/*.integration.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['src/**/*.integration.test.ts'],
          fileParallelism: false,
        },
      },
    ],
  },
})
