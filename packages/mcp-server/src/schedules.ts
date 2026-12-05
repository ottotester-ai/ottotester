/**
 * Tools for scheduled runs: run a suite, or chosen tests, on a variant at
 * set times.
 *
 * Each schedule owns a run setup on the scheduled list, made for it, as the
 * screen does it: editing a hand-started setup must never change what runs
 * overnight. So `create_schedule` makes that setup, then the schedule, and
 * deletes the setup again if the schedule is refused; `delete_schedule`
 * deletes it too when no other schedule uses it. The screen's own order is
 * in the frontend (`createSuiteSchedule`, and the delete on the Results
 * page), which this package can't import.
 *
 * Pausing and resuming go through the route that sets the state, so a
 * repeated call leaves the same state. The flip route the screen uses would
 * resume a schedule an agent paused twice.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { variantInWorkspace } from './apps.js'
import { variantId, workspaceId, ws } from './inputs.js'
import { capped, cleanText, compact, list, MAX_NAME, num, obj, refusal, reply, str, when } from './output.js'
import { createReplaySetup } from './runs.js'
import { suiteId, testIds, testSelection } from './suites.js'

/** The most schedules one reply lists. */
const MAX_SCHEDULES = 200

const scheduleId = z.string().min(1).describe('The schedule id, from list_schedules.')

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'A date as YYYY-MM-DD.')

const timetable = {
  frequency: z
    .enum(['once', 'daily', 'weekly', 'cron'])
    .describe(
      'How the screen shows it. The cron expression decides when it runs either way; "once" also pauses itself after it runs.',
    ),
  cron: z
    .string()
    .min(1)
    .max(200)
    .describe('When it runs, as a five-field cron expression: "0 2 * * *" is 2 AM every day, "30 6 * * 1-5" is 6:30 AM on weekdays.'),
  timezone: z
    .string()
    .min(1)
    .max(100)
    .describe('The time zone the cron expression is read in, such as "Europe/London". Left out, it is America/New_York.'),
  startDate: date.describe('The first day it may run, as YYYY-MM-DD. Left out, today.'),
  endDate: date.describe('The last day it may run, as YYYY-MM-DD. Left out, no end.'),
  daysOfWeek: z
    .array(z.number().int().min(0).max(6))
    .max(7)
    .describe('For "weekly": the days it runs, 0 for Sunday to 6 for Saturday, so the screen shows them. The cron expression must say the same.'),
}

const schedules = (workspace: string, schedule?: string) =>
  `${ws(workspace)}/scheduled-runs${schedule ? `/${encodeURIComponent(schedule)}` : ''}`
const replaySetup = (workspace: string, setup: string) =>
  `${ws(workspace)}/replay-templates/${encodeURIComponent(setup)}`

/** The fields of a schedule that go out. */
function scheduleSummary(raw: unknown, secrets: readonly string[]) {
  const s = obj(raw)
  const active = s.status === 'active'
  const days = list(s.daysOfWeek).filter((d): d is number => num(d) !== undefined)
  return compact({
    id: str(s._id),
    name: cleanText(s.templateName, secrets, MAX_NAME),
    variantId: str(s.variantId),
    runSetupId: str(s.templateId),
    state: str(s.status),
    frequency: str(s.frequency),
    cron: str(s.cronExpression),
    timezone: str(s.timezone),
    daysOfWeek: days.length > 0 ? days : undefined,
    startDate: when(s.startDate),
    endDate: when(s.endDate),
    // A paused schedule may still hold its old next firing; it doesn't run.
    nextRunAt: active ? when(s.nextRunAt) : undefined,
    lastRunAt: when(s.lastRunAt),
    lastRunId: str(s.lastRunId),
  })
}

/** The time zone a schedule gets when none is given, the one the screen
 * and the schedule's stored default use. Sent explicitly: the server works
 * out the first firing before the stored default applies, so leaving it
 * out would time that firing in the server's own zone. */
const DEFAULT_TIMEZONE = 'America/New_York'

/** Today, as the schedule routes take a date. */
function today(): string {
  return new Date().toISOString().slice(0, 10)
}

export function registerScheduleTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  /** Every schedule in the workspace. There is no route for one, so the
   * update and delete tools find theirs in this list. */
  async function allSchedules(workspace: string) {
    const res = await api.get<unknown[]>(schedules(workspace))
    return res.ok ? { ok: true as const, all: list(res.data).map(obj) } : res
  }

  server.registerTool(
    'list_schedules',
    {
      title: 'List schedules',
      description:
        'Lists the scheduled runs in a workspace: what each runs (its run setup), when, and whether it is active or paused.',
      inputSchema: {
        workspaceId,
        variantId: variantId.optional().describe('Only schedules on this variant, from list_variants.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get<unknown[]>(schedules(args.workspaceId), { variantId: args.variantId })
      if (!res.ok) return refusal(res.message, secrets)
      const { shown, notShown } = capped(list(res.data), MAX_SCHEDULES)
      return reply(compact({ schedules: shown.map(s => scheduleSummary(s, secrets)), schedulesNotShown: notShown }))
    },
  )

  server.registerTool(
    'create_schedule',
    {
      title: 'Schedule a suite',
      description:
        'Runs a suite, or chosen tests, on a variant at set times, such as nightly on staging. Makes the schedule its own ' +
        "run setup with the screen's default settings, then the schedule, which starts active. With those settings a " +
        "run doesn't repair failing tests, so it spends no AI credits; a person can change that on the screen.",
      inputSchema: {
        workspaceId,
        variantId,
        name: z.string().min(1).max(MAX_NAME).describe('What the schedule is called, such as "Nightly checkout".'),
        suiteId: suiteId.optional().describe('Run this suite, from list_suites. It must be on this variant.'),
        testIds: testIds.optional(),
        frequency: timetable.frequency,
        cron: timetable.cron,
        timezone: timetable.timezone.optional(),
        startDate: timetable.startDate.optional(),
        endDate: timetable.endDate.optional(),
        daysOfWeek: timetable.daysOfWeek.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async args => {
      const variant = await variantInWorkspace(api, args.workspaceId, args.variantId)
      if (!variant.ok) return refusal(variant.message, secrets)
      const selection = await testSelection(
        api,
        args.workspaceId,
        { id: args.variantId, appId: variant.appId },
        { suiteId: args.suiteId, testIds: args.testIds },
      )
      if (!selection.ok) return refusal(selection.message, secrets)

      const setup = await createReplaySetup(api, args.workspaceId, {
        variantId: args.variantId,
        appId: variant.appId,
        name: args.name,
        list: 'scheduled',
        selection: selection.fields,
      })
      if (!setup.ok) return refusal(setup.message, secrets)
      const setupId = str(obj(setup.data)._id)
      if (!setupId) return refusal('OttoTester saved the run setup but did not say its id.', secrets)

      const created = await api.post(
        schedules(args.workspaceId),
        compact({
          variantId: args.variantId,
          templateId: setupId,
          templateName: args.name,
          frequency: args.frequency,
          cronExpression: args.cron,
          timezone: args.timezone ?? DEFAULT_TIMEZONE,
          startDate: args.startDate ?? today(),
          endDate: args.endDate,
          daysOfWeek: args.daysOfWeek,
        }),
      )
      if (!created.ok) {
        // A setup no schedule points at never runs, so a failed delete is
        // harmless; the screen does the same.
        await api.delete(replaySetup(args.workspaceId, setupId))
        return refusal(created.message, secrets)
      }
      return reply(scheduleSummary(created.data, secrets))
    },
  )

  server.registerTool(
    'update_schedule',
    {
      title: 'Change a schedule',
      description:
        'Changes when a schedule runs, or what it runs: a suite or chosen tests on the same variant. Only what you give ' +
        'changes. To pause or resume it, use pause_schedule or resume_schedule.',
      inputSchema: {
        workspaceId,
        scheduleId,
        name: z.string().min(1).max(MAX_NAME).optional().describe('A new name.'),
        suiteId: suiteId.optional().describe('Run this suite instead, from list_suites, on the same variant.'),
        testIds: testIds.optional(),
        frequency: timetable.frequency.optional(),
        cron: timetable.cron.optional(),
        timezone: timetable.timezone.optional(),
        startDate: timetable.startDate.optional(),
        endDate: timetable.endDate.optional(),
        daysOfWeek: timetable.daysOfWeek.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      const found = await allSchedules(args.workspaceId)
      if (!found.ok) return refusal(found.message, secrets)
      const schedule = found.all.find(s => str(s._id) === args.scheduleId)
      if (!schedule) return refusal('This workspace has no schedule with that id. Use list_schedules.', secrets)
      const setupId = str(schedule.templateId)
      const scheduleVariant = str(schedule.variantId)

      // What it runs, and its name, live on the schedule's own run setup.
      // Everything is checked before anything is saved.
      const picks = args.suiteId !== undefined || args.testIds !== undefined
      const setupChange: Record<string, unknown> = compact({ name: args.name })
      if (picks) {
        if (!setupId || !scheduleVariant) return refusal('This schedule has no run setup to change.', secrets)
        const variant = await variantInWorkspace(api, args.workspaceId, scheduleVariant)
        if (!variant.ok) return refusal(variant.message, secrets)
        const checked = await testSelection(
          api,
          args.workspaceId,
          { id: scheduleVariant, appId: variant.appId },
          { suiteId: args.suiteId, testIds: args.testIds },
        )
        if (!checked.ok) return refusal(checked.message, secrets)
        Object.assign(setupChange, checked.fields)
      }
      const timing = compact({
        templateName: args.name,
        frequency: args.frequency,
        cronExpression: args.cron,
        timezone: args.timezone,
        startDate: args.startDate,
        endDate: args.endDate,
        daysOfWeek: args.daysOfWeek,
      })
      if (Object.keys(setupChange).length === 0 && Object.keys(timing).length === 0) {
        return refusal('Give something to change: a name, a suite or tests, or when it runs.', secrets)
      }

      // The timetable first: the API refuses a cron expression or time zone
      // that doesn't parse, and then nothing has changed. If the run setup
      // is refused after that, the timetable is put back as it was, so the
      // edit lands whole or not at all.
      let latest: unknown = schedule
      if (Object.keys(timing).length > 0) {
        const updated = await api.put(schedules(args.workspaceId, args.scheduleId), timing)
        if (!updated.ok) return refusal(updated.message, secrets)
        latest = updated.data
      }
      if (Object.keys(setupChange).length > 0 && setupId) {
        const setup = await api.put(replaySetup(args.workspaceId, setupId), setupChange)
        if (!setup.ok) {
          if (Object.keys(timing).length === 0) return refusal(setup.message, secrets)
          const previous = Object.fromEntries(
            Object.keys(timing).map(key => [key, schedule[key] ?? (key === 'daysOfWeek' ? [] : null)]),
          )
          const restored = await api.put(schedules(args.workspaceId, args.scheduleId), previous)
          return refusal(
            restored.ok
              ? `${setup.message} Nothing was changed.`
              : `${setup.message} The new timetable was saved but what it runs was not, and putting the old timetable back failed too. Check it with list_schedules.`,
            secrets,
          )
        }
      }
      return reply(scheduleSummary(latest, secrets))
    },
  )

  for (const [name, status, title, description] of [
    [
      'pause_schedule',
      'paused',
      'Pause a schedule',
      'Pauses a schedule: it starts no run until resume_schedule. Pausing a paused schedule leaves it paused.',
    ],
    [
      'resume_schedule',
      'active',
      'Resume a schedule',
      'Resumes a paused schedule from its next due time. Resuming an active schedule leaves it active.',
    ],
  ] as const) {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: { workspaceId, scheduleId },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async args => {
        const res = await api.patch(`${schedules(args.workspaceId, args.scheduleId)}/status`, { status })
        if (!res.ok) return refusal(res.message, secrets)
        return reply(scheduleSummary(res.data, secrets))
      },
    )
  }

  server.registerTool(
    'delete_schedule',
    {
      title: 'Delete a schedule',
      description:
        'Deletes a schedule for good, with its own run setup. It cannot be undone, so confirm with the person first. ' +
        'To stop it for a while instead, use pause_schedule.',
      inputSchema: { workspaceId, scheduleId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      const found = await allSchedules(args.workspaceId)
      if (!found.ok) return refusal(found.message, secrets)
      const schedule = found.all.find(s => str(s._id) === args.scheduleId)
      if (!schedule) return refusal('This workspace has no schedule with that id. Use list_schedules.', secrets)
      const res = await api.delete(schedules(args.workspaceId, args.scheduleId))
      if (!res.ok) return refusal(res.message, secrets)
      // Its own run setup goes too, unless another schedule uses it, checked
      // against the list as it is after the delete, not the one read
      // before it. Kept when that can't be read: a setup nothing points at
      // never runs, but deleting one a schedule uses would break it.
      const setupId = str(schedule.templateId)
      const after = setupId ? await allSchedules(args.workspaceId) : undefined
      const shared = !after?.ok || after.all.some(s => str(s.templateId) === setupId)
      const setupDeleted = setupId && !shared ? (await api.delete(replaySetup(args.workspaceId, setupId))).ok : false
      return reply(compact({ deleted: true, scheduleId: args.scheduleId, runSetupDeleted: setupDeleted }))
    },
  )
}
