import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  // Stub the build-time constants vite.config.ts injects via `define`.
  // Tests override these via globalThis when they need specific values
  // (see VersionInfo.test.tsx). Without this stub, modules that read
  // the constants at import time would crash with
  // "ReferenceError: __BUILD_VERSION__ is not defined" under vitest.
  define: {
    __BUILD_VERSION__: JSON.stringify('test'),
    __BUILD_COMMIT__: JSON.stringify('test'),
    __BUILD_TIMESTAMP__: JSON.stringify(''),
    __BUILD_NUMBER__: JSON.stringify('0'),
    // __BUILD_CHANGES__ is a JSON string (the component JSON.parses it).
    // Stub it with an empty change list; tests that exercise the
    // change-list UI pass an explicit `changes` prop instead.
    __BUILD_CHANGES__: JSON.stringify(
      JSON.stringify({
        since: '',
        groups: { new: [], fixed: [], other: [] },
        overflow: 0,
      }),
    ),
  },
  test: {
    root: path.resolve(import.meta.dirname),
    // The dev server's own settings are tested beside them.
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'vite.config.test.ts'],
    globals: false,
    // jsdom needed for the React component tests under src/auth/screens.
    // Pure-node tests (e.g., authClient integration) run fine here too —
    // overhead is negligible, splitting environments isn't worth it.
    environment: 'jsdom',
    // Align jsdom's `window.location.origin` with the dev backend port
    // so `authClient` (which derives its server URL from origin in the
    // absence of VITE_API_URL) hits the same host the integration test's
    // reachability probe uses. jsdom's default URL is `localhost:3000`,
    // which doesn't match the dev backend's `:3002` — caused silent
    // ECONNREFUSED failures in `authClient.integration.test.ts` when
    // a backend was running locally on 3002.
    environmentOptions: {
      jsdom: {
        url: 'http://localhost:3002',
      },
    },
    /**
     * Must stay comfortably ABOVE `asyncUtilTimeout` in vitest.setup.ts.
     *
     * When the two meet, a failing `waitFor` burns its whole retry budget and
     * the runner kills the test before it can report — so the failure surfaces
     * as a bare `Test timed out in 5000ms` instead of naming the assertion that
     * did not hold. `Pricing.test.tsx` shipped in exactly that state: it raised
     * its own budget to 5000ms against the 5000ms default here, and every
     * failure in the file was unreadable until this gap opened up.
     */
    testTimeout: 20_000,
    setupFiles: ['./vitest.setup.ts'],
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
})
