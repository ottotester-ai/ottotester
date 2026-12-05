/**
 * Create Tests opens the run settings; it does not start a run.
 *
 * The button used to raise a confirm reading "Create 6 tests?" and then
 * trigger immediately. The run inherited the saved template's Max test
 * cases, which was 1 on the variant this was found on, so six picks
 * produced one test and the number on the button was never the number
 * that governed the run.
 *
 * What this pins is the wiring, which is a fact about this component:
 * which dialog opens, what it is told about the selection, and what
 * reaches `triggerRun` when the operator starts. The dialog itself is
 * stubbed — standing up the real one drags in its own API surface and
 * would test the editor rather than the hand-off. Its two behaviors,
 * the prefill and keeping picks off the template, are covered against
 * the real component in `TestAuthoringTemplateDialog.test.tsx`.
 */
import { render as rtlRender, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'

const apiState = vi.hoisted(() => ({
  listCandidates: vi.fn(),
  listRunTemplates: vi.fn(),
  triggerRun: vi.fn(),
  runLimits: vi.fn(),
}))

/** What the stubbed settings dialog was rendered with, so the test can
 * drive `launch` the way the real footer's Run would, with or without
 * Save settings. */
const opened = vi.hoisted(() => ({
  props: null as null | {
    pickedFromCandidates?: { count: number }
    title?: string
    launch?: (settings?: Record<string, unknown>) => unknown
    onClose?: () => void
  },
}))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContextOptional: () => ({ workspaceId: 'ws-1' }),
  useAppContext: () => ({ workspaceId: 'ws-1' }),
}))

vi.mock('@/lib/api', () => ({
  applicationsAPI: {
    listCandidates: apiState.listCandidates,
    createCandidate: vi.fn(),
    updateCandidate: vi.fn(),
    deleteCandidate: vi.fn(),
    reproposeForDoc: vi.fn(),
    reproposeAll: vi.fn(),
  },
  runTemplatesAPI: { listForVariant: apiState.listRunTemplates },
  triggerRun: apiState.triggerRun,
  // The cap comes from the server now, not a constant.
  runLimitsAPI: { get: apiState.runLimits },
}))

vi.mock('../TestAuthoringTemplateDialog', () => ({
  TestAuthoringTemplateDialog: (props: Record<string, unknown>) => {
    opened.props = props as typeof opened.props
    return <div data-testid="run-settings">run settings</div>
  },
}))

const { invalidateRunLimits } = await import('@/hooks/useRunLimits')
const { CandidatesSection } = await import('../CandidatesSection.js')

function render(ui: ReactElement) {
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <ConfirmProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={['/workspaces/ws-1/applications/app-1']}>
            <Routes>
              <Route path="/workspaces/:workspaceId/*" element={<>{children}</>} />
              <Route path="*" element={<>{children}</>} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </ConfirmProvider>
    ),
  })
}

function candidate(id: string, name: string) {
  return {
    _id: id,
    workspaceId: 'ws-1',
    applicationId: 'app-1',
    referenceDocId: 'd1',
    name,
    description: 'described',
    tags: [],
    source: 'proposed',
    active: true,
    userEdited: false,
    wasOrphaned: false,
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-01T00:00:00Z',
  }
}

beforeEach(() => {
  invalidateRunLimits()
  apiState.runLimits.mockReset().mockResolvedValue({ maxTestCasesPerRun: 5 })
  opened.props = null
  apiState.triggerRun.mockReset().mockResolvedValue({ runId: 'run-1' })
  apiState.listCandidates.mockResolvedValue([
    candidate('c1', 'First suggestion'),
    candidate('c2', 'Second suggestion'),
  ])
  apiState.listRunTemplates.mockResolvedValue([
    { id: 'tpl-gen', kind: 'generation', name: 'Generation', maxTestCases: 1, isManual: true },
  ])
})

/** Tick both suggestions and press Create Tests. */
async function pickTwoAndPress() {
  const user = userEvent.setup()
  render(
    <CandidatesSection
      appId="app-1"
      referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
      variants={[{ id: 'v-1', name: 'Prod' }]}
      selectedVariantId="v-1"
      scriptedStatus={{
        variantId: 'v-1',
        byCandidate: {},
        linksByCandidate: {},
        summary: { total: 2, proposed: 2, planned: 0, scripted: 0, ready: 0 },
      }}
    />,
  )
  await screen.findByText('First suggestion')

  await user.click(screen.getByRole('checkbox', { name: /Select First suggestion/i }))
  await user.click(screen.getByRole('checkbox', { name: /Select Second suggestion/i }))
  await user.click(await screen.findByRole('button', { name: /Create 2 tests/i }))
  return user
}

describe('pressing Create Tests', () => {
  it('opens the run settings instead of starting', async () => {
    await pickTwoAndPress()
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()
    // The whole point: nothing has started yet.
    expect(apiState.triggerRun).not.toHaveBeenCalled()
  })

  it('tells the dialog how many were picked, so it can prefill the ceiling', async () => {
    await pickTwoAndPress()
    await waitFor(() => expect(opened.props).not.toBeNull())
    expect(opened.props?.pickedFromCandidates).toEqual({ count: 2 })
  })

  it('titles the dialog for the button that opened it', async () => {
    await pickTwoAndPress()
    await waitFor(() => expect(opened.props).not.toBeNull())
    expect(opened.props?.title).toBe('Create tests')
  })

  it('starts nothing when the settings are canceled', async () => {
    await pickTwoAndPress()
    await waitFor(() => expect(opened.props).not.toBeNull())
    opened.props?.onClose?.()
    expect(apiState.triggerRun).not.toHaveBeenCalled()
  })
})

describe('starting from the settings', () => {
  it('sends the on-screen settings as a per-run override, with the picks', async () => {
    // `triggerRun` reads `settingsOverride`; top-level keys are ignored,
    // so spreading them here would silently run the saved template.
    await pickTwoAndPress()
    await waitFor(() => expect(opened.props).not.toBeNull())

    await opened.props?.launch?.({ maxTestCases: 2, name: 'Generation' })

    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalled())
    const [templateId, opts] = apiState.triggerRun.mock.calls[0]
    expect(templateId).toBe('tpl-gen')
    expect(opts.pickedCandidateIds).toEqual(['c1', 'c2'])
    expect(opts.settingsOverride).toEqual({ maxTestCases: 2, name: 'Generation' })
  })

  it('still sends the picks when a run with Save settings passes no settings', async () => {
    // With Save settings selected, Run persists first and launches with
    // nothing, because the template now holds the values. The picks must
    // still ride along — they are never written to the template.
    await pickTwoAndPress()
    await waitFor(() => expect(opened.props).not.toBeNull())

    await opened.props?.launch?.(undefined)

    await waitFor(() => expect(apiState.triggerRun).toHaveBeenCalled())
    const [, opts] = apiState.triggerRun.mock.calls[0]
    expect(opts.pickedCandidateIds).toEqual(['c1', 'c2'])
    expect(opts).not.toHaveProperty('settingsOverride')
  })
})

/**
 * The two things a review caught, which fail quietly.
 *
 * The button must never promise more than the run can write. Six picks
 * against a hard cap of five is the same defect this issue exists to
 * fix, pointing the other way: the number on the button was not the
 * number the run made.
 *
 * And the settings must not outlive the variant the picks belong to.
 * The selection is cleared when the variant changes; leaving the dialog
 * open re-renders it against the new variant while `launch` still holds
 * the old ids, so Run would start the wrong variant's suggestions.
 */
describe('a selection larger than the hard cap', () => {
  beforeEach(() => {
    apiState.listCandidates.mockResolvedValue(
      Array.from({ length: 7 }, (_, i) => candidate(`c${i + 1}`, `Suggestion ${i + 1}`)),
    )
  })

  it('labels the button with what the run can actually write', async () => {
    const user = userEvent.setup()
    render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Prod' }]}
        selectedVariantId="v-1"
        scriptedStatus={{
          variantId: 'v-1', byCandidate: {}, linksByCandidate: {},
          summary: { total: 7, proposed: 7, planned: 0, scripted: 0, ready: 0 },
        }}
      />,
    )
    await screen.findByText('Suggestion 1')

    for (let i = 1; i <= 7; i++) {
      await user.click(screen.getByRole('checkbox', { name: new RegExp(`Select Suggestion ${i}`, 'i') }))
    }

    expect(screen.queryByText('7 selected')).toBeNull()
    // Five, not seven.
    expect(screen.getByRole('button', { name: /Create 5 tests/i })).toBeInTheDocument()
    // And the overflow is stated rather than left to vanish.
    expect(screen.getByText(/2 will wait/i)).toBeInTheDocument()
  })
})

describe('changing variant with the settings open', () => {
  it('closes them, so Run cannot start the previous variant picks', async () => {
    const user = userEvent.setup()
    const { rerender } = rtlRender(
      <ConfirmProvider><ToastProvider>
        <MemoryRouter initialEntries={['/workspaces/ws-1/applications/app-1']}>
          <Routes>
            <Route path="/workspaces/:workspaceId/*" element={
              <CandidatesSection
                appId="app-1"
                referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
                variants={[{ id: 'v-1', name: 'Prod' }, { id: 'v-2', name: 'Staging' }]}
                selectedVariantId="v-1"
                scriptedStatus={{
                  variantId: 'v-1', byCandidate: {}, linksByCandidate: {},
                  summary: { total: 2, proposed: 2, planned: 0, scripted: 0, ready: 0 },
                }}
              />
            } />
          </Routes>
        </MemoryRouter>
      </ToastProvider></ConfirmProvider>,
    )
    await screen.findByText('First suggestion')
    await user.click(screen.getByRole('checkbox', { name: /Select First suggestion/i }))
    await user.click(await screen.findByRole('button', { name: /Create test/i }))
    expect(await screen.findByTestId('run-settings')).toBeInTheDocument()

    rerender(
      <ConfirmProvider><ToastProvider>
        <MemoryRouter initialEntries={['/workspaces/ws-1/applications/app-1']}>
          <Routes>
            <Route path="/workspaces/:workspaceId/*" element={
              <CandidatesSection
                appId="app-1"
                referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
                variants={[{ id: 'v-1', name: 'Prod' }, { id: 'v-2', name: 'Staging' }]}
                selectedVariantId="v-2"
                scriptedStatus={{
                  variantId: 'v-2', byCandidate: {}, linksByCandidate: {},
                  summary: { total: 2, proposed: 2, planned: 0, scripted: 0, ready: 0 },
                }}
              />
            } />
          </Routes>
        </MemoryRouter>
      </ToastProvider></ConfirmProvider>,
    )

    await waitFor(() => expect(screen.queryByTestId('run-settings')).toBeNull())
    expect(apiState.triggerRun).not.toHaveBeenCalled()
  })
})

/**
 * What the button says before the server names the ceiling.
 *
 * The count on it is a promise about how many tests the run will write.
 * Until the ceiling is known that promise cannot be made, and guessing
 * the old 5 would state a number that changes on a server set to
 * anything else. So it states none.
 */
describe('before the ceiling is known', () => {
  function renderSection() {
    return render(
      <CandidatesSection
        appId="app-1"
        referenceDocs={[{ id: 'd1', filename: 'spec.docx' }]}
        variants={[{ id: 'v-1', name: 'Prod' }]}
        selectedVariantId="v-1"
        scriptedStatus={{
          variantId: 'v-1', byCandidate: {}, linksByCandidate: {},
          summary: { total: 2, proposed: 2, planned: 0, scripted: 0, ready: 0 },
        }}
      />,
    )
  }

  it('labels the button without a count while the request is in flight', async () => {
    const user = userEvent.setup()
    apiState.runLimits.mockReturnValue(new Promise(() => {}))  // never settles
    renderSection()
    await screen.findByText('First suggestion')
    await user.click(screen.getByRole('checkbox', { name: /Select First suggestion/i }))

    expect(screen.getByRole('button', { name: /^Create tests$/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Create 1 test$/i })).toBeNull()
  })

  it('says nothing about a count when the request fails', async () => {
    const user = userEvent.setup()
    apiState.runLimits.mockRejectedValue(new Error('offline'))
    renderSection()
    await screen.findByText('First suggestion')
    await user.click(screen.getByRole('checkbox', { name: /Select First suggestion/i }))

    await waitFor(() => expect(apiState.runLimits).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: /^Create tests$/i })).toBeInTheDocument()
    expect(screen.queryByText(/will wait/i)).toBeNull()
  })

  it('takes the count on once the ceiling arrives', async () => {
    const user = userEvent.setup()
    renderSection()
    await screen.findByText('First suggestion')
    await user.click(screen.getByRole('checkbox', { name: /Select First suggestion/i }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Create test$/i })).toBeInTheDocument())
  })
})
