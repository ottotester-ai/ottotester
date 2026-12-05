/**
 * ReplayTemplateDialog — "Create issue on failure" is offered when the app
 * has a failed-test repository picked in its settings, and says where to
 * pick one when it hasn't. The app is read from context, so no caller has
 * to pass it.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'

const h = vi.hoisted(() => ({ apps: [] as unknown[] }))

vi.mock('@/hooks/useAppContext', () => ({
  useAppContextOptional: () => ({ apps: h.apps }),
}))
vi.mock('@/lib/api', () => ({
  replayTemplatesAPI: { create: vi.fn().mockResolvedValue({}), update: vi.fn().mockResolvedValue({}) },
  applicationsAPI: {
    getFailedTestRepositoryOptions: vi.fn().mockResolvedValue({ connectionId: 'gh-1', repos: [{ id: '22', key: '22', name: 'acme/shop-web' }] }),
  },
}))

const { ReplayTemplateDialog } = await import('../ReplayTemplateDialog.js')

function Providers({ children }: { children: ReactNode }) {
  return <ConfirmProvider><ToastProvider>{children}</ToastProvider></ConfirmProvider>
}

function renderDialog() {
  render(
    <Providers>
      <ReplayTemplateDialog template={null} variantId="v-1" applicationId="app-1" suites={[]} onClose={() => {}} onSaved={() => {}} />
    </Providers>,
  )
}

function issueBox() {
  return screen.getByText('Create issue on failure').closest('label')!.querySelector('button, input')!
}

beforeEach(() => { h.apps = [] })

describe('ReplayTemplateDialog — Create issue on failure', () => {
  it('is offered, naming the repository, when the app has one picked', async () => {
    h.apps = [{ id: 'app-1', failedTestRepositoryId: '22' }]
    renderDialog()
    expect(issueBox()).not.toBeDisabled()
    expect(await screen.findByText(/acme\/shop-web/)).toBeInTheDocument()
    expect(screen.queryByText(/Pick a repository in the app's settings first/)).toBeNull()
  })

  it("is off with a pointer to the app's settings when none is picked", () => {
    h.apps = [{ id: 'app-1' }]
    renderDialog()
    expect(issueBox()).toBeDisabled()
    expect(screen.getByText(/Pick a repository in the app's settings first, under "When a test fails, open a GitHub issue in"\./)).toBeInTheDocument()
  })
})
