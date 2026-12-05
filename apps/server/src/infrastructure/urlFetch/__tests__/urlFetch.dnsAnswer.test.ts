/**
 * urlFetch — a DNS answer in IPv6 form.
 *
 * The safe lookup checks every address a name resolves to, so a name
 * that answers with an internal address written inside IPv6 must be
 * refused before the socket opens. Real DNS can't be made to answer
 * that way in a unit test, so this file mocks `node:dns`. It is kept
 * apart from `urlFetch.test.ts` because the mock is file-wide, and the
 * live-server tests there need real resolution.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>()
  const answers: Record<string, { address: string; family: number }[]> = {
    'mapped-metadata.test': [{ address: '::ffff:a9fe:a9fe', family: 6 }],
    'metadata.test': [{ address: '169.254.169.254', family: 4 }],
    'mapped-loopback.test': [{ address: '::ffff:127.0.0.1', family: 6 }],
    'compatible-loopback.test': [{ address: '::7f00:1', family: 6 }],
    'multicast.test': [{ address: 'ff02::1', family: 6 }],
    // One public and one internal answer: any blocked address refuses
    // the whole name, so a client can't be steered to the bad one.
    'mixed.test': [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '::ffff:10.0.0.5', family: 6 },
    ],
  }
  const lookup = (hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const list = answers[hostname]
    if (!list) return (actual.lookup as (...args: unknown[]) => void)(hostname, options, callback)
    callback(null, list)
  }
  return { ...actual, default: { ...actual, lookup }, lookup }
})

import { APP_UNDER_TEST_POLICY, fetchRemoteDocument, SsrfBlockedError } from '../index.js'

describe('fetchRemoteDocument — a name answering with an internal IPv6-form address', () => {
  it.each([
    'mapped-metadata.test',
    'mapped-loopback.test',
    'compatible-loopback.test',
    'multicast.test',
    'mixed.test',
  ])('refuses %s before connecting', async (host) => {
    await expect(
      fetchRemoteDocument(`http://${host}/`, { maxBytes: 1024, timeoutMs: 2000 }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
  })
})

describe('fetchRemoteDocument under the app-under-test rule', () => {
  it.each(['metadata.test', 'mapped-metadata.test'])(
    'refuses %s, a name answering with a cloud metadata address, before connecting',
    async (host) => {
      await expect(
        fetchRemoteDocument(`http://${host}/`, { maxBytes: 1024, timeoutMs: 2000, policy: APP_UNDER_TEST_POLICY }),
      ).rejects.toBeInstanceOf(SsrfBlockedError)
    },
  )
})
