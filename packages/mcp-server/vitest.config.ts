import { defineConfig } from 'vitest/config'

// Local config so the package's tests don't inherit the repo-root frontend
// vite.config.js (React plugin, jsdom). This is a plain Node package.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
