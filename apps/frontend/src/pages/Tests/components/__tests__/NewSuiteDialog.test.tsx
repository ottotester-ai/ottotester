/**
 * Tests for NewSuiteDialog — the unified create-suite dialog.
 * Covers the mode-swap behavior, skip-rest
 * visibility, and the shape of the payload posted on Save.
 *
 * The dialog calls `testSuitesAPI.create` directly, so we mock
 * the API module at the import boundary.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/api', () => ({
  testSuitesAPI: {
    create: vi.fn(),
  },
}))

const { testSuitesAPI } = await import('@/lib/api')
const { NewSuiteDialog } = await import('../NewSuiteDialog')

const mockCreate = testSuitesAPI.create as ReturnType<typeof vi.fn>

const CASES = [
  { id: 'tc-search', name: 'customer.search', priority: 'P1', status: 'scripted' },
  { id: 'tc-create', name: 'customer.create', priority: 'P1', status: 'scripted' },
  { id: 'tc-update', name: 'customer.update', priority: 'P2', status: 'scripted' },
  { id: 'tc-delete', name: 'customer.delete', priority: 'P2', status: 'scripted' },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
] as any

function renderDialog(overrides: Partial<Parameters<typeof NewSuiteDialog>[0]> = {}) {
  const onOpenChange = vi.fn()
  const onCreated = vi.fn()
  render(
    <NewSuiteDialog
      open={true}
      onOpenChange={onOpenChange}
      applicationId="app-1"
      variantId="var-1"
      allCases={CASES}
      onCreated={onCreated}
      {...overrides}
    />,
  )
  return { onOpenChange, onCreated }
}

beforeEach(() => {
  mockCreate.mockReset()
})

describe('NewSuiteDialog', () => {
  it('starts in Batch mode with the Batch radio selected and Members section visible', () => {
    renderDialog()
    // Batch radio is selected by default
    expect(screen.getByLabelText('Batch')).toBeChecked()
    expect(screen.getByLabelText('Workflow')).not.toBeChecked()
    // Members section (batch-mode label) is visible
    expect(screen.getByText('Members')).toBeInTheDocument()
  })

  it('swaps to Workflow mode and reveals the skip-rest toggle + Tests section', async () => {
    const user = userEvent.setup()
    renderDialog()
    // Skip-rest is workflow-only — invisible while in Batch
    expect(screen.queryByText(/Skip remaining tests/)).not.toBeInTheDocument()
    // Section header reads "Members" in batch mode
    expect(screen.getByText('Members')).toBeInTheDocument()

    // Click the Workflow radio card
    await user.click(screen.getByLabelText('Workflow'))

    // Radio state flipped
    expect(screen.getByLabelText('Workflow')).toBeChecked()
    expect(screen.getByLabelText('Batch')).not.toBeChecked()
    // Skip-rest toggle now visible
    expect(screen.getByText(/Skip remaining tests if an earlier one fails/)).toBeInTheDocument()
    // Section header is "Tests" (not "Members")
    expect(screen.getByText('Tests')).toBeInTheDocument()
    expect(screen.queryByText('Members')).not.toBeInTheDocument()
  })

  it('posts a batch payload with the selected ids (order-independent, no workflow fields)', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValueOnce({ id: 'new-suite-1', name: 'Smoke' })
    const { onCreated } = renderDialog()

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Smoke')
    await user.type(screen.getByRole('textbox', { name: 'Description' }), 'Critical paths')

    // Batch is default; tick two members
    await user.click(screen.getByRole('checkbox', { name: /customer\.create/ }))
    await user.click(screen.getByRole('checkbox', { name: /customer\.search/ }))

    await user.click(screen.getByRole('button', { name: /Save Suite/ }))

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    const payload = mockCreate.mock.calls[0][0]
    expect(payload.applicationId).toBe('app-1')
    expect(payload.variantId).toBe('var-1')
    expect(payload.name).toBe('Smoke')
    expect(payload.description).toBe('Critical paths')
    expect(payload.ciProtected).toBe(false)
    // Batch-mode payload has NO workflow fields
    expect(payload.isWorkflow).toBeUndefined()
    expect(payload.onMemberFailure).toBeUndefined()
    expect(payload.workflowMetadata).toBeUndefined()
    // Members carried as an array (any order is acceptable here)
    expect(payload.testCaseIds.sort()).toEqual(['tc-create', 'tc-search'])
    expect(onCreated).toHaveBeenCalledWith({ id: 'new-suite-1', name: 'Smoke' })
  })

  it('posts a workflow payload with ordered ids, onMemberFailure, and step labels', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValueOnce({ id: 'new-suite-2', name: 'Customer Workflow' })
    renderDialog()

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Customer Workflow')
    await user.click(screen.getByLabelText('Workflow'))

    // Open the picker, add two tests
    await user.click(screen.getByRole('button', { name: /\+ Add Tests/ }))
    await user.click(screen.getByRole('button', { name: /customer\.search/ }))
    await user.click(screen.getByRole('button', { name: /customer\.create/ }))

    // Type step labels for both
    const labels = screen.getAllByPlaceholderText('step label')
    await user.type(labels[0], 'search')
    await user.type(labels[1], 'create')

    // Toggle skip-rest on
    await user.click(screen.getByRole('checkbox', { name: /Skip remaining tests/ }))

    await user.click(screen.getByRole('button', { name: /Save Suite/ }))

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    const payload = mockCreate.mock.calls[0][0]
    expect(payload.isWorkflow).toBe(true)
    expect(payload.onMemberFailure).toBe('skip-rest')
    expect(payload.testCaseIds).toEqual(['tc-search', 'tc-create'])
    expect(payload.workflowMetadata).toEqual({
      'tc-search': { stepLabel: 'search' },
      'tc-create': { stepLabel: 'create' },
    })
  })

  it('omits workflowMetadata when no step labels are typed (clean payload)', async () => {
    const user = userEvent.setup()
    mockCreate.mockResolvedValueOnce({ id: 'new-suite-3', name: 'unlabeled' })
    renderDialog()

    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'unlabeled')
    await user.click(screen.getByLabelText('Workflow'))
    await user.click(screen.getByRole('button', { name: /\+ Add Tests/ }))
    await user.click(screen.getByRole('button', { name: /customer\.search/ }))
    // Save without typing any labels
    await user.click(screen.getByRole('button', { name: /Save Suite/ }))

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1))
    const payload = mockCreate.mock.calls[0][0]
    expect(payload.isWorkflow).toBe(true)
    expect(payload.onMemberFailure).toBe('continue') // default
    expect(payload.workflowMetadata).toBeUndefined()
    expect(payload.testCaseIds).toEqual(['tc-search'])
  })

  it('disables Save until the name is non-empty', async () => {
    const user = userEvent.setup()
    renderDialog()
    const save = screen.getByRole('button', { name: /Save Suite/ })
    expect(save).toBeDisabled()
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'x')
    expect(save).not.toBeDisabled()
  })

  it('Cancel closes without calling the API', async () => {
    const user = userEvent.setup()
    const { onOpenChange, onCreated } = renderDialog()
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'discarded')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mockCreate).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onCreated).not.toHaveBeenCalled()
  })
})
