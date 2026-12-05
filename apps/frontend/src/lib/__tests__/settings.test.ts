/**
 * `settingsStorage`: the move from the older settings key to the current
 * one. Saved settings carry over, newer settings win, and nothing is lost
 * when a save fails.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { settingsStorage } from '../settings'

const NEW_KEY = 'ottotester-settings'
const OLD_KEY = 'asta-gen-settings'

beforeEach(() => { localStorage.clear() })
afterEach(() => { vi.restoreAllMocks() })

describe('settingsStorage', () => {
  it('reads settings saved under the old key when the new key is missing', () => {
    localStorage.setItem(OLD_KEY, JSON.stringify({ theme: 'dark' }))
    expect(settingsStorage.get().theme).toBe('dark')
  })

  it('moves settings to the new key on the next save', () => {
    localStorage.setItem(OLD_KEY, JSON.stringify({ theme: 'dark' }))
    settingsStorage.save(settingsStorage.get())
    expect(localStorage.getItem(OLD_KEY)).toBeNull()
    expect(JSON.parse(localStorage.getItem(NEW_KEY)!).theme).toBe('dark')
  })

  it('prefers the new key when both are saved', () => {
    localStorage.setItem(OLD_KEY, JSON.stringify({ theme: 'dark' }))
    localStorage.setItem(NEW_KEY, JSON.stringify({ theme: 'light' }))
    expect(settingsStorage.get().theme).toBe('light')
  })

  it('falls back to the old key when the new key is unreadable', () => {
    localStorage.setItem(OLD_KEY, JSON.stringify({ theme: 'dark' }))
    localStorage.setItem(NEW_KEY, '{not json')
    expect(settingsStorage.get().theme).toBe('dark')
  })

  it('shows the defaults when both keys are unreadable', () => {
    localStorage.setItem(OLD_KEY, '{not json')
    localStorage.setItem(NEW_KEY, '{not json')
    expect(settingsStorage.get().theme).toBe('system')
  })

  it('keeps the old key when a save to the new key fails', () => {
    localStorage.setItem(OLD_KEY, JSON.stringify({ theme: 'dark' }))
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
    expect(() => settingsStorage.save(settingsStorage.get())).toThrow('full')
    expect(localStorage.getItem(OLD_KEY)).not.toBeNull()
  })

  it('clears both keys on reset', () => {
    localStorage.setItem(OLD_KEY, JSON.stringify({ theme: 'dark' }))
    localStorage.setItem(NEW_KEY, JSON.stringify({ theme: 'light' }))
    settingsStorage.reset()
    expect(localStorage.getItem(OLD_KEY)).toBeNull()
    expect(localStorage.getItem(NEW_KEY)).toBeNull()
  })
})
