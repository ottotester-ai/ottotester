/**
 * A CI rule can only reach the settings CI owns.
 *
 * The drawer's picker options are derived from the list it loads, so the
 * one argument on that request is what scopes the picker. Drop it and the
 * picker silently offers the settings someone edits before a manual run —
 * a rule bound to one of those means the next commit runs whatever that
 * person last changed. Nothing on screen would look wrong.
 *
 * The list of settings the drawer now shows is covered by the component's
 * own tests; what is asserted here is the wiring only this file can prove.
 */
import { render, screen, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = vi.hoisted(() => ({
  listForVariant: vi.fn(),
  listForTemplates: vi.fn(),
  listIntegrations: vi.fn(),
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return {
    ...actual,
    runTemplatesAPI: { listForVariant: api.listForVariant },
    triggerRulesAPI: { listForTemplates: api.listForTemplates },
    ciIntegrationsAPI: { list: api.listIntegrations },
  }
})

vi.mock('@/hooks/useAppContext', () => ({
  useAppContext: () => ({ allVariants: [{ id: 'v-1', name: 'Staging' }] }),
  useAppContextOptional: () => ({ allVariants: [{ id: 'v-1', name: 'Staging' }] }),
}))

vi.mock('@/hooks/useConfirm', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/hooks/useToast', () => ({ useToast: () => vi.fn() }))

vi.mock('@/components/RunTemplatePoolList', () => ({
  RunTemplatePoolList: (props: { pool: string }) => (
    <div data-testid="pool-list" data-pool={props.pool} />
  ),
}))

const { VariantTriggerRulesDrawer } = await import('../VariantTriggerRulesDrawer')

beforeEach(() => {
  api.listForVariant.mockReset().mockResolvedValue([
    { id: 'tpl-ci', name: 'On every deploy', kind: 'replay' },
  ])
  api.listForTemplates.mockReset().mockResolvedValue([])
  api.listIntegrations.mockReset().mockResolvedValue([])
})

function renderDrawer() {
  return render(
    <VariantTriggerRulesDrawer
      appId="app-1"
      variantId="v-1"
      githubRepoIdentifier="acme/checkout"
      onClose={vi.fn()}
    />,
  )
}

describe('VariantTriggerRulesDrawer — CI owns its own settings', () => {
  it('loads only the settings CI rules can use', async () => {
    renderDrawer()
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalled())
    expect(api.listForVariant).toHaveBeenCalledWith('v-1', 'ci')
  })

  it('shows that list inside the connection, scoped to the same pool', async () => {
    renderDrawer()
    const list = await screen.findByTestId('pool-list')
    expect(list).toHaveAttribute('data-pool', 'ci')
  })
})
