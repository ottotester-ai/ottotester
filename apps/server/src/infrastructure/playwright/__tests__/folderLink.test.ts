/**
 * Which kind of link `linkFolder` makes: a folder symlink, and a junction
 * only on Windows when the system refuses the symlink. The file system is
 * stood in for, so each case can say what the system refuses; the real
 * link through pnpm's packages is `ensureNodeModulesLink.test`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  /** The link types asked for, in order. */
  made: [] as string[],
  /** What the system answers a folder symlink with, if it refuses one. */
  refuseSymlink: null as string | null,
}))

vi.mock('node:fs', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs')>()
  return {
    ...real,
    readlinkSync: () => {
      throw Object.assign(new Error('not a link'), { code: 'ENOENT' })
    },
    symlinkSync: (_target: string, _link: string, type?: string) => {
      h.made.push(String(type))
      if (type === 'dir' && h.refuseSymlink) throw Object.assign(new Error('refused'), { code: h.refuseSymlink })
    },
  }
})

const { linkFolder } = await import('../folderLink.js')
const realPlatform = process.platform
const onPlatform = (p: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: p })

afterEach(() => {
  onPlatform(realPlatform)
  h.made = []
  h.refuseSymlink = null
})

describe('the link linkFolder makes', () => {
  it('is a folder symlink where the system allows one', () => {
    onPlatform('win32')
    linkFolder('run/node_modules', 'server/node_modules')
    expect(h.made).toEqual(['dir'])
  })

  it('is a junction on Windows when the system refuses the symlink', () => {
    onPlatform('win32')
    h.refuseSymlink = 'EPERM'
    linkFolder('run/node_modules', 'server/node_modules')
    expect(h.made).toEqual(['dir', 'junction'])
  })

  it('throws any other refusal, such as a missing run folder, without trying a junction', () => {
    onPlatform('win32')
    h.refuseSymlink = 'ENOENT'
    expect(() => linkFolder('missing/node_modules', 'server/node_modules')).toThrow('refused')
    expect(h.made).toEqual(['dir'])
  })

  it('throws a refused symlink off Windows, where there is no junction to fall back to', () => {
    onPlatform('linux')
    h.refuseSymlink = 'EPERM'
    expect(() => linkFolder('run/node_modules', 'server/node_modules')).toThrow('refused')
    expect(h.made).toEqual(['dir'])
  })
})
