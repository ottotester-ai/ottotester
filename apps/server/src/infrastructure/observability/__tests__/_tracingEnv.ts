/**
 * Shared test setup for the tracing settings: every setting any tracing
 * tool reads, cleared before each test and put back after, plus sample
 * values for each tool. One helper, so the test files that switch tools
 * cannot drift apart on which settings they clear.
 */
import { beforeEach, afterEach } from 'vitest'

import { TRACING_TOOLS, TRACING_TOOL_SETTING, setSavedTracingLayer } from '../tracingTools.js'

/** `TRACING_TOOL` and every adapter's settings, read off the list, so a
 * new tool's settings are cleared too without editing this file. */
export const TRACING_ENV_KEYS: readonly string[] = [
  TRACING_TOOL_SETTING,
  ...TRACING_TOOLS.flatMap((t) => t.settings.map((s) => s.name)),
]

/** Clear every tracing setting, and any saved layer, before each test;
 * restore the settings after. */
export function useCleanTracingEnv(): void {
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    setSavedTracingLayer(null)
    for (const k of TRACING_ENV_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
  })
  afterEach(() => {
    setSavedTracingLayer(null)
    for (const k of TRACING_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })
}

export function setTracingEnv(values: Record<string, string>): void {
  Object.assign(process.env, values)
}

export const PHOENIX_ENV = {
  PHOENIX_ENDPOINT: 'http://phoenix.test:6006',
  PHOENIX_PUBLIC_URL: 'http://phoenix.browser:6006',
} as const

export const LANGFUSE_ENV = {
  LANGFUSE_BASE_URL: 'http://langfuse.test:3000',
  LANGFUSE_PUBLIC_KEY: 'pk-lf-test',
  LANGFUSE_SECRET_KEY: 'sk-lf-test',
} as const
