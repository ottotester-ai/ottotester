/**
 * The run-file tools, against a fake API: a screenshot comes back as an
 * image only when it is small and an image, every link starts with the
 * app's address and holds no path on the server's disk, and deleted files
 * are reported in plain words.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { createApiClient } from '../apiClient.js'
import { API, fakeApi, TOKEN } from './fakeApi.js'
import { pathInRun, registerRunFileTools, SCREENSHOTS_AS_IMAGES } from '../runFiles.js'

const APP = 'https://app.example.com'
const { routes, sent, call, reset, fetchImpl } = fakeApi({ appUrl: APP })
beforeEach(reset)

const RUN = '3b7c2a10-0000-4000-8000-000000000001'
const DISK = `/srv/ottotester/state/repos/app/runs/v1/${RUN}`
const SHOT = 'test-results/checkout-chromium/test-failed-1.png'
const FILES = `/api/runs/${RUN}/artifacts`

const detail = () => ({
  runId: RUN,
  tests: [
    {
      testName: 'Checkout',
      status: 'failed',
      attachments: [
        { name: 'screenshot', path: `${DISK}/${SHOT}`, contentType: 'image/png' },
        { name: 'trace', path: `${DISK}/test-results/checkout-chromium/trace.zip`, contentType: 'application/zip' },
        { name: 'video', path: `${DISK}/test-results/checkout-chromium/video.webm`, contentType: 'video/webm' },
        { name: 'elsewhere', path: '/tmp/unrelated/file.png', contentType: 'image/png' },
      ],
    },
    { testName: 'Sign in', status: 'passed', attachments: [] },
  ],
})

const png = (size: number) => {
  const bytes = new Uint8Array(size)
  bytes.set([0x89, 0x50, 0x4e, 0x47])
  return bytes
}

describe('pathInRun', () => {
  it("keeps the part of a path inside the run's folder, on either kind of separator", () => {
    expect(pathInRun(RUN, `${DISK}/${SHOT}`)).toBe(SHOT)
    expect(pathInRun(RUN, `C:\\state\\runs\\${RUN}\\test-results\\a.png`)).toBe('test-results/a.png')
    expect(pathInRun(RUN, '/tmp/other/a.png')).toBeNull()
  })
})

describe('list_run_files', () => {
  it("lists each test's files with a link on the app's address, and no path on the server's disk", async () => {
    routes[`GET /api/runs/${RUN}/detail`] = () => ({ body: detail() })
    routes[`GET ${FILES}/${SHOT}`] = () => ({ bytes: png(100), contentType: 'image/png' })
    const { data, text } = await call('list_run_files', { runId: RUN })
    expect(data.tests).toHaveLength(1)
    expect(data.tests[0].name).toBe('Checkout')
    expect(data.tests[0].files.map((f: { kind: string }) => f.kind)).toEqual(['screenshot', 'trace', 'video'])
    for (const f of data.tests[0].files as Array<{ link: string }>) expect(f.link.startsWith(`${APP}/api/runs/${RUN}/artifacts/`)).toBe(true)
    expect(data.tests[0].files[0]).toMatchObject({ file: SHOT, link: `${APP}${FILES}/${SHOT}` })
    expect(text).not.toContain('/srv/')
    expect(text).not.toContain('/tmp/')
    expect(text).not.toContain('127.0.0.1')
  })

  it("withholds a file whose name looks like it holds a secret, in its name and in its link", async () => {
    routes[`GET /api/runs/${RUN}/detail`] = () => ({
      body: { tests: [{ testName: 'Login', status: 'failed', attachments: [
        { name: 'screenshot', path: `${DISK}/test-results/password=hunter2/test-failed-1.png`, contentType: 'image/png' },
      ] }] },
    })
    const { data, text } = await call('list_run_files', { runId: RUN })
    expect(text).not.toContain('hunter2')
    const [file] = data.tests[0].files
    expect(file).not.toHaveProperty('file')
    expect(file.link).toBe(`${APP}/api/runs/${RUN}/report/index.html`)
    expect(file.withheld).toMatch(/looks like it holds a secret/)
    // No file was safe to ask for, so none was asked for.
    expect(sent).toHaveLength(1)
  })

  it('says the files are gone when the run is past the keeping period', async () => {
    routes[`GET /api/runs/${RUN}/detail`] = () => ({ body: detail() })
    routes[`GET ${FILES}/${SHOT}`] = () => ({ status: 410, body: { error: 'Run files deleted', ageDays: 40 } })
    const { data } = await call('list_run_files', { runId: RUN })
    expect(data).toEqual({ filesDeleted: true, note: expect.stringMatching(/have been deleted/) })
  })

  it('lists nothing for a run whose tests left no files, without asking for one', async () => {
    routes[`GET /api/runs/${RUN}/detail`] = () => ({ body: { tests: [{ testName: 'Sign in', status: 'passed', attachments: [] }] } })
    expect((await call('list_run_files', { runId: RUN })).data).toEqual({ tests: [] })
    expect(sent).toHaveLength(1)
  })

  it("passes on the API's refusal for a run in another workspace", async () => {
    routes[`GET /api/runs/${RUN}/detail`] = () => ({ status: 403, body: { error: 'API token is not scoped to this workspace' } })
    const { isError, text } = await call('list_run_files', { runId: RUN })
    expect(isError).toBe(true)
    expect(text).toBe('API token is not scoped to this workspace')
  })
})

describe('get_screenshot', () => {
  it('sends a screenshot under 1 MB as an image', async () => {
    routes[`GET ${FILES}/${SHOT}`] = () => ({ bytes: png(999_999), contentType: 'image/png' })
    const { isError, content } = await call('get_screenshot', { runId: RUN, file: SHOT })
    expect(isError).toBe(false)
    const image = content.find(c => c.type === 'image')!
    expect(image.mimeType).toBe('image/png')
    expect(Buffer.from(image.data!, 'base64').byteLength).toBe(999_999)
  })

  it('refuses one of 1 MB or more with its link, whether the size is stated or only streamed', async () => {
    for (const noLength of [false, true]) {
      routes[`GET ${FILES}/${SHOT}`] = () => ({ bytes: png(1_000_000), contentType: 'image/png', noLength })
      const { isError, text, content } = await call('get_screenshot', { runId: RUN, file: SHOT })
      expect(isError).toBe(true)
      expect(text).toBe(`That screenshot is 1 MB or more, too large to send. Open it in the browser: ${APP}${FILES}/${SHOT}`)
      expect(content.some(c => c.type === 'image')).toBe(false)
    }
  })

  it('never sends a trace or a video, only its link, and asks for neither', async () => {
    for (const file of ['test-results/checkout-chromium/trace.zip', 'test-results/checkout-chromium/video.webm']) {
      const { isError, text, content } = await call('get_screenshot', { runId: RUN, file })
      expect(isError).toBe(true)
      expect(text).toBe(`That file isn't a screenshot. Open it in the browser: ${APP}${FILES}/${file}`)
      expect(content.some(c => c.type === 'image')).toBe(false)
    }
    expect(sent).toHaveLength(0)
  })

  it('refuses a file named as an image whose type is not one', async () => {
    routes[`GET ${FILES}/test-results/x/odd.png`] = () => ({ bytes: new Uint8Array([0x50, 0x4b, 3, 4]), contentType: 'application/zip' })
    const { isError, text } = await call('get_screenshot', { runId: RUN, file: 'test-results/x/odd.png' })
    expect(isError).toBe(true)
    expect(text).toMatch(/isn't a screenshot/)
  })

  it('says the files are gone, in plain words', async () => {
    routes[`GET ${FILES}/${SHOT}`] = () => ({ status: 410, body: { error: 'Run files deleted', ageDays: 40 } })
    const { isError, text } = await call('get_screenshot', { runId: RUN, file: SHOT })
    expect(isError).toBe(true)
    expect(text).toMatch(/files have been deleted/)
    expect(text).not.toMatch(/410|Run files deleted/)
  })

  it.each([['test-results/password=hunter2/a.png'], ['test-results/password%3Dhunter2/a.png']])(
    'refuses the name %s, without sending it back or calling the API',
    async file => {
      const { isError, text } = await call('get_screenshot', { runId: RUN, file })
      expect(isError).toBe(true)
      expect(text).not.toMatch(/hunter2/)
      expect(text).toMatch(/report\/index\.html/)
      expect(sent).toHaveLength(0)
    },
  )

  it('sends images, as the switch is set today', () => {
    expect(SCREENSHOTS_AS_IMAGES).toBe(true)
  })

  it.each([['../../admin/users'], ['/etc/passwd'], ['C:\\state\\a.png'], ['test-results//a.png']])(
    'refuses %s without calling the API',
    async file => {
      expect((await call('get_screenshot', { runId: RUN, file })).isError).toBe(true)
      expect(sent).toHaveLength(0)
    },
  )
})

describe('get_screenshot with the switch set to links only', () => {
  async function linkOnly() {
    const server = new McpServer({ name: 'test', version: '1' })
    const api = createApiClient({ token: TOKEN, baseUrl: API, fetchImpl })
    registerRunFileTools(server, { api, secrets: [TOKEN], appUrl: APP }, false)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(clientSide)
    return client
  }

  it('answers with the link and no image, and says so in its description', async () => {
    routes[`GET ${FILES}/${SHOT}`] = () => ({ bytes: png(100), contentType: 'image/png' })
    const client = await linkOnly()
    const { tools } = await client.listTools()
    expect(tools.find(t => t.name === 'get_screenshot')!.description).toMatch(/is not sent/)
    const result = (await client.callTool({ name: 'get_screenshot', arguments: { runId: RUN, file: SHOT } })) as {
      content: Array<{ type: string; text?: string }>
    }
    expect(result.content.map(c => c.type)).toEqual(['text'])
    expect(JSON.parse(result.content[0]!.text!).link).toBe(`${APP}${FILES}/${SHOT}`)
  })

  it('still says the files are gone', async () => {
    routes[`GET ${FILES}/${SHOT}`] = () => ({ status: 410, body: { error: 'Run files deleted' } })
    const client = await linkOnly()
    const result = (await client.callTool({ name: 'get_screenshot', arguments: { runId: RUN, file: SHOT } })) as {
      isError?: boolean
      content: Array<{ text?: string }>
    }
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/have been deleted/)
  })
})
