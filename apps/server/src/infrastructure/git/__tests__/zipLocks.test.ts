/**
 * Opening a zip that may be locked: telling it is locked from its list of
 * files alone, refusing it with no passphrase, and answering "Wrong
 * passphrase." for a wrong one under both locks a zip tool writes: AES,
 * and the older ZipCrypto lock (`zip -e`), whose short check a wrong
 * passphrase passes now and then before its checksum fails.
 */
import { describe, expect, it } from 'vitest'
import { TextReader, Uint8ArrayWriter, ZipWriter, configure } from '@zip.js/zip.js'
import { LockedZipError, WrongPassphraseError, listZipEntries, openExport } from '../repoArchive.js'

configure({ useWebWorkers: false })

const PASSPHRASE = 'correct horse battery staple'

async function zipOf(opts: { password?: string; zipCrypto?: boolean; level?: number }): Promise<Uint8Array> {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    ...(opts.password ? { password: opts.password } : {}),
    ...(opts.zipCrypto ? { zipCrypto: true } : opts.password ? { encryptionStrength: 3 as const } : {}),
    ...(opts.level !== undefined ? { level: opts.level } : {}),
  })
  for (let i = 0; i < 3; i++) await writer.add(`suite/e2e/test-${i}.spec.ts`, new TextReader(`test('${i}', () => {})\n`.repeat(20)))
  return writer.close()
}

describe('opening a zip that may be locked', () => {
  it('reads an unlocked zip with no passphrase, and says it is not locked', async () => {
    const zip = await zipOf({})
    expect(await listZipEntries(zip)).toEqual({ names: ['suite/e2e/test-0.spec.ts', 'suite/e2e/test-1.spec.ts', 'suite/e2e/test-2.spec.ts'], locked: false })
    expect((await openExport(zip, undefined)).size).toBe(3)
  })

  it.each([
    ['AES', { zipCrypto: false }],
    ['ZipCrypto, packed', { zipCrypto: true }],
    ['ZipCrypto, stored as is', { zipCrypto: true, level: 0 }],
  ])('tells a zip locked with %s, refuses it with no passphrase, and says "Wrong passphrase." for every wrong one', async (_lock, opts) => {
    const zip = await zipOf({ password: PASSPHRASE, ...opts })
    expect((await listZipEntries(zip)).locked).toBe(true)
    await expect(openExport(zip, undefined)).rejects.toBeInstanceOf(LockedZipError)
    // Enough wrong ones that ZipCrypto's short check lets some through,
    // and their checksum fails instead.
    for (let i = 0; i < 600; i++) {
      await expect(openExport(zip, `wrong ${i}`)).rejects.toBeInstanceOf(WrongPassphraseError)
    }
    const files = await openExport(zip, PASSPHRASE)
    expect(files.get('suite/e2e/test-0.spec.ts')!.toString('utf8')).toContain("test('0'")
  }, 120_000)
})
