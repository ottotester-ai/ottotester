/**
 * What the planner, generator and healer are told about the test mailbox:
 * plan an email step with a "new value each run" address, read the email
 * with `read_test_mailbox` while exploring, write `waitForEmail` in the
 * test, and never make an email up.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { buildPlannerSystemPrompt, buildPlannerUserPrompt } from '@server/application/agents/prompts/planner.js'
import { buildGeneratorSystemPrompt } from '@server/application/agents/prompts/generator.js'
import { buildHealerSystemPrompt } from '@server/application/agents/prompts/healer.js'

const BASE = { appName: 'Acme', baseUrl: 'https://example.com', projectName: 'Chromium', maxTestCases: 3, planPrerequisiteTests: true }

describe('the planner and email steps', () => {
  let system = ''
  beforeAll(async () => {
    system = (await buildPlannerSystemPrompt(undefined, 'Chromium')).body
  })

  it('plans the address as one new-each-run field holding the mailbox address', () => {
    expect(system).toContain('# Flows that send an email')
    expect(system).toContain('The address the test types is one `fill` field with `freshPerRun: true`, whose `value` is the test mailbox\'s address')
  })

  it('reads the email with read_test_mailbox while exploring, and plans it as its own step', () => {
    expect(system).toContain('call `read_test_mailbox` with exactly what you typed')
    expect(system).toContain("Read the email 'Reset your password' sent to the email address and open its reset link")
  })

  it('makes an account it resets with a mailbox address', () => {
    expect(system).toContain('Never reset the password of an account you can\'t read the mail of.')
  })

  it('never makes an email up', () => {
    expect(system).toContain('Never make up what an email says.')
  })

  it("names the mailbox's address in the run's details, or says there is none", () => {
    expect(buildPlannerUserPrompt({ ...BASE, testMailboxAddress: 'casey@acme.test' })).toContain('This workspace has a test mailbox: `casey@acme.test`.')
    const none = buildPlannerUserPrompt({ ...BASE, testMailboxAddress: null })
    expect(none).toContain('No test mailbox is connected, so emails can\'t be read.')
    expect(none).toContain('Workspace Settings → Integrations')
    expect(buildPlannerUserPrompt(BASE)).not.toContain('## Test mailbox')
  })
})

describe('the generator and healer', () => {
  it('has the generator read the email with the tool while exploring, and write waitForEmail', async () => {
    const body = (await buildGeneratorSystemPrompt(undefined, 'Chromium')).body
    expect(body).toContain('# Steps that read an email')
    expect(body).toContain('call `read_test_mailbox` with exactly the address you typed')
    expect(body).toContain('The test you write reads the email with `waitForEmail`')
    expect(body).toContain('Never make up what an email says.')
  })

  it('lets the healer see what arrived after the failed test started', async () => {
    const body = (await buildHealerSystemPrompt()).body
    expect(body).toContain('you may also have `read_test_mailbox`')
    expect(body).toContain('what arrived after the failed test started')
    expect(body).toContain("You can't send the email again.")
    expect(body).toContain("report the email step as unchecked in `done`: that doesn't show what the app sent.")
  })
})
