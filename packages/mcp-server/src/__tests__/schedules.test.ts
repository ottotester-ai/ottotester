/**
 * The schedule tools: each schedule gets its own run setup on the
 * scheduled list, pausing and resuming set the state, and a delete takes
 * the schedule's own setup with it.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { APP, fakeApi, seedVariant, VARIANT, WORKSPACE } from './fakeApi.js'

const { routes, sent, call, reset } = fakeApi()
const base = `/api/workspaces/${WORKSPACE}`
const writes = () => sent.filter(s => s.method !== 'GET').map(s => `${s.method} ${s.path}`)

const suite = { _id: 'suite-1', applicationId: APP, variantId: VARIANT, name: 'Checkout' }
const nightly = {
  workspaceId: WORKSPACE,
  variantId: VARIANT,
  name: 'Nightly checkout',
  suiteId: 'suite-1',
  frequency: 'daily',
  cron: '0 2 * * *',
  timezone: 'UTC',
  startDate: '2026-11-15',
}

beforeEach(() => {
  reset()
  seedVariant(routes)
  routes[`GET ${base}/test-suites/suite-1`] = () => ({ body: suite })
  routes[`POST ${base}/replay-templates`] = s => ({ status: 201, body: { _id: 'rs-own', ...(s.body as object) } })
  routes[`DELETE ${base}/replay-templates/rs-own`] = () => ({ body: { success: true } })
})

describe('create_schedule', () => {
  it("makes the schedule's own scheduled setup for the suite, then an active schedule using it", async () => {
    routes[`POST ${base}/scheduled-runs`] = s => ({
      status: 201,
      body: { _id: 'sch-1', status: 'active', nextRunAt: '2026-11-16T02:00:00.000Z', ...(s.body as object) },
    })
    const { isError, data } = await call('create_schedule', nightly)
    expect(isError).toBe(false)
    expect(writes()).toEqual([`POST ${base}/replay-templates`, `POST ${base}/scheduled-runs`])
    expect(sent.find(s => s.path === `${base}/replay-templates`)?.body).toEqual({
      variantId: VARIANT,
      applicationId: APP,
      name: 'Nightly checkout',
      pool: 'scheduler',
      suiteId: 'suite-1',
      testCaseIds: [],
    })
    expect(sent.find(s => s.path === `${base}/scheduled-runs`)?.body).toEqual({
      variantId: VARIANT,
      templateId: 'rs-own',
      templateName: 'Nightly checkout',
      frequency: 'daily',
      cronExpression: '0 2 * * *',
      timezone: 'UTC',
      startDate: '2026-11-15',
    })
    expect(data).toMatchObject({ id: 'sch-1', state: 'active', runSetupId: 'rs-own', cron: '0 2 * * *' })
  })

  it('deletes its setup again when the schedule is refused, and passes on why', async () => {
    const why = 'The schedule is not valid: the cron expression "61 * * * *" doesn\'t parse.'
    routes[`POST ${base}/scheduled-runs`] = () => ({ status: 400, body: { error: why } })
    const { isError, text } = await call('create_schedule', { ...nightly, cron: '61 * * * *' })
    expect(isError).toBe(true)
    expect(text).toBe(why)
    expect(writes()).toEqual([
      `POST ${base}/replay-templates`,
      `POST ${base}/scheduled-runs`,
      `DELETE ${base}/replay-templates/rs-own`,
    ])
  })

  it('sends the default time zone when none is given, so the first run is timed in it', async () => {
    routes[`POST ${base}/scheduled-runs`] = s => ({ status: 201, body: { _id: 'sch-2', status: 'active', ...(s.body as object) } })
    const { timezone: _left, ...withoutZone } = nightly
    await call('create_schedule', withoutZone)
    expect((sent.find(s => s.path === `${base}/scheduled-runs`)?.body as { timezone: string }).timezone).toBe('America/New_York')
  })

  it('makes nothing when the suite is on another variant', async () => {
    routes[`GET ${base}/test-suites/suite-1`] = () => ({ body: { ...suite, variantId: 'var-prod' } })
    const { isError } = await call('create_schedule', nightly)
    expect(isError).toBe(true)
    expect(writes()).toEqual([])
  })

  it("passes on a reviewer's refusal and makes nothing else", async () => {
    routes[`POST ${base}/replay-templates`] = () => ({
      status: 403,
      body: { error: "Workspace role 'reviewer' cannot perform 'replayTemplates.write'" },
    })
    const { isError, text } = await call('create_schedule', nightly)
    expect(isError).toBe(true)
    expect(text).toBe("Workspace role 'reviewer' cannot perform 'replayTemplates.write'")
    expect(writes()).toEqual([`POST ${base}/replay-templates`])
  })
})

describe('pause_schedule and resume_schedule', () => {
  it('send the state to set, not a flip', async () => {
    routes[`PATCH ${base}/scheduled-runs/sch-1/status`] = s => ({ body: { _id: 'sch-1', status: (s.body as { status: string }).status } })
    const paused = await call('pause_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1' })
    const again = await call('pause_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1' })
    const resumed = await call('resume_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1' })
    expect(sent.map(s => s.body)).toEqual([{ status: 'paused' }, { status: 'paused' }, { status: 'active' }])
    expect([paused.data.state, again.data.state, resumed.data.state]).toEqual(['paused', 'paused', 'active'])
    expect(sent.some(s => s.path.endsWith('/toggle'))).toBe(false)
  })

  it("shows no next run time for a paused schedule", async () => {
    routes[`GET ${base}/scheduled-runs`] = () => ({
      body: [{ _id: 'sch-1', status: 'paused', nextRunAt: '2026-11-16T02:00:00.000Z', templateName: 'Nightly' }],
    })
    const { data } = await call('list_schedules', { workspaceId: WORKSPACE })
    expect(data.schedules[0].state).toBe('paused')
    expect(data.schedules[0].nextRunAt).toBeUndefined()
  })
})

describe('delete_schedule', () => {
  /** A schedule list the fake API keeps, so a delete shows in the next read. */
  function scheduleList(rows: Array<Record<string, string>>) {
    routes[`GET ${base}/scheduled-runs`] = () => ({ body: rows })
    routes[`DELETE ${base}/scheduled-runs/sch-1`] = () => {
      rows.splice(rows.findIndex(r => r._id === 'sch-1'), 1)
      return { body: { success: true } }
    }
  }

  it("deletes the schedule, then its own setup", async () => {
    scheduleList([{ _id: 'sch-1', templateId: 'rs-own' }])
    const { data } = await call('delete_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1' })
    expect(writes()).toEqual([`DELETE ${base}/scheduled-runs/sch-1`, `DELETE ${base}/replay-templates/rs-own`])
    expect(data).toEqual({ deleted: true, scheduleId: 'sch-1', runSetupDeleted: true })
  })

  it('keeps a setup another schedule also uses', async () => {
    scheduleList([
      { _id: 'sch-1', templateId: 'rs-own' },
      { _id: 'sch-2', templateId: 'rs-own' },
    ])
    const { data } = await call('delete_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1' })
    expect(writes()).toEqual([`DELETE ${base}/scheduled-runs/sch-1`])
    expect(data.runSetupDeleted).toBe(false)
  })

  it('keeps the setup when another schedule starts using it during the delete', async () => {
    const rows = [{ _id: 'sch-1', templateId: 'rs-own' }]
    routes[`GET ${base}/scheduled-runs`] = () => ({ body: rows })
    routes[`DELETE ${base}/scheduled-runs/sch-1`] = () => {
      // Between the first read and the cleanup, another schedule takes it up.
      rows.splice(0, 1, { _id: 'sch-3', templateId: 'rs-own' })
      return { body: { success: true } }
    }
    const { data } = await call('delete_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1' })
    expect(writes()).toEqual([`DELETE ${base}/scheduled-runs/sch-1`])
    expect(data.runSetupDeleted).toBe(false)
  })

  it('tells the agent to confirm first', async () => {
    const { tools } = await (await fakeApi().connect()).listTools()
    expect(tools.find(t => t.name === 'delete_schedule')?.description).toMatch(/confirm with the person first/)
  })
})

describe('update_schedule', () => {
  const existing = { _id: 'sch-1', templateId: 'rs-own', variantId: VARIANT, status: 'active', cronExpression: '0 2 * * *' }

  it('changes the timetable first, then the setup, and changes nothing if the timetable is refused', async () => {
    routes[`GET ${base}/scheduled-runs`] = () => ({ body: [existing] })
    routes[`PUT ${base}/scheduled-runs/sch-1`] = () => ({ status: 400, body: { error: 'The schedule is not valid.' } })
    const { isError } = await call('update_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1', cron: 'bad', testIds: ['t-1'] })
    expect(isError).toBe(true)
    expect(writes()).toEqual([`PUT ${base}/scheduled-runs/sch-1`])
  })

  it('puts the old timetable back when the setup change is refused', async () => {
    routes[`GET ${base}/scheduled-runs`] = () => ({ body: [{ ...existing, timezone: 'UTC' }] })
    routes[`PUT ${base}/scheduled-runs/sch-1`] = s => ({ body: { ...existing, ...(s.body as object) } })
    routes[`PUT ${base}/replay-templates/rs-own`] = () => ({ status: 500, body: { error: 'Failed to update replay template' } })
    const { isError, text } = await call('update_schedule', {
      workspaceId: WORKSPACE,
      scheduleId: 'sch-1',
      cron: '0 4 * * *',
      timezone: 'Europe/London',
      testIds: ['t-1'],
    })
    expect(isError).toBe(true)
    expect(text).toBe('Failed to update replay template Nothing was changed.')
    const schedulePuts = sent.filter(s => s.method === 'PUT' && s.path === `${base}/scheduled-runs/sch-1`)
    expect(schedulePuts.map(s => s.body)).toEqual([
      { cronExpression: '0 4 * * *', timezone: 'Europe/London' },
      { cronExpression: '0 2 * * *', timezone: 'UTC' },
    ])
  })

  it('moves the setup from a suite to chosen tests, clearing the suite', async () => {
    routes[`GET ${base}/scheduled-runs`] = () => ({ body: [existing] })
    routes[`PUT ${base}/replay-templates/rs-own`] = () => ({ body: { _id: 'rs-own' } })
    await call('update_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-1', testIds: ['t-2'] })
    expect(writes()).toEqual([`PUT ${base}/replay-templates/rs-own`])
    expect(sent.find(s => s.method === 'PUT')?.body).toEqual({ suiteId: null, testCaseIds: ['t-2'] })
  })

  it('refuses a schedule from another workspace', async () => {
    routes[`GET ${base}/scheduled-runs`] = () => ({ body: [existing] })
    const { isError } = await call('update_schedule', { workspaceId: WORKSPACE, scheduleId: 'sch-elsewhere', cron: '0 3 * * *' })
    expect(isError).toBe(true)
    expect(writes()).toEqual([])
  })
})
