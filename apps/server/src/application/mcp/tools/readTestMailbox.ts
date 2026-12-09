/**
 * `read_test_mailbox` — lets the planner, generator and healer read an
 * email from the workspace's test mailbox while they explore an app or fix
 * a test, so a flow that sends an email can be followed to its end.
 *
 * Every read goes through `findEmail` (`application/mailboxes`), the one
 * way mail is read: it picks the email, checks its attachments for viruses
 * and marks it read. This file only waits for one, keeps the list of
 * emails this agent run was already given, and words the answer for the
 * model. The workspace and the earliest arrival time come from the agent's
 * own run, never from the model.
 *
 * Custom (non-MCP-server) tool dispatched in-process by each agent's
 * `additionalToolHandler`, like `make_sample_file` beside it.
 *
 * **What is kept.** The answer holds the email's text, links and code, for
 * the model, as a page snapshot holds page text. The agent runner leaves
 * the answer out of the debug file and the run log (its
 * `unloggedToolResults` option), and this handler logs only whether an
 * email was found.
 */
import { findEmail, type FoundEmail } from '@server/application/mailboxes/index.js'
import { EMAIL_CLOCK_ALLOWANCE_MS } from '@server/infrastructure/playwright/emailWait.js'

export const READ_TEST_MAILBOX_TOOL = 'read_test_mailbox'

/** How long one call keeps looking for an email. */
export const READ_TEST_MAILBOX_WAIT_MS = 30_000
/** How often it looks while waiting. */
const ASK_EVERY_MS = 3_000
/** How often it checks whether the agent was stopped. */
const CANCEL_CHECK_MS = 500
/** The most text the answer carries, so one long email can't fill the
 * agent's context. */
const MAX_TEXT_CHARS = 6_000
/** The most links the answer lists. */
const MAX_LINKS = 30

const DESCRIPTION =
  'Read the next email sent to an address in the workspace\'s test mailbox. ' +
  'Use it right after the app says it sent an email, such as a password reset link, ' +
  'a sign-up confirmation or a one-time code, to see what the email says and follow ' +
  'its link or type its code. Pass the exact address you typed into the app, +tag ' +
  'included. It waits up to 30 seconds and returns the sender, subject, text, links, ' +
  'code and attachment names. Each call returns the next email to that address. ' +
  'Never invent an email: if this tool says no mailbox is connected or no email ' +
  'arrived, report that the email step could not be checked. A test you write reads ' +
  'the email with waitForEmail, never with this tool.'

/** Legacy OpenAI `ChatCompletionTool` shape, for `AgentRunner`, like the
 * other in-process tools. */
export function getReadTestMailboxTool() {
  return {
    type: 'function' as const,
    function: {
      name: READ_TEST_MAILBOX_TOOL,
      description: DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: 'The address the email was sent to, exactly as typed into the app, such as casey+a1f3@yourco.com.',
          },
          subject: {
            type: 'string',
            description: 'Optional. Only an email whose subject contains this text counts, such as "Reset your password".',
          },
        },
        required: ['to'],
      },
    },
  }
}

/** What a call needs from the agent's own run. */
export interface MailboxToolContext {
  workspaceId: string
  /** The earliest arrival time that counts: when the agent started, or,
   * for the healer, when the failed test started. */
  since: Date
  /** Emails already given in this agent run, by address in lower case, so
   * each is given once. The caller keeps one map per run. */
  given: Map<string, string[]>
  log?: (level: 'info' | 'debug', msg: string, details?: string) => void
  isCancelled?: () => boolean
  /** Shorter waits, for tests. */
  waitMs?: number
  askEveryMs?: number
}

/** The earliest arrival time that counts for a reader that started at
 * `start`: a little earlier, for a mail server whose clock is slightly
 * behind, by the same allowance the test helper uses. */
export function mailboxSince(start: Date | number): Date {
  return new Date(new Date(start).getTime() - EMAIL_CLOCK_ALLOWANCE_MS)
}

/** The tool for one agent run: its schema, and a handler that remembers
 * which emails this run was already given, so each agent gets the same
 * rules without keeping its own list. */
export function mailboxToolForRun(ctx: Omit<MailboxToolContext, 'given'>): {
  tool: ReturnType<typeof getReadTestMailboxTool>
  handle: (args: Record<string, unknown>) => Promise<string>
} {
  const given = new Map<string, string[]>()
  return {
    tool: getReadTestMailboxTool(),
    handle: (args) => handleReadTestMailbox(args, { ...ctx, given }),
  }
}

/** The answer the model reads for an email. */
function describe(to: string, email: FoundEmail): string {
  const links = email.links.slice(0, MAX_LINKS)
  const text = email.text.length > MAX_TEXT_CHARS ? email.text.slice(0, MAX_TEXT_CHARS) + '\n[the rest of the text is cut off]' : email.text
  return [
    `Email to ${to}`,
    `From: ${email.from || 'unknown'}`,
    `Subject: ${email.subject}`,
    `Received: ${email.receivedAt.toISOString()}`,
    `One-time code: ${email.code ?? 'none found'}`,
    links.length > 0
      ? `Links:\n${links.map((l, i) => `${i + 1}. ${l}`).join('\n')}${email.links.length > MAX_LINKS ? `\n(${email.links.length - MAX_LINKS} more not listed)` : ''}`
      : 'Links: none',
    email.attachments.length > 0
      ? `Attachments: ${email.attachments.map((a) => `${a.name} (${a.contentType})`).join(', ')}`
      : 'Attachments: none',
    `Text:\n${text}`,
  ].join('\n')
}

/**
 * Wait for the next email to `args.to` and describe it for the model, or
 * say why there is none. Never throws for a mailbox problem: the model
 * reads the reason and reports it.
 */
export async function handleReadTestMailbox(args: Record<string, unknown>, ctx: MailboxToolContext): Promise<string> {
  const to = typeof args?.to === 'string' ? args.to.trim() : ''
  if (to === '') return 'Error: pass the address the email was sent to, as typed into the app, in `to`.'
  const subject = typeof args.subject === 'string' && args.subject.trim() !== '' ? args.subject : undefined
  const key = to.toLowerCase()
  const skip = ctx.given.get(key) ?? []
  const waitMs = ctx.waitMs ?? READ_TEST_MAILBOX_WAIT_MS
  const askEveryMs = ctx.askEveryMs ?? ASK_EVERY_MS
  const lookingFor = `email to ${to}${subject ? ` with "${subject}" in its subject` : ''}`

  // One deadline for the whole call. When it passes, or the agent is
  // stopped, the look in flight is told to stop (`findEmail` then stops
  // reading the mailbox and marks nothing read) and the call answers at
  // once, without waiting for that look to finish.
  const stop = new AbortController()
  const stopped = new Promise<'stopped'>((settle) => stop.signal.addEventListener('abort', () => settle('stopped'), { once: true }))
  const deadlineTimer = setTimeout(() => stop.abort(), waitMs)
  const cancelCheck = ctx.isCancelled ? setInterval(() => { if (ctx.isCancelled?.()) stop.abort() }, CANCEL_CHECK_MS) : undefined

  let trouble: string | null = null
  try {
    while (!stop.signal.aborted && !ctx.isCancelled?.()) {
      const looking = findEmail(ctx.workspaceId, { to, ...(subject ? { subject } : {}), since: ctx.since, skip, signal: stop.signal })
      // A look cut off below may still fail later; nobody is waiting for it.
      looking.catch(() => undefined)
      const outcome = await Promise.race([looking, stopped])
      // Cut off by the deadline or a stop, the look says nothing about the
      // mailbox, so the last answer stands.
      if (outcome === 'stopped') break
      switch (outcome.status) {
        case 'found':
          ctx.given.set(key, [...skip, outcome.email.id])
          ctx.log?.('debug', 'read_test_mailbox: found the email')
          return describe(to, outcome.email)
        case 'no-mailbox':
          ctx.log?.('debug', 'read_test_mailbox: no test mailbox is connected')
          return `${outcome.message} Report that this email step can't be checked because no test mailbox is connected. Never make up what the email says.`
        case 'wrong-address':
        case 'too-large':
        case 'attachment-refused':
          ctx.log?.('debug', `read_test_mailbox: refused (${outcome.status})`)
          return outcome.message
        case 'unreadable':
          ctx.log?.('debug', `read_test_mailbox: the mailbox couldn't be read`, String(outcome.reason))
          if (!outcome.retry) return `The test mailbox couldn't be read: ${outcome.message}`
          trouble = outcome.message
          break
        case 'none':
          trouble = null
          break
      }
      let pause: NodeJS.Timeout | undefined
      await Promise.race([new Promise((settle) => { pause = setTimeout(settle, askEveryMs) }), stopped])
      clearTimeout(pause)
    }
  } finally {
    clearTimeout(deadlineTimer)
    clearInterval(cancelCheck)
    // Stops a look still in flight when the call answered for another reason.
    stop.abort()
  }

  ctx.log?.('debug', 'read_test_mailbox: no email yet')
  const seconds = Math.round(waitMs / 1000)
  if (trouble !== null) return `The test mailbox couldn't be read in ${seconds} seconds: ${trouble}`
  return `No ${lookingFor} arrived in the ${seconds} seconds this tool waited. ` +
    'If the app said it sent one, check the address you typed, then call this tool again once more. ' +
    'If still nothing arrives, report that the email step could not be checked. Never make up what the email says.'
}
