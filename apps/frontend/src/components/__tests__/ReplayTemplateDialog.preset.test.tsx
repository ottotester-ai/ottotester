/**
 * Opening the replay settings FOR a suite.
 *
 * The Run Suite button opens this dialog aimed at the suite it sits on,
 * rather than at whatever the template last saved. `presetSuiteId` is how
 * it says so.
 *
 * The prop is INITIAL ONLY: it seeds the `whichTests` initializer and
 * nothing watches it afterwards. That is safe because every caller mounts
 * this dialog to open it, and it is why the new caller has to key its
 * mount by the suite. The case below pins that contract so a later reader
 * does not assume a live prop.
 *
 * The rest of this file is about the three callers that do NOT pass it —
 * the Runs page launch, and creating and editing from the settings list.
 * Their behavior has to be untouched, and asserting that here rather than
 * from the new caller's test is the point: this is where the default lives.
 */
import { render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { ConfirmProvider } from '@/hooks/useConfirm'
import { ToastProvider } from '@/hooks/useToast'
import { selectedValue } from '@/__tests__/chooseOption'

const api = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), getTestCases: vi.fn() }))

vi.mock('@/lib/api', () => ({
  replayTemplatesAPI: { create: api.create, update: api.update },
  testPlansAPI: { getTestCases: api.getTestCases },
}))

const { ReplayTemplateDialog } = await import('../ReplayTemplateDialog.js')

function Providers({ children }: { children: ReactNode }) {
  return <ConfirmProvider><ToastProvider>{children}</ToastProvider></ConfirmProvider>
}

const SUITES = [
  { id: 'suite-checkout', name: 'Checkout Suite' },
  { id: 'suite-smoke', name: 'Smoke Suite' },
]

function renderDialog(props: Record<string, unknown> = {}) {
  return render(
    <Providers>
      <ReplayTemplateDialog
        template={null as never}
        variantId="v-1"
        applicationId="app-1"
        suites={SUITES as never}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        {...(props as Partial<ComponentProps<typeof ReplayTemplateDialog>>)}
      />
    </Providers>,
  )
}

function whichTests(): HTMLElement {
  return screen.getByLabelText('Which tests')
}

beforeEach(() => {
  api.create.mockReset().mockResolvedValue({})
  api.update.mockReset().mockResolvedValue({})
  api.getTestCases.mockReset().mockResolvedValue([])
})

describe('opened for a suite', () => {
  it('opens on that suite', () => {
    renderDialog({ presetSuiteId: 'suite-smoke' })
    expect(selectedValue(whichTests())).toBe('suite-smoke')
  })

  it('wins over the template’s own saved suite', () => {
    // The operator pressed Run on THIS suite. Showing them the template's
    // choice instead would answer a question they did not ask.
    renderDialog({
      template: { name: 'Nightly', suiteId: 'suite-checkout' },
      presetSuiteId: 'suite-smoke',
    })
    expect(selectedValue(whichTests())).toBe('suite-smoke')
  })

  it('wins over a saved list of picked tests', () => {
    // A saved id list would otherwise open as "Specific tests…", which at
    // run time silently beats the suite. Opening for a suite has to mean
    // the suite.
    renderDialog({
      template: { name: 'Nightly', testCaseIds: ['tc-1', 'tc-2'] },
      presetSuiteId: 'suite-smoke',
    })
    expect(selectedValue(whichTests())).toBe('suite-smoke')
  })

  it('ignores a suite it does not know, rather than showing an empty choice', () => {
    renderDialog({ presetSuiteId: 'suite-deleted' })
    expect(selectedValue(whichTests())).toBe('__all__')
  })

  it('is initial only, so a caller must remount to change it', () => {
    // Pinned deliberately. Nothing watches this prop, which is safe only
    // because every caller mounts the dialog to open it. A caller that
    // reuses one mount across two suites must key it, and this is the
    // behavior that makes that necessary.
    const { rerender } = renderDialog({ presetSuiteId: 'suite-smoke' })
    rerender(
      <Providers>
        <ReplayTemplateDialog
          template={null as never}
          variantId="v-1"
          applicationId="app-1"
          suites={SUITES as never}
          onClose={vi.fn()}
          onSaved={vi.fn()}
          presetSuiteId="suite-checkout"
        />
      </Providers>,
    )
    expect(selectedValue(whichTests())).toBe('suite-smoke')
  })
})

describe('the callers that do not pass it', () => {
  it('creating a setting still opens on all tests', () => {
    // The settings list mounts this with `template={null}`.
    renderDialog()
    expect(selectedValue(whichTests())).toBe('__all__')
  })

  it('editing a suite-bound template still opens on its suite', () => {
    renderDialog({ template: { name: 'Nightly', suiteId: 'suite-checkout' } })
    expect(selectedValue(whichTests())).toBe('suite-checkout')
  })

  it('editing a template with picked tests still opens on Specific tests', () => {
    renderDialog({ template: { name: 'Nightly', testCaseIds: ['tc-1'] } })
    expect(selectedValue(whichTests())).toBe('__pick__')
  })

  it('still falls back to all tests for a suite that no longer exists', () => {
    renderDialog({ template: { name: 'Nightly', suiteId: 'suite-deleted' } })
    expect(selectedValue(whichTests())).toBe('__all__')
  })
})
