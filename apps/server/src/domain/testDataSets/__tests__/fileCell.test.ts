/**
 * fileCell orchestrator tests — exercise every stage of the security
 * stack in isolation + happy path + dedup + scanner-unavailable.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'

// The set's file-delete count is read from the repository; stubbed so
// these tests need no database. The order test below records when.
const repo = vi.hoisted(() => ({
  calls: [] as string[],
  generation: 0,
}))
vi.mock('../testDataSetRepository.js', () => ({
  findById: async () => null,
  getFileDeleteGeneration: async () => {
    repo.calls.push('generation')
    return repo.generation
  },
}))

import { uploadFileCell } from '../fileCell.js'
import type { ScanResult, ScannerHealth, VirusScanner } from '@server/infrastructure/virusScanning/index.js'
import type { SharedSetFileStore } from '@server/infrastructure/runArtifacts/index.js'

const ORG = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const SET = 'e593b467-64de-4362-9627-fde53c662a8e'
const COL = 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f'

/** Fake VirusScanner — fully programmable per test. */
class FakeScanner implements VirusScanner {
  readonly provider = 'mock'
  scanResult: ScanResult = { kind: 'clean' }
  scanCalls = 0
  async scan(_buffer: Buffer): Promise<ScanResult> {
    this.scanCalls++
    return this.scanResult
  }
  async healthCheck(): Promise<ScannerHealth> {
    return { reachable: true, provider: this.provider }
  }
}

/** Fake file store — in-memory keyed by the same triple the
 * production store uses. Lets us assert head/put/dedup behavior
 * without a real S3 client. */
class FakeStore implements SharedSetFileStore {
  objects = new Map<string, { body: Buffer; contentType: string }>()
  putCalls = 0
  headCalls = 0

  private key(orgId: string, setId: string, columnId: string, sha: string): string {
    return `${orgId}/${setId}/${columnId}/${sha}`
  }
  async head(orgId: string, setId: string, columnId: string, sha: string) {
    this.headCalls++
    const obj = this.objects.get(this.key(orgId, setId, columnId, sha))
    if (!obj) return { exists: false }
    return { exists: true, size: obj.body.length }
  }
  async put(
    orgId: string,
    setId: string,
    columnId: string,
    sha: string,
    contentType: string,
    body: Buffer,
  ) {
    this.putCalls++
    this.objects.set(this.key(orgId, setId, columnId, sha), { body, contentType })
  }
  async openReadStream() {
    return Readable.from(Buffer.alloc(0))
  }
  async delete() {
    /* noop */
  }
  async deleteSet() {
    /* noop */
  }
  async deleteOrg() {
    /* noop */
  }
  async *listFiles() {
    /* none */
  }
}

/** Build a minimal valid PDF buffer the magic-byte sniffer
 * recognizes. The orchestrator's sniffer is called for real (we
 * don't mock contentSniff) — so the input must look like a PDF for
 * the MIME-allowlist gate to pass. */
function pdfBuffer(): Buffer {
  return Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(128, 0)])
}

function pngBuffer(): Buffer {
  // file-type@21 requires the IHDR chunk header, not just the 8-byte
  // PNG signature. Build a minimal valid PNG header so contentSniff
  // returns `image/png`.
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    Buffer.alloc(13, 0),
    Buffer.alloc(4, 0),
  ])
}

function baseInput(buffer = pdfBuffer(), originalName = 'doc.pdf', uploadedMime = 'application/pdf') {
  return { orgId: ORG, setId: SET, columnId: COL, originalName, uploadedMime, buffer }
}

describe('uploadFileCell — happy path', () => {
  it('returns ok + persisted FileRef for a valid PDF', async () => {
    const scanner = new FakeScanner()
    const store = new FakeStore()
    const result = await uploadFileCell(baseInput(), { scanner, store })
    expect(result.kind).toBe('ok')
    if (result.kind !== 'ok') throw new Error('unreachable')
    expect(result.ref.detectedMime).toBe('application/pdf')
    expect(result.ref.uploadedMime).toBe('application/pdf')
    expect(result.ref.originalName).toBe('doc.pdf')
    expect(result.ref.scanResult).toBe('clean')
    expect(result.ref.scanProvider).toBe('mock')
    expect(result.ref.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(result.ref.size).toBeGreaterThan(0)
    expect(result.dedupHit).toBe(false)
    expect(store.putCalls).toBe(1)
  })

  it('records the uploaded MIME verbatim even if it disagrees with detected', async () => {
    // Browser lies and claims a PDF is image/png. The sniffer
    // detects PDF; the cell ref records the browser claim for
    // audit but stores the truth.
    const result = await uploadFileCell(
      baseInput(pdfBuffer(), 'doc.pdf', 'image/png'),
      { scanner: new FakeScanner(), store: new FakeStore() },
    )
    expect(result.kind).toBe('ok')
    if (result.kind !== 'ok') throw new Error('unreachable')
    expect(result.ref.detectedMime).toBe('application/pdf')
    expect(result.ref.uploadedMime).toBe('image/png')
  })
})

describe('uploadFileCell — size cap', () => {
  it('rejects over-cap buffers at the cheapest gate', async () => {
    const scanner = new FakeScanner()
    const store = new FakeStore()
    const buf = Buffer.alloc(11)
    const result = await uploadFileCell(baseInput(buf), { scanner, store, maxBytes: 10 })
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') throw new Error('unreachable')
    expect(result.stage).toBe('size-cap')
    // Stack short-circuits — scanner/store never touched.
    expect(scanner.scanCalls).toBe(0)
    expect(store.putCalls).toBe(0)
  })

  it('accepts a buffer exactly at the cap', async () => {
    const scanner = new FakeScanner()
    const store = new FakeStore()
    const buf = pdfBuffer()
    const result = await uploadFileCell(baseInput(buf), {
      scanner,
      store,
      maxBytes: buf.length,
    })
    expect(result.kind).toBe('ok')
  })
})

describe('uploadFileCell — extension allowlist', () => {
  it('rejects an executable extension', async () => {
    const scanner = new FakeScanner()
    const store = new FakeStore()
    const result = await uploadFileCell(
      baseInput(pdfBuffer(), 'evil.exe', 'application/pdf'),
      { scanner, store },
    )
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') throw new Error('unreachable')
    expect(result.stage).toBe('extension-allowlist')
    expect(scanner.scanCalls).toBe(0)
  })

  it('rejects an extension-less filename', async () => {
    const result = await uploadFileCell(
      baseInput(pdfBuffer(), 'noext', 'application/pdf'),
      { scanner: new FakeScanner(), store: new FakeStore() },
    )
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') throw new Error('unreachable')
    expect(result.stage).toBe('extension-allowlist')
  })

  it('is case-insensitive on the extension', async () => {
    const result = await uploadFileCell(
      baseInput(pdfBuffer(), 'DOC.PDF', 'application/pdf'),
      { scanner: new FakeScanner(), store: new FakeStore() },
    )
    expect(result.kind).toBe('ok')
  })
})

describe('uploadFileCell — MIME allowlist', () => {
  it('rejects a detected MIME that is not on the list', async () => {
    // Override the allowlist to exclude PDF so a PDF input rejects.
    const result = await uploadFileCell(baseInput(), {
      scanner: new FakeScanner(),
      store: new FakeStore(),
      mimeAllowlist: ['image/png'],
    })
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') throw new Error('unreachable')
    expect(result.stage).toBe('mime-allowlist')
  })

  it('gates on the DETECTED MIME, not the uploaded MIME', async () => {
    // Upload claims to be a PDF but the bytes are PNG. The
    // detected MIME is PNG; if the gate trusted the uploaded MIME,
    // this would pass. It must reject.
    const result = await uploadFileCell(
      baseInput(pngBuffer(), 'sneaky.png', 'application/pdf'),
      {
        scanner: new FakeScanner(),
        store: new FakeStore(),
        mimeAllowlist: ['application/pdf'],
      },
    )
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') throw new Error('unreachable')
    expect(result.stage).toBe('mime-allowlist')
  })
})

describe('uploadFileCell — virus scan', () => {
  it('rejects an infected file with signature detail', async () => {
    const scanner = new FakeScanner()
    scanner.scanResult = { kind: 'infected', signatures: ['Eicar-Test-Signature'] }
    const store = new FakeStore()
    const result = await uploadFileCell(baseInput(), { scanner, store })
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') throw new Error('unreachable')
    expect(result.stage).toBe('virus-scan')
    expect(result.signatures).toEqual(['Eicar-Test-Signature'])
    // CRITICAL: an infected file MUST NOT be written to storage.
    expect(store.putCalls).toBe(0)
  })

  it('returns scannerUnavailable (not ok, never bypass) on scanner outage', async () => {
    const scanner = new FakeScanner()
    scanner.scanResult = {
      kind: 'scannerUnavailable',
      reason: 'ECONNREFUSED',
    }
    const store = new FakeStore()
    const result = await uploadFileCell(baseInput(), { scanner, store })
    expect(result.kind).toBe('scannerUnavailable')
    // CRITICAL: scanner outage NEVER results in storage write.
    expect(store.putCalls).toBe(0)
  })
})

describe('uploadFileCell — dedup', () => {
  it('skips the put when the same sha already exists for the org', async () => {
    const scanner = new FakeScanner()
    const store = new FakeStore()
    // First upload — fresh write.
    const r1 = await uploadFileCell(baseInput(), { scanner, store })
    expect(r1.kind).toBe('ok')
    if (r1.kind !== 'ok') throw new Error('unreachable')
    expect(r1.dedupHit).toBe(false)
    expect(store.putCalls).toBe(1)

    // Second upload — same bytes, same org. Dedup hit, no write.
    const r2 = await uploadFileCell(baseInput(), { scanner, store })
    expect(r2.kind).toBe('ok')
    if (r2.kind !== 'ok') throw new Error('unreachable')
    expect(r2.dedupHit).toBe(true)
    expect(store.putCalls).toBe(1) // unchanged
    expect(r2.ref.sha256).toBe(r1.ref.sha256)
  })

  it('does NOT dedup across orgs (per-org scope)', async () => {
    const scanner = new FakeScanner()
    const store = new FakeStore()
    const OTHER_ORG = '11111111-2222-3333-4444-555555555555'
    await uploadFileCell(baseInput(), { scanner, store })
    const r2 = await uploadFileCell(
      { ...baseInput(), orgId: OTHER_ORG },
      { scanner, store },
    )
    expect(r2.kind).toBe('ok')
    if (r2.kind !== 'ok') throw new Error('unreachable')
    // Different org → fresh write, no dedup.
    expect(r2.dedupHit).toBe(false)
    expect(store.putCalls).toBe(2)
  })
})

describe('uploadFileCell — env var resolution', () => {
  it('falls back to 25 MB when MAX_SHARED_SET_FILE_MB is unset', async () => {
    // Explicitly delete the env var so the assertion pins the
    // fallback behavior rather than whatever leaked in from a
    // prior test. Restore after. Caught by Copilot review.
    const prev = process.env.MAX_SHARED_SET_FILE_MB
    delete process.env.MAX_SHARED_SET_FILE_MB
    try {
      // Verify the prod default by exceeding 26 MB and confirming
      // rejection. Done with a sparse buffer that's mostly zeros — we
      // don't allocate 26 MB of distinct content.
      const big = Buffer.alloc(26 * 1024 * 1024 + 1)
      big.write('%PDF-1.4\n', 0) // sniffable header
      const result = await uploadFileCell(
        { ...baseInput(big), uploadedMime: 'application/pdf' },
        { scanner: new FakeScanner(), store: new FakeStore() },
      )
      expect(result.kind).toBe('rejected')
      if (result.kind !== 'rejected') throw new Error('unreachable')
      expect(result.stage).toBe('size-cap')
    } finally {
      if (prev === undefined) delete process.env.MAX_SHARED_SET_FILE_MB
      else process.env.MAX_SHARED_SET_FILE_MB = prev
    }
  })

  it('honors MAX_SHARED_SET_FILE_MB when set (overrides the 25 MB default)', async () => {
    // Set the env to 1 MB, then verify a 2 MB buffer rejects — pins
    // that the env var is actually consulted (not just the default).
    const prev = process.env.MAX_SHARED_SET_FILE_MB
    process.env.MAX_SHARED_SET_FILE_MB = '1'
    try {
      const buf = Buffer.alloc(2 * 1024 * 1024)
      buf.write('%PDF-1.4\n', 0)
      const result = await uploadFileCell(
        { ...baseInput(buf), uploadedMime: 'application/pdf' },
        { scanner: new FakeScanner(), store: new FakeStore() },
      )
      expect(result.kind).toBe('rejected')
      if (result.kind !== 'rejected') throw new Error('unreachable')
      expect(result.stage).toBe('size-cap')
    } finally {
      if (prev === undefined) delete process.env.MAX_SHARED_SET_FILE_MB
      else process.env.MAX_SHARED_SET_FILE_MB = prev
    }
  })

  it('reads SHARED_SET_FILE_MIME_ALLOWLIST (comma-separated)', async () => {
    const prev = process.env.SHARED_SET_FILE_MIME_ALLOWLIST
    process.env.SHARED_SET_FILE_MIME_ALLOWLIST = 'image/png'
    try {
      const result = await uploadFileCell(
        baseInput(),
        { scanner: new FakeScanner(), store: new FakeStore() },
      )
      expect(result.kind).toBe('rejected')
      if (result.kind !== 'rejected') throw new Error('unreachable')
      expect(result.stage).toBe('mime-allowlist')
    } finally {
      if (prev === undefined) delete process.env.SHARED_SET_FILE_MIME_ALLOWLIST
      else process.env.SHARED_SET_FILE_MIME_ALLOWLIST = prev
    }
  })
})

describe('uploadFileCell — file-delete count', () => {
  beforeEach(() => {
    repo.calls.length = 0
    repo.generation = 0
  })

  it('reads the set\x27s file-delete count before checking storage, and returns it', async () => {
    repo.generation = 4
    const store = new FakeStore()
    const realHead = store.head.bind(store)
    store.head = async (...args: Parameters<FakeStore['head']>) => {
      repo.calls.push('head')
      return realHead(...args)
    }

    const result = await uploadFileCell(
      { orgId: ORG, setId: SET, columnId: COL, originalName: 'doc.pdf', uploadedMime: 'application/pdf', buffer: pdfBuffer() },
      { scanner: new FakeScanner(), store },
    )

    expect(result.kind).toBe('ok')
    if (result.kind === 'ok') expect(result.fileGeneration).toBe(4)
    expect(repo.calls).toEqual(['generation', 'head'])
  })
})
