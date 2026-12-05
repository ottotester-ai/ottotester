import { defineConfig } from 'vitest/config'

// Local config so the CLI's tests don't inherit the repo-root frontend
// vite.config.js (React plugin, jsdom). This is a plain Node package.
export default defineConfig({
  test: {
    environment: 'node',
    // .mjs for the tests of the plain-JavaScript sweep helpers.
    include: ['src/**/*.test.ts', 'src/**/*.test.mjs'],
  },
})
