import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    root: path.resolve(import.meta.dirname),
    include: ['__tests__/**/*.test.ts', 'src/**/__tests__/**/*.test.ts'],
    globals: false,
  },
})
