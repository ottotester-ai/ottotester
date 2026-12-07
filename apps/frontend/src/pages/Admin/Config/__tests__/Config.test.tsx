/**
 * /admin/config — platform settings page tests, trimmed after the SuperAdmin → Agents sub-nav reshape.
 *
 * Coverage:
 *   - Both remaining sections render (feature flags + email sender +
 *     subject). Agent models + Default run budgets moved to
 *     `/admin/agents/*` — their dedicated tests live there.
 *   - Submitting each section calls `adminAppSettingsAPI.update` with
 *     the matching field group.
 *   - A PUT failure surfaces an error message instead of silently
 *     showing "Saved."
 *   - The new read-only "Templates defined in code" inventory lists
 *     all five React Email components shipped under
 *     `apps/server/src/infrastructure/email/templates/`.
 *
 * The API client is mocked at module level so no network / Express
 * harness is needed.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const apiState = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    adminAppSettingsAPI: {
      get: apiState.get,
      update: apiState.update,
    },
  }
})

const { ConfigPage } = await import('../index')

function baseResponse(): unknown {
  return {
    _id: 'app',
    agentModels: {},
    defaultRunBudgets: {},
    emailTemplates: {},
    // The plannerRag doc-tier value (empty when no
    // doc override is set). Together with `resolved.plannerRag`
    // below this gives the new `<PlannerRagSection>` everything
    // it needs to render.
    plannerRag: {},
    testSimilarity: {},
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-16T00:00:00Z',
    resolved: {
      agentModels: {
        planner: { spec: null, source: 'unset' },
        generator: { spec: null, source: 'unset' },
        healer: { spec: null, source: 'unset' },
        auditor: { spec: null, source: 'unset' },
      },
      defaultRunBudgets: {
        iterationsPerTestCase: { value: null, source: 'unset' },
        iterationsPerScript: { value: null, source: 'unset' },
        iterationsPerHeal: { value: null, source: 'unset' },
      },
      emailTemplates: {
        subjectPrefix: { value: null, source: 'unset' },
        senderName: { value: null, source: 'unset' },
      },
      // Slice 3B: PlannerRagSection binds form inputs to
      // `resolved.plannerRag.*` for the "Currently: X (default:
      // Y)" provenance display. Built-in defaults match
      // `PLANNER_RAG_DEFAULTS` in
      // `application/pipeline/plannerRagConfig.ts`.
      plannerRag: {
        augmentationEnabled: true,
        similarityThreshold: 0.55,
        hardKCap: 15,
        backgroundTotalCapChars: 5000,
        defaults: {
          augmentationEnabled: true,
          similarityThreshold: 0.55,
          hardKCap: 15,
          backgroundTotalCapChars: 5000,
        },
      },
      // TestSimilaritySection now lives on this page, next to
      // the planner-memory retrieval threshold.
      testSimilarity: {
        duplicateThreshold: { value: null, source: 'unset' },
      },
      // Per-field input-class cap; cascade bottoms at the built-in 6.
      inputVariations: { value: 6, source: 'builtIn' },
    },
  }
}

beforeEach(() => {
  apiState.get.mockReset()
  apiState.update.mockReset()
  apiState.get.mockResolvedValue(baseResponse())
  apiState.update.mockResolvedValue(baseResponse())
})

/** Change a field and wait for React to have processed it.
 *
 * These tests change a value and then immediately submit the form. Because
 * `fireEvent.change` is synchronous but the re-render is not, the submit could
 * read a draft that had not caught up and post the wrong payload — an
 * intermittent failure on changes that never touched this page. Waiting on the
 * input's own value is the state update the next line actually depends on,
 * unlike a timer, which would only make it rarer.
 *
 * Applied once, here, so a new test cannot reintroduce the race by copying a
 * neighbor. Mirrors the helper of the same name in `Pricing.test.tsx`. */
async function typeInto(el: HTMLElement, value: string): Promise<void> {
  fireEvent.change(el, { target: { value } })
  // Leave the box, as a person does before pressing Save: a number box
  // reports its value then.
  fireEvent.blur(el)
  await waitFor(() => expect((el as HTMLInputElement).value).toBe(value))
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ConfigPage />
    </MemoryRouter>,
  )
}

describe('ConfigPage — render contract', () => {
  it('renders the remaining sections after the initial GET resolves', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: /Runtime Config/i, level: 1 })).toBeInTheDocument()
    // Each section is a Card with a CardTitle — assert by visible text.
    expect(screen.getByText('Email sender + subject')).toBeInTheDocument()
  })

  it('no longer renders the extracted Agent models / Default run budgets sections (they moved to /admin/agents/*)', async () => {
    renderPage()
    await screen.findByText('Email sender + subject')
    expect(screen.queryByText('Agent models')).toBeNull()
    expect(screen.queryByText('Default run budgets')).toBeNull()
    // The old section title ("Email template overrides") was renamed
    // to "Email sender + subject" — the old name should NOT linger.
    expect(screen.queryByText('Email template overrides')).toBeNull()
  })

  it('surfaces an error if the initial GET fails', async () => {
    apiState.get.mockRejectedValueOnce(new Error('boom'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
  })

  it('lists every email template defined in code in the read-only inventory', async () => {
    renderPage()
    expect(await screen.findByText('Templates defined in code')).toBeInTheDocument()
    for (const name of ['Invitation', 'PasswordReset', 'VerifyEmail', 'VerifyEmailChange', 'Welcome']) {
      // Each name appears in a <code> child of an <li>; assert the
      // text by literal match — these are stable identifiers, not
      // copy that's expected to drift.
      expect(screen.getByText(name)).toBeInTheDocument()
    }
  })

  it('augmentation checkbox shows the RESOLVED value when no doc override is set', async () => {
    // baseResponse has `plannerRag: {}` (no doc override) and
    // `resolved.plannerRag.augmentationEnabled: true`. The checkbox must
    // render CHECKED — the prior bug inited state from the doc tier only
    // (null → unchecked), so an inherited-`true` value showed as off,
    // contradicting the "Currently: true" line right below it.
    renderPage()
    await screen.findByText('Email sender + subject')
    expect(screen.getByRole('checkbox', { name: /guide planning/i })).toBeChecked()
  })

  it('submitting the email-sender form trims input and posts to update', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Email sender + subject')

    // `fireEvent.change` for whitespace-padded values — `user.type`
    // interprets leading spaces as space-key events that don't
    // produce a leading-space character in the input value.
    await typeInto(screen.getByLabelText('Subject prefix'), '  [Staging]  ')
    await typeInto(screen.getByLabelText('Sender display name'), 'Acme QA')
    await user.click(screen.getByRole('button', { name: /Save email overrides/i }))

    await waitFor(() => expect(apiState.update).toHaveBeenCalledTimes(1))
    expect(apiState.update).toHaveBeenCalledWith({
      emailTemplates: { subjectPrefix: '[Staging]', senderName: 'Acme QA' },
    })
  })

  it('renders the Test similarity card with the duplicate-threshold field', async () => {
    renderPage()
    expect(await screen.findByText('Test similarity')).toBeInTheDocument()
    expect(document.getElementById('duplicateThreshold')).toBeInTheDocument()
  })

  it('submitting posts only the testSimilarity group', async () => {
    renderPage()
    await screen.findByText('Test similarity')

    const input = document.getElementById('duplicateThreshold') as HTMLInputElement
    await typeInto(input, '0.9')
    // Submit the Test similarity form specifically (the page has several
    // 'Save' buttons), by its aria-label.
    fireEvent.submit(screen.getByLabelText('test-similarity'))

    // The section owns the whole testSimilarity group (backend
    // replaces it wholesale), so it sends BOTH the threshold and the
    // judge toggle (default ON) together.
    await waitFor(() =>
      expect(apiState.update).toHaveBeenCalledWith({ testSimilarity: { judgeEnabled: true, duplicateThreshold: 0.9 } }),
    )
  })

  it('the judge toggle defaults ON and can be turned off', async () => {
    renderPage()
    await screen.findByText('Test similarity')

    const judge = screen.getByRole('checkbox', { name: /use the ai judge for borderline duplicates/i })
    expect(judge).toBeChecked() // fixture has no doc value → default ON
    fireEvent.click(judge)
    fireEvent.submit(screen.getByLabelText('test-similarity'))

    await waitFor(() =>
      expect(apiState.update).toHaveBeenCalledWith({ testSimilarity: { judgeEnabled: false } }),
    )
  })

  it('rejects an out-of-range value in-section without calling the API', async () => {
    renderPage()
    await screen.findByText('Test similarity')

    const input = document.getElementById('duplicateThreshold') as HTMLInputElement
    await typeInto(input, '1.5')
    fireEvent.submit(screen.getByLabelText('test-similarity'))

    expect(await screen.findByText(/between 0 and 1/i)).toBeInTheDocument()
    expect(apiState.update).not.toHaveBeenCalled()
  })
})

// The per-field input-class cap control (sibling of the RAG hard-K
// cap). Resolves doc > env > built-in 6, surfaced with provenance.
describe('ConfigPage — Input variations section', () => {
  it('renders the Input variations card with the max-classes field', async () => {
    renderPage()
    expect(await screen.findByText('Input variations')).toBeInTheDocument()
    expect(document.getElementById('maxClassesPerField')).toBeInTheDocument()
  })

  it('submitting posts only the inputVariations group', async () => {
    renderPage()
    await screen.findByText('Input variations')

    const input = document.getElementById('maxClassesPerField') as HTMLInputElement
    await typeInto(input, '10')
    fireEvent.submit(screen.getByLabelText('input-variations'))

    await waitFor(() =>
      expect(apiState.update).toHaveBeenCalledWith({ inputVariations: { maxClassesPerField: 10 } }),
    )
  })

  it('rejects an out-of-range value in-section without calling the API', async () => {
    renderPage()
    await screen.findByText('Input variations')

    const input = document.getElementById('maxClassesPerField') as HTMLInputElement
    await typeInto(input, '999')
    fireEvent.submit(screen.getByLabelText('input-variations'))

    expect(await screen.findByText(/between 1 and 50/i)).toBeInTheDocument()
    expect(apiState.update).not.toHaveBeenCalled()
  })
})


describe('ConfigPage — Links OttoTester can read', () => {
  type Resolved = { value: 'blocked' | 'allowed'; source: 'doc' | 'env' | 'builtIn' }
  function withLinks(opts: {
    doc?: { internalAddresses?: 'blocked' | 'allowed'; alwaysAllow?: string[]; neverRead?: string[] }
    internal: Resolved
    defaultInternal: 'blocked' | 'allowed'
  }): unknown {
    const base = baseResponse() as { resolved: Record<string, unknown> } & Record<string, unknown>
    return {
      ...base,
      referenceDocLinks: opts.doc,
      resolved: {
        ...base.resolved,
        referenceDocLinks: {
          internalAddresses: opts.internal,
          defaultInternalAddresses: opts.defaultInternal,
          alwaysAllow: opts.doc?.alwaysAllow ?? [],
          neverRead: opts.doc?.neverRead ?? [],
        },
      },
    }
  }

  it('is not shown when the backend does not serve it', async () => {
    renderPage()
    await screen.findByText('Input variations')
    expect(screen.queryByText('Links OttoTester can read')).not.toBeInTheDocument()
  })

  it('first open on a new self-hosted install: internal network from the install, empty lists, Reset grayed out', async () => {
    apiState.get.mockResolvedValue(
      withLinks({ internal: { value: 'allowed', source: 'env' }, defaultInternal: 'allowed' }),
    )
    renderPage()
    expect(await screen.findByText('Links OttoTester can read')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /Public sites and your internal network/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /^Public sites only$/ })).not.toBeChecked()
    expect(screen.getByText(/Public sites and your internal network/, { selector: 'code' })).toBeInTheDocument()
    expect(within(screen.getByLabelText('reference-doc-links')).getByText('From the settings file')).toBeInTheDocument()
    expect((document.getElementById('alwaysAllow') as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByRole('button', { name: 'Reset to default settings' })).toBeDisabled()
  })

  it('the hosted service: public sites only from the built-in default', async () => {
    apiState.get.mockResolvedValue(
      withLinks({ internal: { value: 'blocked', source: 'builtIn' }, defaultInternal: 'blocked' }),
    )
    renderPage()
    await screen.findByText('Links OttoTester can read')
    expect(screen.getByRole('radio', { name: /^Public sites only$/ })).toBeChecked()
    expect(within(screen.getByLabelText('reference-doc-links')).getByText('Built in')).toBeInTheDocument()
  })

  it('Save sends the whole card, with a null choice when nothing was picked', async () => {
    apiState.get.mockResolvedValue(
      withLinks({ internal: { value: 'allowed', source: 'env' }, defaultInternal: 'allowed' }),
    )
    renderPage()
    await screen.findByText('Links OttoTester can read')
    await typeInto(document.getElementById('alwaysAllow') as HTMLElement, 'wiki.corp.local\n10.20.0.0/16')
    await typeInto(document.getElementById('neverRead') as HTMLElement, 'hr.corp.local')
    fireEvent.submit(screen.getByLabelText('reference-doc-links'))
    await waitFor(() =>
      expect(apiState.update).toHaveBeenCalledWith({
        referenceDocLinks: {
          internalAddresses: null,
          alwaysAllow: ['wiki.corp.local', '10.20.0.0/16'],
          neverRead: ['hr.corp.local'],
        },
      }),
    )
  })

  it('picking a choice saves it', async () => {
    apiState.get.mockResolvedValue(
      withLinks({ internal: { value: 'allowed', source: 'env' }, defaultInternal: 'allowed' }),
    )
    renderPage()
    await screen.findByText('Links OttoTester can read')
    await userEvent.click(screen.getByRole('radio', { name: /^Public sites only$/ }))
    fireEvent.submit(screen.getByLabelText('reference-doc-links'))
    await waitFor(() =>
      expect(apiState.update).toHaveBeenCalledWith({
        referenceDocLinks: { internalAddresses: 'blocked', alwaysAllow: [''], neverRead: [''] },
      }),
    )
  })

  it('Reset to default settings fills in the defaults and saves nothing until Save', async () => {
    apiState.get.mockResolvedValue(
      withLinks({
        doc: { internalAddresses: 'blocked', alwaysAllow: ['wiki.corp.local'], neverRead: ['hr.corp.local'] },
        internal: { value: 'blocked', source: 'doc' },
        defaultInternal: 'allowed',
      }),
    )
    renderPage()
    await screen.findByText('Links OttoTester can read')
    const reset = screen.getByRole('button', { name: 'Reset to default settings' })
    expect(reset).toBeEnabled()
    await userEvent.click(reset)
    expect(screen.getByRole('radio', { name: /Public sites and your internal network/ })).toBeChecked()
    expect((document.getElementById('alwaysAllow') as HTMLTextAreaElement).value).toBe('')
    expect((document.getElementById('neverRead') as HTMLTextAreaElement).value).toBe('')
    expect(reset).toBeDisabled()
    expect(apiState.update).not.toHaveBeenCalled()
  })

  it('shows the server message naming a bad line, and not "Saved."', async () => {
    apiState.get.mockResolvedValue(
      withLinks({ internal: { value: 'blocked', source: 'builtIn' }, defaultInternal: 'blocked' }),
    )
    const message =
      'Always allow, line 3, isn\'t a site: "https://docs.corp.local/specs/login". Write just the name, like docs.corp.local.'
    apiState.update.mockRejectedValue(new Error(message))
    renderPage()
    await screen.findByText('Links OttoTester can read')
    fireEvent.submit(screen.getByLabelText('reference-doc-links'))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByText('Saved.')).not.toBeInTheDocument()
  })
})

describe('ConfigPage — planner memory caps take whole numbers', () => {
  it.each([
    ['Hard K cap (max candidates injected)', 'K cap must be a whole number above 0'],
    ['Background context char budget', 'Background char cap must be a whole number above 0'],
  ])('refuses 2.5 in %s with its own message, saving nothing', async (label, message) => {
    renderPage()
    const box = await screen.findByLabelText(label)
    await typeInto(box, '2.5')
    fireEvent.click(screen.getByRole('button', { name: 'Save planner Agent Memory settings' }))
    expect(await within(screen.getByRole('form', { name: 'planner-rag' })).findByRole('alert')).toHaveTextContent(message)
    expect(apiState.update).not.toHaveBeenCalled()
  })
})
