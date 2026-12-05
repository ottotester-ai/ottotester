import { describe, it, expect, beforeEach } from 'vitest'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { S3Client } from '@aws-sdk/client-s3'
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3'

import { S3RunArtifactStore } from '@server/infrastructure/runArtifacts/s3RunArtifactStore.js'
import type { RunArtifactRef } from '@server/infrastructure/runArtifacts/runArtifactStore.js'

const REF: RunArtifactRef = {
  orgId: '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f',
  workspaceId: 'e593b467-64de-4362-9627-fde53c662a8e',
  applicationId: 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f',
  variantId: '41de9382-388f-48ca-af3e-b27b922572d3',
  runId: '82e59270-e8cd-4d87-9791-ebad70d36e20',
}
const PREFIX = `runs/${REF.orgId}/${REF.workspaceId}/${REF.applicationId}/${REF.variantId}/${REF.runId}/`

/** In-memory S3 stand-in. Records every command and serves a tiny
 * object map so round-trips (put → get / list → delete) are real. */
class FakeS3 {
  sent: unknown[] = []
  objects = new Map<string, Buffer>()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(command: any): Promise<unknown> {
    this.sent.push(command)
    if (command instanceof PutObjectCommand) {
      const key = String(command.input.Key)
      this.objects.set(key, Buffer.from(command.input.Body as Buffer))
      return {}
    }
    if (command instanceof HeadObjectCommand) {
      const body = this.objects.get(String(command.input.Key))
      if (!body) {
        const e = new Error('Not Found') as Error & {
          name: string
          $metadata: { httpStatusCode: number }
        }
        e.name = 'NotFound'
        e.$metadata = { httpStatusCode: 404 }
        throw e
      }
      return { ContentLength: body.length, LastModified: new Date('2026-05-19T12:00:00Z') }
    }
    if (command instanceof GetObjectCommand) {
      const body = this.objects.get(String(command.input.Key))
      if (!body) {
        const e = new Error('NoSuchKey') as Error & { name: string }
        e.name = 'NoSuchKey'
        throw e
      }
      return { Body: Readable.from(body) }
    }
    if (command instanceof ListObjectsV2Command) {
      const prefix = String(command.input.Prefix)
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix))
      return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false }
    }
    if (command instanceof DeleteObjectsCommand) {
      const objects = command.input.Delete?.Objects ?? []
      for (const { Key } of objects) {
        if (Key) this.objects.delete(Key)
      }
      return { Deleted: objects }
    }
    throw new Error(`FakeS3: unexpected command ${command?.constructor?.name}`)
  }
}

async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

describe('S3RunArtifactStore', () => {
  let fake: FakeS3
  let store: S3RunArtifactStore
  let srcDir: string

  beforeEach(async () => {
    fake = new FakeS3()
    store = new S3RunArtifactStore('test-bucket', 'us-east-2', fake as unknown as S3Client)
    srcDir = await fsp.mkdtemp(path.join(os.tmpdir(), 's3ras-'))
  })

  it('rejects an empty bucket name', () => {
    expect(() => new S3RunArtifactStore('', 'us-east-2', fake as unknown as S3Client)).toThrow(
      /bucket/,
    )
  })

  it('putTree uploads each file under the runs/<ws>/<app>/<variant>/<run>/<prefix> key', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), '<html>r</html>')
    await fsp.mkdir(path.join(srcDir, 'data'))
    await fsp.writeFile(path.join(srcDir, 'data', 'app.js'), 'console.log(1)')

    await store.putTree(REF, srcDir, 'html-report')

    expect(fake.objects.has(`${PREFIX}html-report/index.html`)).toBe(true)
    expect(fake.objects.has(`${PREFIX}html-report/data/app.js`)).toBe(true)
  })

  it('putTree sets a Content-Type derived from the file extension', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), '<html></html>')
    await store.putTree(REF, srcDir, 'html-report')
    const put = fake.sent.find(
      (c): c is PutObjectCommand => c instanceof PutObjectCommand,
    )
    expect(put?.input.ContentType).toMatch(/text\/html/)
  })

  it('putTree is a no-op when the source directory is missing', async () => {
    await store.putTree(REF, path.join(srcDir, 'nope'), 'html-report')
    expect(fake.sent).toHaveLength(0)
  })

  it('openReadStream round-trips an uploaded file', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'round-trip-body')
    await store.putTree(REF, srcDir, 'html-report')
    const body = await streamToString(
      await store.openReadStream(REF, 'html-report/index.html'),
    )
    expect(body).toBe('round-trip-body')
  })

  it('openReadStream rejects for a missing object', async () => {
    await expect(store.openReadStream(REF, 'html-report/missing.html')).rejects.toThrow()
  })

  it('head reports existence + metadata for an uploaded object', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'abcde')
    await store.putTree(REF, srcDir, 'html-report')
    const stat = await store.head(REF, 'html-report/index.html')
    expect(stat.exists).toBe(true)
    expect(stat.size).toBe(5)
    expect(stat.lastModified).toBeInstanceOf(Date)
  })

  it('head returns { exists: false } for a NotFound rather than throwing', async () => {
    const stat = await store.head(REF, 'html-report/absent.html')
    expect(stat).toEqual({ exists: false })
  })

  it('head rethrows a non-404 error', async () => {
    const failing = {
      async send() {
        const e = new Error('AccessDenied') as Error & {
          $metadata: { httpStatusCode: number }
        }
        e.$metadata = { httpStatusCode: 403 }
        throw e
      },
    }
    const s = new S3RunArtifactStore('b', 'us-east-2', failing as unknown as S3Client)
    await expect(s.head(REF, 'html-report/x.html')).rejects.toThrow(/AccessDenied/)
  })

  it('deleteRun lists then deletes every object under the run prefix', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'x')
    await fsp.writeFile(path.join(srcDir, 'results.json'), '{}')
    await store.putTree(REF, srcDir, 'html-report')
    expect(fake.objects.size).toBe(2)

    await store.deleteRun(REF)
    expect(fake.objects.size).toBe(0)
    expect(fake.sent.some((c) => c instanceof ListObjectsV2Command)).toBe(true)
    expect(fake.sent.some((c) => c instanceof DeleteObjectsCommand)).toBe(true)
  })

  it('expires runs itself, so the daily cleanup leaves whole runs alone', () => {
    expect(store.expiresRunsItself).toBe(true)
  })

  it('deleteWorkspace deletes every run of the workspace, not another workspace', async () => {
    const sibling: RunArtifactRef = { ...REF, runId: '00000000-0000-0000-0000-000000000009' }
    const otherWs: RunArtifactRef = { ...REF, workspaceId: '00000000-0000-0000-0000-000000000008' }
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'x')
    await store.putTree(REF, srcDir)
    await store.putTree(sibling, srcDir)
    await store.putTree(otherWs, srcDir)

    await store.deleteWorkspace(REF.orgId, REF.workspaceId)

    expect([...fake.objects.keys()]).toEqual([`runs/${REF.orgId}/${otherWs.workspaceId}/${REF.applicationId}/${REF.variantId}/${REF.runId}/index.html`])
    const list = fake.sent.find((c) => c instanceof ListObjectsV2Command) as ListObjectsV2Command
    expect(list.input.Prefix).toBe(`runs/${REF.orgId}/${REF.workspaceId}/`)
  })

  it('deleteOrg deletes every run of the organization, not another organization', async () => {
    const otherOrg: RunArtifactRef = { ...REF, orgId: '00000000-0000-0000-0000-000000000007' }
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'x')
    await store.putTree(REF, srcDir)
    await store.putTree(otherOrg, srcDir)

    await store.deleteOrg(REF.orgId)

    expect(fake.objects.size).toBe(1)
    expect([...fake.objects.keys()][0]).toContain(otherOrg.orgId)
    const list = fake.sent.find((c) => c instanceof ListObjectsV2Command) as ListObjectsV2Command
    expect(list.input.Prefix).toBe(`runs/${REF.orgId}/`)
  })

  it('deleteRun only touches keys under this run, not a sibling run', async () => {
    const other: RunArtifactRef = { ...REF, runId: '00000000-0000-0000-0000-000000000009' }
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'mine')
    await store.putTree(REF, srcDir, 'html-report')
    await store.putTree(other, srcDir, 'html-report')
    expect(fake.objects.size).toBe(2)

    await store.deleteRun(REF)
    expect(fake.objects.size).toBe(1)
    expect([...fake.objects.keys()][0]).toContain(other.runId)
  })

  it('deleteTraces deletes only the trace keys, keeping the report and siblings', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'report')
    await store.putTree(REF, srcDir, 'html-report')
    await fsp.mkdir(path.join(srcDir, 'traces'))
    await fsp.writeFile(path.join(srcDir, 'traces', 'trace.zip'), 'big')
    await store.putTree(REF, path.join(srcDir, 'traces'), 'traces')
    // The per-test trace Playwright writes beside results: test-results/<slug>/trace.zip
    const slugDir = path.join(srcDir, 'slug')
    await fsp.mkdir(slugDir)
    await fsp.writeFile(path.join(slugDir, 'trace.zip'), 'inline')
    await fsp.writeFile(path.join(slugDir, 'error-context.md'), 'ctx')
    await store.putTree(REF, slugDir, 'test-results/slug')
    const before = fake.objects.size

    await store.deleteTraces(REF)

    // traces/trace.zip + test-results/slug/trace.zip gone; report + context stay.
    expect(fake.objects.has(`${PREFIX}traces/trace.zip`)).toBe(false)
    expect(fake.objects.has(`${PREFIX}test-results/slug/trace.zip`)).toBe(false)
    expect(fake.objects.has(`${PREFIX}html-report/index.html`)).toBe(true)
    expect(fake.objects.has(`${PREFIX}test-results/slug/error-context.md`)).toBe(true)
    // Exactly the two trace objects were removed.
    expect(fake.objects.size).toBe(before - 2)
  })

  it('deleteTraces issues no DeleteObjects call when there are no traces', async () => {
    await fsp.writeFile(path.join(srcDir, 'index.html'), 'report')
    await store.putTree(REF, srcDir, 'html-report')
    fake.sent.length = 0

    await store.deleteTraces(REF)

    expect(fake.sent.some((c) => c instanceof ListObjectsV2Command)).toBe(true)
    expect(fake.sent.some((c) => c instanceof DeleteObjectsCommand)).toBe(false)
    expect(fake.objects.has(`${PREFIX}html-report/index.html`)).toBe(true)
  })

  it('rejects a ref id that is not UUID-shape', async () => {
    const bad: RunArtifactRef = { ...REF, variantId: '../../../etc' }
    await expect(store.head(bad, 'html-report/index.html')).rejects.toThrow(/variantId/)
  })

  it('rejects a relPath with a .. traversal segment', async () => {
    await expect(store.head(REF, 'html-report/../../../etc/passwd')).rejects.toThrow(
      /traversal|relPath/,
    )
  })
})
