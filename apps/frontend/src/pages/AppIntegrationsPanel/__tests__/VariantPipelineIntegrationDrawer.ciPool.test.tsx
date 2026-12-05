/**
 * The pipeline snippet offers CI's own settings.
 *
 * This drawer writes a call the operator pastes into their pipeline, so
 * whatever they pick here becomes a CI run — started by a commit, with
 * nobody watching. Offering the settings someone edits before a manual run
 * would mean that edit changes what the pipeline does, which is the
 * collision the pools were introduced to remove.
 *
 * The surface was missed when the pools shipped: the trigger drawer was
 * narrowed and this one, which picks from the same data for the same
 * purpose, was not. Nothing on screen looked wrong.
 */
import { render, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

const api = vi.hoisted(() => ({ listForVariant: vi.fn() }))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, runTemplatesAPI: { listForVariant: api.listForVariant } }
})

// `workspaceId` is here because the drawer builds a pipeline snippet from
// it. Omitting it renders a snippet reading "undefined", which is a
// misleading thing to leave in a fixture even when nothing asserts on it.
const APP_CONTEXT = {
  workspaceId: 'ws-1',
  allVariants: [{ id: 'v-1', name: 'Staging' }],
}
vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => APP_CONTEXT,
  useAppContextOptional: () => APP_CONTEXT,
}))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))
vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))

const { VariantPipelineIntegrationDrawer } = await import('../VariantPipelineIntegrationDrawer')

beforeEach(() => {
  api.listForVariant.mockReset().mockResolvedValue([
    { id: 'tpl-ci', name: 'On every deploy', kind: 'replay' },
  ])
})

describe('VariantPipelineIntegrationDrawer — the snippet picks from CI', () => {
  it('offers only the settings CI runs may use', async () => {
    render(
      <MemoryRouter>
        <VariantPipelineIntegrationDrawer appId="app-1" variantId="v-1" onClose={vi.fn()} />
      </MemoryRouter>,
    )
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(api.listForVariant).toHaveBeenCalledWith('v-1', 'ci')
  })
})
