/**
 * Tools for the files a run leaves behind: each test's screenshots, trace
 * and video. Kept out of `runs.ts`, which covers a run's results rather
 * than its files.
 *
 * **A screenshot comes back as an image; everything else as a link.** A
 * screenshot is small and an agent can read it. A Playwright trace is a
 * zip that records request headers and what was typed into fields, and a
 * video shows typing too, so neither is ever sent: the agent gets a link
 * that opens the file in the person's browser, where they are signed in.
 * `get_screenshot` sends only image types, so a trace can't come through
 * it under a screenshot's name.
 *
 * A screenshot is the app's screen as the run saw it. A password field
 * shows dots; a page that shows a secret in plain text shows it in the
 * image, just as the report does on screen. No reply's text holds one.
 *
 * **Links use the app's address** (`appUrl`, the install's public
 * address), never the server's own address and never a path on the
 * server's disk. The API reports where Playwright wrote each file; only
 * the part inside the run's folder goes out, as the file's name for
 * `get_screenshot` and in its link.
 *
 * A file is named after its test, and a test's name is free text, so a
 * name can hold something shaped like a secret. Cleaning the link after
 * it is built misses it (`password=x` becomes `password%3Dx`), and
 * cleaning the name first would break the link. So a name is checked as
 * it is: one the cleaner would change is left out, and the file gets the
 * run's report page as its link instead.
 *
 * **Deleted files.** A run's files are deleted after the install's
 * keeping period, and the file route then answers "gone" (410). Both tools
 * say so in plain words.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { FILE_TOO_LARGE } from './apiClient.js'
import type { ToolContext } from './index.js'
import { runId } from './inputs.js'
import { capped, cleanText, compact, imageReply, list, MAX_IMAGE_BYTES, MAX_NAME, obj, refusal, reply, str } from './output.js'

/** The most tests, and files per test, `list_run_files` lists. */
const MAX_TESTS = 200
const MAX_FILES_PER_TEST = 20

/**
 * Whether `get_screenshot` sends the screenshot itself or only its link.
 * The one switch for that choice: with it off, the tool still checks the
 * file is there and answers with the link, and its description says so.
 */
export const SCREENSHOTS_AS_IMAGES = true

/** The image types `get_screenshot` sends. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
/** The file names `get_screenshot` asks for. Checked before anything is
 * downloaded, so a trace or a video is refused for what it is rather
 * than for its size. The type the server sends is checked again. */
const IMAGE_NAME = /\.(png|jpe?g|webp|gif)$/i

const GONE =
  "This run's files have been deleted. OttoTester keeps a run's files for a set number of days, then deletes them."

/**
 * The part of a file's path inside the run's own folder, or null when the
 * path doesn't contain the run id. Every run's files sit under a folder
 * named for it. The server has the same rule (`attachmentRelPath`); this
 * package can't import the server, and the rule is three lines.
 */
export function pathInRun(run: string, filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/')
  const at = normalized.indexOf(run)
  if (at === -1) return null
  const rest = normalized.slice(at + run.length).replace(/^\/+/, '')
  return rest || null
}

/** A file name from `list_run_files`, or why it isn't one. Never a path
 * that leaves the run's folder. */
function fileProblem(file: string): string | null {
  if (file.startsWith('/') || file.includes('\\') || file.includes(':')) return 'Give the file as list_run_files names it.'
  if (file.split('/').some(part => part === '..' || part === '.' || part === '')) return 'Give the file as list_run_files names it.'
  return null
}

/** The API path of one file in a run. */
const filePath = (run: string, file: string) =>
  `/api/runs/${encodeURIComponent(run)}/artifacts/${file.split('/').map(encodeURIComponent).join('/')}`

/** What kind of file an attachment is, in plain words. */
function kindOf(name: string, contentType: string): string {
  if (contentType.startsWith('image/')) return 'screenshot'
  if (contentType.startsWith('video/')) return 'video'
  if (name === 'trace' || contentType === 'application/zip') return 'trace'
  return 'other'
}

/** `screenshotsAsImages` is for tests; the server uses the switch above. */
export function registerRunFileTools(
  server: McpServer,
  ctx: ToolContext,
  screenshotsAsImages: boolean = SCREENSHOTS_AS_IMAGES,
): void {
  const { api, secrets } = ctx
  /** The link that opens a file in the person's browser, or undefined
   * when the server didn't say where its screens are. Only for a name
   * `safeName` passed. */
  const link = (run: string, file: string) => (ctx.appUrl ? new URL(filePath(run, file), ctx.appUrl).toString() : undefined)
  /** The run's report page, for a file whose name can't go out. */
  const reportLink = (run: string) =>
    ctx.appUrl ? new URL(`/api/runs/${encodeURIComponent(run)}/report/index.html`, ctx.appUrl).toString() : undefined
  /** True when cleaning would leave `file` as it is, decoded or not. */
  const safeName = (file: string) => {
    let decoded = file
    try {
      decoded = decodeURIComponent(file)
    } catch {
      return false
    }
    return [file, decoded].every(form => cleanText(form, secrets, form.length + 1) === form)
  }

  server.registerTool(
    'list_run_files',
    {
      title: "List a run's files",
      description:
        "Lists the files each test in a run left behind: screenshots, the Playwright trace and the video, each with " +
        'a link that opens it in the browser. Read a screenshot with get_screenshot. Traces and videos are never ' +
        'sent here, because they can hold typed passwords; open them with their link.',
      inputSchema: { runId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const detail = await api.get(`/api/runs/${encodeURIComponent(args.runId)}/detail`)
      if (!detail.ok) return refusal(detail.message, secrets)
      const withFiles = list(obj(detail.data).tests)
        .map(t => {
          const test = obj(t)
          const files = list(test.attachments)
            .map(a => {
              const attachment = obj(a)
              const file = pathInRun(args.runId, str(attachment.path) ?? '')
              if (!file) return null
              const name = str(attachment.name) ?? ''
              const kind = kindOf(name, str(attachment.contentType) ?? '')
              if (!safeName(file)) {
                return compact({
                  kind,
                  name: cleanText(name, secrets, MAX_NAME),
                  withheld: "Its file name looks like it holds a secret, so it is left out. Open the run's report instead.",
                  link: reportLink(args.runId),
                })
              }
              return compact({ kind, name: cleanText(name, secrets, MAX_NAME), file, link: link(args.runId, file) })
            })
            .filter((f): f is NonNullable<typeof f> => f !== null)
          return { test, files }
        })
        .filter(t => t.files.length > 0)
      if (withFiles.length === 0) return reply({ tests: [] })
      // Ask for the first file, keeping none of it: the file route is the
      // one place that says the run's files were deleted.
      const first = withFiles
        .flatMap(t => t.files)
        .map(f => (f as { file?: string }).file)
        .find((f): f is string => typeof f === 'string')
      if (first) {
        const probe = await api.getFile(filePath(args.runId, first), 0)
        if (!probe.ok && probe.status === 410) return reply({ filesDeleted: true, note: GONE })
      }
      const { shown, notShown } = capped(withFiles, MAX_TESTS)
      return reply(
        compact({
          tests: shown.map(({ test, files }) => {
            const kept = capped(files, MAX_FILES_PER_TEST)
            return compact({
              name: cleanText(test.testName, secrets, MAX_NAME),
              result: str(test.status),
              files: kept.shown,
              filesNotShown: kept.notShown,
            })
          }),
          testsNotShown: notShown,
        }),
      )
    },
  )

  server.registerTool(
    'get_screenshot',
    {
      title: 'Get a screenshot',
      description: screenshotsAsImages
        ? "Sends one of a run's screenshots as an image, such as the one a failed test left. Name it as list_run_files " +
          `does. A screenshot of 1 MB (${MAX_IMAGE_BYTES.toLocaleString('en-US')} bytes) or more is refused with its link instead.`
        : "Gives the link that opens one of a run's screenshots in the person's browser, such as the one a failed test " +
          'left. Name it as list_run_files does. The screenshot itself is not sent.',
      inputSchema: {
        runId,
        file: z.string().min(1).max(MAX_NAME * 2).describe('The file, as list_run_files names it.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const problem = fileProblem(args.file)
      if (problem) return refusal(problem, secrets)
      if (!safeName(args.file)) {
        const report = reportLink(args.runId)
        return refusal(
          `That file name looks like it holds a secret, so it can't be used here.${report ? ` Open the run's report instead: ${report}` : ''}`,
          secrets,
        )
      }
      const notAnImage = !IMAGE_NAME.test(args.file)
      const opens = link(args.runId, args.file)
      const openIt = opens ? ` Open it in the browser: ${opens}` : ''
      if (notAnImage) return refusal(`That file isn't a screenshot.${openIt}`, secrets)
      if (!screenshotsAsImages) {
        // Ask for the file, keeping none of it, so a deleted or missing
        // one is still reported rather than handed out as a dead link.
        const probe = await api.getFile(filePath(args.runId, args.file), 0)
        if (!probe.ok && probe.status === 410) return refusal(GONE, secrets)
        if (!probe.ok && probe.status !== FILE_TOO_LARGE) return refusal(probe.message, secrets)
        return reply(compact({ link: opens, note: 'Screenshots open in the browser, where the person is signed in.' }))
      }
      const res = await api.getFile(filePath(args.runId, args.file), MAX_IMAGE_BYTES - 1)
      if (!res.ok) {
        if (res.status === 410) return refusal(GONE, secrets)
        if (res.status === FILE_TOO_LARGE) return refusal(`That screenshot is 1 MB or more, too large to send.${openIt}`, secrets)
        return refusal(res.message, secrets)
      }
      if (!IMAGE_TYPES.has(res.contentType)) return refusal(`That file isn't a screenshot.${openIt}`, secrets)
      return imageReply(res.bytes, res.contentType, `Screenshot ${args.file} from run ${args.runId}.${openIt}`, secrets)
    },
  )
}
