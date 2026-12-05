/**
 * Tests for the sample-file generator. Each type must produce
 * bytes that pass a magic-byte sniff (so the same file works for both the
 * agent's `browser_file_upload` AND the upload security stack's sniffer).
 */
import { describe, it, expect } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateSampleFile, SAMPLE_FILE_TYPES, handleMakeSampleFile } from '../sampleFile.js'

describe('generateSampleFile', () => {
  it('PNG starts with the PNG magic bytes and is non-empty', async () => {
    const f = await generateSampleFile('png')
    expect(f.mimeType).toBe('image/png')
    expect(f.ext).toBe('png')
    expect(f.buffer.length).toBeGreaterThan(0)
    expect([...f.buffer.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
  })

  it('GIF starts with the GIF magic bytes', async () => {
    const f = await generateSampleFile('gif')
    expect(f.mimeType).toBe('image/gif')
    expect([...f.buffer.subarray(0, 4)]).toEqual([0x47, 0x49, 0x46, 0x38]) // "GIF8"
  })

  it('PDF starts with %PDF and is a real document', async () => {
    const f = await generateSampleFile('pdf')
    expect(f.mimeType).toBe('application/pdf')
    expect(f.buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-')
    // A valid PDF ends with the EOF marker.
    expect(f.buffer.subarray(-6).toString('ascii')).toContain('EOF')
  })

  it('CSV / TXT / JSON carry parseable text content', async () => {
    const csv = await generateSampleFile('csv')
    expect(csv.mimeType).toBe('text/csv')
    expect(csv.buffer.toString('utf8')).toContain('name,value')

    const txt = await generateSampleFile('txt')
    expect(txt.mimeType).toBe('text/plain')
    expect(txt.buffer.length).toBeGreaterThan(0)

    const json = await generateSampleFile('json')
    expect(json.mimeType).toBe('application/json')
    expect(() => JSON.parse(json.buffer.toString('utf8'))).not.toThrow()
  })

  it('covers every declared type', async () => {
    for (const t of SAMPLE_FILE_TYPES) {
      const f = await generateSampleFile(t)
      expect(f.buffer.length).toBeGreaterThan(0)
      expect(f.ext).toBeTruthy()
      expect(f.mimeType).toBeTruthy()
    }
  })
})

describe('handleMakeSampleFile', () => {
  it('writes the sample into the run worktree and returns its absolute path', async () => {
    const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ottotester-sample-'))
    try {
      // The result IS the absolute path the agent uploads (bare path, no prose).
      const filePath = await handleMakeSampleFile({ args: { type: 'png' }, runDir })
      expect(path.isAbsolute(filePath)).toBe(true)
      expect(filePath.endsWith('sample.png')).toBe(true)
      const bytes = await fs.readFile(filePath)
      expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    } finally {
      await fs.rm(runDir, { recursive: true, force: true })
    }
  })

  it('rejects an unknown type with a clear error (no file written)', async () => {
    const runDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ottotester-sample-'))
    try {
      const result = await handleMakeSampleFile({ args: { type: 'exe' }, runDir })
      expect(result).toMatch(/must be one of/)
    } finally {
      await fs.rm(runDir, { recursive: true, force: true })
    }
  })
})
