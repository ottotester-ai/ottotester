/**
 * Settings saved on the Observability page, laid over the settings file
 * (`tracingTools.ts`), and the page's view of them (`index.ts`):
 *
 *   - a saved value wins over the file's; a setting with nothing saved
 *     uses the file's; a saved choice wins over `TRACING_TOOL`;
 *   - each field says where its value comes from, and a secret never
 *     carries a value;
 *   - the save checks refuse a bad address, unreadable headers, headers
 *     with Authorization, and a chosen tool missing a required setting;
 *   - every message comes from a fixed template.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

import {
  setSavedTracingLayer,
  readToolSettings,
  tracingStatus,
  toolChoice,
  settingSource,
  checkSettingValue,
  checkChosenToolComplete,
  connectionMessage,
  testTraceMessage,
  traceLinkFor,
  findTool,
} from '../tracingTools.js'
import { getTracingSettingsView } from '../index.js'
import { __resetPhoenixProjectIdsForTesting } from '../phoenix.js'
import { LANGFUSE_ENV, PHOENIX_ENV, setTracingEnv, useCleanTracingEnv } from './_tracingEnv.js'

useCleanTracingEnv()

afterEach(() => {
  vi.unstubAllGlobals()
  __resetPhoenixProjectIdsForTesting()
})

const phoenix = findTool('phoenix')!
const langfuse = findTool('langfuse')!
const setting = (tool: typeof phoenix, name: string) => tool.settings.find((s) => s.name === name)!

describe('the saved layer over the settings file', () => {
  it('uses a saved value over the file\'s, and the file\'s where nothing is saved', () => {
    setTracingEnv({ ...PHOENIX_ENV, PHOENIX_PROJECT: 'from-file' })
    setSavedTracingLayer({ tools: { phoenix: { PHOENIX_PROJECT: 'checkout' } } })
    expect(readToolSettings(phoenix)).toEqual({
      PHOENIX_ENDPOINT: PHOENIX_ENV.PHOENIX_ENDPOINT,
      PHOENIX_PUBLIC_URL: PHOENIX_ENV.PHOENIX_PUBLIC_URL,
      PHOENIX_PROJECT: 'checkout',
    })
    expect(settingSource(phoenix, 'PHOENIX_PROJECT')).toBe('saved')
    expect(settingSource(phoenix, 'PHOENIX_ENDPOINT')).toBe('file')
    expect(settingSource(phoenix, 'PHOENIX_API_KEY')).toBe('unset')
  })

  it('lets a saved choice win over TRACING_TOOL, and the file decide once it is cleared', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV, ...LANGFUSE_ENV })
    setSavedTracingLayer({ tool: 'langfuse', tools: {} })
    expect(tracingStatus()).toMatchObject({ state: 'on', tool: { id: 'langfuse' } })
    expect(toolChoice()).toEqual({ value: 'langfuse', source: 'saved', fileValue: 'phoenix' })

    setSavedTracingLayer({ tools: {} })
    expect(tracingStatus()).toMatchObject({ state: 'on', tool: { id: 'phoenix' } })
    expect(toolChoice()).toEqual({ value: 'phoenix', source: 'file', fileValue: 'phoenix' })
  })

  it('turns tracing off with a saved Off, whatever the file says', () => {
    setTracingEnv({ TRACING_TOOL: 'phoenix', ...PHOENIX_ENV })
    setSavedTracingLayer({ tool: 'off', tools: {} })
    expect(tracingStatus()).toEqual({ state: 'off' })
  })

  it('calls the choice not set when nothing is set up anywhere', () => {
    expect(toolChoice()).toEqual({ value: 'off', source: 'unset' })
  })

  it('counts Phoenix set up in the file, with TRACING_TOOL empty, as from the file', () => {
    setTracingEnv({ ...PHOENIX_ENV })
    expect(toolChoice()).toEqual({ value: 'phoenix', source: 'file' })
  })

  it('builds the runs\' trace links from a saved link address', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { id: 'UHJvamVjdDox' } })))
    setTracingEnv({ ...PHOENIX_ENV })
    setSavedTracingLayer({ tools: { phoenix: { PHOENIX_PUBLIC_URL: 'https://phoenix.example.com' } } })
    expect(await traceLinkFor('0af7651916cd43dd8448eb211c80319c', 'phoenix')).toEqual({
      label: 'Phoenix',
      url: 'https://phoenix.example.com/projects/UHJvamVjdDox/traces/0af7651916cd43dd8448eb211c80319c',
    })
  })
})

describe('the page\'s view', () => {
  it('gives a saved secret its source and nothing else', () => {
    setTracingEnv({ ...LANGFUSE_ENV, LANGFUSE_SECRET_KEY: 'sk-lf-file' })
    setSavedTracingLayer({ tool: 'langfuse', tools: { langfuse: { LANGFUSE_SECRET_KEY: 'sk-lf-saved', LANGFUSE_BASE_URL: 'https://cloud.langfuse.com' } } })
    const view = getTracingSettingsView()
    expect(JSON.stringify(view)).not.toMatch(/sk-lf-(saved|file)/)
    const fields = view.tools.find((t) => t.id === 'langfuse')!.fields
    expect(fields.find((f) => f.name === 'LANGFUSE_SECRET_KEY')).toEqual(expect.objectContaining({ source: 'saved', secret: true }))
    expect(fields.find((f) => f.name === 'LANGFUSE_BASE_URL')).toMatchObject({
      source: 'saved',
      value: 'https://cloud.langfuse.com',
      saved: 'https://cloud.langfuse.com',
      fileValue: LANGFUSE_ENV.LANGFUSE_BASE_URL,
    })
    expect(view.tools.find((t) => t.id === 'langfuse')!.inUse).toBe(true)
  })
})

describe('checking values before a save', () => {
  it('refuses an address that is not http or https', () => {
    expect(checkSettingValue(phoenix, setting(phoenix, 'PHOENIX_ENDPOINT'), 'phoenix:6006')).toBe(
      'The Phoenix address must start with http:// or https://. Nothing was saved.',
    )
    expect(checkSettingValue(phoenix, setting(phoenix, 'PHOENIX_PUBLIC_URL'), 'ftp://x')).toBe(
      'The link address must start with http:// or https://. Nothing was saved.',
    )
    expect(checkSettingValue(phoenix, setting(phoenix, 'PHOENIX_ENDPOINT'), 'https://phoenix.example.com')).toBeNull()
  })

  it('refuses headers that are not a JSON object of text values', () => {
    const headers = setting(phoenix, 'PHOENIX_HEADERS')
    const unreadable = 'Headers must be names and values in quotes, inside braces, like {"X-Team": "qa"}. Every value needs quotes, numbers too. Nothing was saved.'
    expect(checkSettingValue(phoenix, headers, 'X-Team: qa')).toBe(unreadable)
    expect(checkSettingValue(phoenix, headers, '{"X-Retries": 3}')).toBe(unreadable)
    expect(checkSettingValue(phoenix, headers, '["a"]')).toBe(unreadable)
    expect(checkSettingValue(phoenix, headers, '{"X-Team": "qa"}')).toBeNull()
  })

  it('refuses headers that include Authorization, pointing at the key field', () => {
    expect(checkSettingValue(phoenix, setting(phoenix, 'PHOENIX_HEADERS'), '{"authorization": "Bearer x"}')).toBe(
      'Leave Authorization out of the headers. Put the key in API key instead. Nothing was saved.',
    )
  })

  it('refuses a chosen tool missing a required setting, naming it', () => {
    setTracingEnv({ LANGFUSE_BASE_URL: 'https://cloud.langfuse.com', LANGFUSE_PUBLIC_KEY: 'pk-lf-1' })
    expect(checkChosenToolComplete({ tool: 'langfuse', tools: {} })).toBe(
      'Langfuse needs a Secret key before traces can go there. Nothing was saved.',
    )
    expect(checkChosenToolComplete({ tool: 'langfuse', tools: { langfuse: { LANGFUSE_SECRET_KEY: 'sk' } } })).toBeNull()
    // A card for a tool not chosen may be half filled in.
    expect(checkChosenToolComplete({ tools: { langfuse: { LANGFUSE_PUBLIC_KEY: 'pk' } } })).toBeNull()
  })

  it('holds a tool the settings file picks to the same check, when the save would take a setting away', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: 'https://cloud.langfuse.com', LANGFUSE_PUBLIC_KEY: 'pk-lf-1' })
    const before = { tools: { langfuse: { LANGFUSE_SECRET_KEY: 'sk-lf-saved' } } }
    // Removing the only secret would stop tracing: refused.
    expect(checkChosenToolComplete({ tools: { langfuse: {} } }, before)).toBe(
      'Langfuse needs a Secret key before traces can go there. Nothing was saved.',
    )
  })

  it('lets a save through that leaves an already incomplete tool no worse', () => {
    setTracingEnv({ TRACING_TOOL: 'langfuse', LANGFUSE_BASE_URL: 'https://cloud.langfuse.com' })
    const before = { tools: {} }
    // Another card, saved while the file's tool lacks both keys.
    expect(checkChosenToolComplete({ tools: { phoenix: { PHOENIX_PROJECT: 'x' } } }, before)).toBeNull()
    // Filling one of the two keys is progress.
    expect(checkChosenToolComplete({ tools: { langfuse: { LANGFUSE_PUBLIC_KEY: 'pk' } } }, before)).toBeNull()
  })
})

describe('messages', () => {
  const values = { LANGFUSE_BASE_URL: 'https://cloud.langfuse.com', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' }

  it('words every connection result from a fixed template', () => {
    expect(connectionMessage(langfuse, values, { ok: true })).toBe('Connected to Langfuse.')
    expect(connectionMessage(langfuse, values, { ok: false, problem: 'refused' })).toBe(
      'Langfuse refused the keys. Check the public and secret key.',
    )
    expect(connectionMessage(langfuse, values, { ok: false, problem: 'not-this-tool' })).toBe(
      "Something answered at https://cloud.langfuse.com, but it isn't Langfuse. Check the address.",
    )
    expect(connectionMessage(langfuse, values, { ok: false, problem: 'timeout' })).toBe(
      'Langfuse took too long to answer. Check the address, then try again.',
    )
    expect(connectionMessage(langfuse, values, { ok: false, problem: 'unreachable' })).toBe(
      "Couldn't reach Langfuse at https://cloud.langfuse.com. Check the address, and that Langfuse is running.",
    )
  })

  it('says where to look for a sent test trace', () => {
    expect(testTraceMessage(langfuse, values, { ok: true })).toBe(
      'Sent "OttoTester test trace". Open Langfuse and look under Traces.',
    )
    expect(testTraceMessage(phoenix, { PHOENIX_ENDPOINT: 'http://p', PHOENIX_PROJECT: 'checkout' }, { ok: true })).toBe(
      'Sent "OttoTester test trace". Open Phoenix and look in the "checkout" project.',
    )
  })
})
