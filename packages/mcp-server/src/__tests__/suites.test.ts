/**
 * The suite tools and the run setup tools that pick a suite or tests:
 * what they send to the API, and what they refuse before sending.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { APP, fakeApi, seedVariant, VARIANT, WORKSPACE } from './fakeApi.js'

const { routes, sent, call, reset } = fakeApi()
const base = `/api/workspaces/${WORKSPACE}`
const writes = () => sent.filter(s => s.method !== 'GET')

beforeEach(() => {
  reset()
  seedVariant(routes)
})

describe('create_suite', () => {
  it("saves the tests on the variant's own app and returns the suite's id", async () => {
    routes[`POST ${base}/test-suites`] = s => ({ status: 201, body: { _id: 'suite-1', ...(s.body as object) } })
    const { isError, data } = await call('create_suite', {
      workspaceId: WORKSPACE,
      variantId: VARIANT,
      name: 'Checkout',
      testIds: ['t-1', 't-2', 't-1'],
    })
    expect(isError).toBe(false)
    expect(writes()).toHaveLength(1)
    expect(writes()[0].body).toEqual({ applicationId: APP, variantId: VARIANT, name: 'Checkout', testCaseIds: ['t-1', 't-2'] })
    expect(data).toMatchObject({ id: 'suite-1', appId: APP, variantId: VARIANT, tests: 2 })
  })

  it('refuses an id that is not a test of the variant, and saves nothing', async () => {
    const { isError, text } = await call('create_suite', {
      workspaceId: WORKSPACE,
      variantId: VARIANT,
      name: 'Checkout',
      testIds: ['t-1', 't-from-elsewhere'],
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/not tests of this variant: t-from-elsewhere/)
    expect(writes()).toHaveLength(0)
  })

  it('refuses a sign-in helper', async () => {
    const { isError, text } = await call('create_suite', { workspaceId: WORKSPACE, variantId: VARIANT, name: 'X', testIds: ['f-1'] })
    expect(isError).toBe(true)
    expect(text).toMatch(/sign-in helpers/)
    expect(writes()).toHaveLength(0)
  })

  it('refuses a variant the workspace does not have, with the API message', async () => {
    const { isError, text } = await call('create_suite', { workspaceId: WORKSPACE, variantId: 'var-other', name: 'X', testIds: ['t-1'] })
    expect(isError).toBe(true)
    expect(text).toBe('Not found')
    expect(writes()).toHaveLength(0)
  })

  it("passes on a reviewer's refusal and saves nothing", async () => {
    routes[`POST ${base}/test-suites`] = () => ({
      status: 403,
      body: { error: "Workspace role 'reviewer' cannot perform 'testSuites.write'" },
    })
    const { isError, text } = await call('create_suite', { workspaceId: WORKSPACE, variantId: VARIANT, name: 'X', testIds: ['t-1'] })
    expect(isError).toBe(true)
    expect(text).toBe("Workspace role 'reviewer' cannot perform 'testSuites.write'")
  })
})

describe('update_suite', () => {
  const protectedSuite = { _id: 'suite-1', applicationId: APP, variantId: VARIANT, name: 'Checkout', testCaseIds: ['t-1'], ciProtected: true }

  it('sends only the name, description and tests, so CI protection stays', async () => {
    routes[`GET ${base}/test-suites/suite-1`] = () => ({ body: protectedSuite })
    routes[`PUT ${base}/test-suites/suite-1`] = s => ({ body: { ...protectedSuite, ...(s.body as object) } })
    const { data } = await call('update_suite', { workspaceId: WORKSPACE, suiteId: 'suite-1', name: 'Checkout, all', testIds: ['t-1', 't-2'] })
    expect(writes()).toHaveLength(1)
    expect(writes()[0].body).toEqual({ name: 'Checkout, all', testCaseIds: ['t-1', 't-2'] })
    expect(data).toMatchObject({ name: 'Checkout, all', tests: 2, protectedByCi: true })
  })

  it('has no way to change CI protection', async () => {
    routes[`GET ${base}/test-suites/suite-1`] = () => ({ body: protectedSuite })
    routes[`PUT ${base}/test-suites/suite-1`] = s => ({ body: { ...protectedSuite, ...(s.body as object) } })
    await call('update_suite', { workspaceId: WORKSPACE, suiteId: 'suite-1', name: 'X', ciProtected: false } as never)
    for (const w of writes()) expect(Object.keys(w.body as object)).not.toContain('ciProtected')
  })

  it('checks new tests against the suite\'s own variant', async () => {
    routes[`GET ${base}/test-suites/suite-1`] = () => ({ body: protectedSuite })
    const { isError } = await call('update_suite', { workspaceId: WORKSPACE, suiteId: 'suite-1', testIds: ['t-elsewhere'] })
    expect(isError).toBe(true)
    expect(writes()).toHaveLength(0)
  })
})

describe('no suite archive or delete tool', () => {
  it('registers none', async () => {
    const { isError, text } = await call('archive_suite', { workspaceId: WORKSPACE, suiteId: 'suite-1' })
    expect(isError).toBe(true)
    expect(text).toMatch(/not found/i)
    expect(sent).toHaveLength(0)
  })
})

describe('run setups', () => {
  it('lists one list, and says which list each setup is on', async () => {
    routes[`GET ${base}/run-templates`] = () => ({
      body: [{ _id: 'rs-1', name: 'On deploy', kind: 'replay', pool: 'ci', variantId: VARIANT, suiteId: 'suite-1' }],
    })
    const { data } = await call('list_run_setups', { workspaceId: WORKSPACE, list: 'ci' })
    expect(sent[0].path).toBe(`${base}/run-templates?pool=ci`)
    expect(data).toEqual({
      runSetups: [{ id: 'rs-1', name: 'On deploy', kind: 'replay', list: 'ci', variantId: VARIANT, suiteId: 'suite-1' }],
    })
  })

  it('caps the list and says how many were left out', async () => {
    routes[`GET ${base}/run-templates`] = () => ({
      body: Array.from({ length: 205 }, (_, i) => ({ _id: `rs-${i}`, name: `Setup ${i}`, kind: 'replay', pool: 'manual' })),
    })
    const { data } = await call('list_run_setups', { workspaceId: WORKSPACE })
    expect(data.runSetups).toHaveLength(200)
    expect(data.runSetupsNotShown).toBe(5)
  })

  it('adds a CI setup that runs a suite on its variant', async () => {
    routes[`GET ${base}/test-suites/suite-1`] = () => ({ body: { _id: 'suite-1', applicationId: APP, variantId: VARIANT } })
    routes[`POST ${base}/replay-templates`] = s => ({ status: 201, body: { _id: 'rs-2', kind: 'replay', ...(s.body as object) } })
    const { data } = await call('create_run_setup', {
      workspaceId: WORKSPACE,
      variantId: VARIANT,
      name: 'Checkout on deploy',
      list: 'ci',
      suiteId: 'suite-1',
    })
    expect(writes()[0].body).toEqual({
      variantId: VARIANT,
      applicationId: APP,
      name: 'Checkout on deploy',
      pool: 'ci',
      suiteId: 'suite-1',
      testCaseIds: [],
    })
    expect(data).toMatchObject({ id: 'rs-2', list: 'ci', suiteId: 'suite-1' })
  })

  it("refuses a suite from another variant", async () => {
    routes[`GET ${base}/test-suites/suite-2`] = () => ({ body: { _id: 'suite-2', applicationId: APP, variantId: 'var-prod' } })
    const { isError, text } = await call('create_run_setup', {
      workspaceId: WORKSPACE,
      variantId: VARIANT,
      name: 'X',
      list: 'manual',
      suiteId: 'suite-2',
    })
    expect(isError).toBe(true)
    expect(text).toMatch(/another variant/)
    expect(writes()).toHaveLength(0)
  })

  it('refuses both a suite and tests at once', async () => {
    const { isError } = await call('create_run_setup', {
      workspaceId: WORKSPACE,
      variantId: VARIANT,
      name: 'X',
      list: 'manual',
      suiteId: 'suite-1',
      testIds: ['t-1'],
    })
    expect(isError).toBe(true)
    expect(writes()).toHaveLength(0)
  })

  it('cannot put a setup on the scheduled list', async () => {
    const { isError } = await call('create_run_setup', {
      workspaceId: WORKSPACE,
      variantId: VARIANT,
      name: 'X',
      list: 'scheduled',
      testIds: ['t-1'],
    })
    expect(isError).toBe(true)
    expect(writes()).toHaveLength(0)
  })
})
