/**
 * `RunTemplatePoolList`.
 *
 * The list is what makes the pool split visible: a pool's settings appear
 * where that pool is managed, and nowhere else. So the contract worth
 * pinning is that every read and every create carries the pool — a list
 * that forgot the argument would quietly show the manual settings a
 * schedule must not be able to edit, which is the collision this whole
 * meta removes, and it would look completely normal on screen.
 */
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const api = vi.hoisted(() => ({ listForVariant: vi.fn() }))
const opened = vi.hoisted(() => ({
  replay: null as null | Record<string, unknown>,
  generation: null as null | Record<string, unknown>,
}))

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, runTemplatesAPI: { listForVariant: api.listForVariant } }
})

vi.mock('@/components/ReplayTemplateDialog', () => ({
  ReplayTemplateDialog: (props: Record<string, unknown>) => {
    opened.replay = props
    return <div data-testid="replay-editor" />
  },
}))
vi.mock('@/components/ResumeTemplateDialog', () => ({
  ResumeTemplateDialog: () => <div data-testid="resume-editor" />,
}))
vi.mock('@/components/TestAuthoringTemplateDialog', () => ({
  TestAuthoringTemplateDialog: (props: Record<string, unknown>) => {
    opened.generation = props
    return <div data-testid="generation-editor" />
  },
}))

const { RunTemplatePoolList } = await import('../RunTemplatePoolList')

const ROWS = [
  { id: 'tpl-1', kind: 'replay', name: 'Nightly regression', pool: 'scheduler', browser: 'chromium', healOnFailure: true },
  { id: 'tpl-2', kind: 'generation', name: 'Weekly explore', pool: 'scheduler', maxTestCases: 5 },
]

beforeEach(() => {
  opened.replay = null
  opened.generation = null
  api.listForVariant.mockReset().mockResolvedValue(ROWS)
})

function renderList(props: Partial<React.ComponentProps<typeof RunTemplatePoolList>> = {}) {
  return render(
    <RunTemplatePoolList
      variantId="v-1"
      applicationId="app-1"
      pool="scheduler"
      heading="Run settings schedules can use"
      emptyHint="No settings here yet."
      {...props}
    />,
  )
}

describe('RunTemplatePoolList', () => {
  it('asks for one pool, not the whole variant', async () => {
    renderList()
    await waitFor(() => expect(api.listForVariant).toHaveBeenCalledWith('v-1', 'scheduler'))
  })

  it('names each setting and what it does', async () => {
    renderList()
    expect(await screen.findByText('Nightly regression')).toBeInTheDocument()
    // Enough to tell two rows apart without opening either.
    expect(screen.getByText(/All tests · chromium · fixes failures/)).toBeInTheDocument()
    expect(screen.getByText(/Suggests new tests · up to 5/)).toBeInTheDocument()
  })

  it('says what is already using each one', async () => {
    renderList({ usageCountFor: (id) => (id === 'tpl-1' ? 2 : 0), usageNoun: 'schedule' })
    expect(await screen.findByText('Used by 2 schedules')).toBeInTheDocument()
    expect(screen.getByText('No schedules use this yet')).toBeInTheDocument()
  })

  it('says what to do when the pool is empty', async () => {
    api.listForVariant.mockResolvedValue([])
    renderList({ emptyHint: 'No settings here yet. Add one, then press Schedule on it.' })
    expect(await screen.findByText(/Add one, then press Schedule on it/)).toBeInTheDocument()
  })

  it('creates into its own pool', async () => {
    renderList()
    await screen.findByText('Nightly regression')
    await userEvent.click(screen.getByRole('button', { name: /^New$/ }))

    // Without this the new settings land in the manual pool and never show
    // up in the list the operator just added them to.
    await waitFor(() => expect(opened.replay?.pool).toBe('scheduler'))
    expect(opened.replay?.template).toBeNull()
  })

  it('opens each kind in its own editor', async () => {
    renderList()
    await userEvent.click(await screen.findByText('Nightly regression'))
    expect(await screen.findByTestId('replay-editor')).toBeInTheDocument()
    expect((opened.replay?.template as { id: string }).id).toBe('tpl-1')
  })

  it('opens a generation row in the authoring editor, not the replay one', async () => {
    // The pool holds whatever the migration put in it, which is not always
    // replay. Routing every row to one editor would show the wrong fields.
    renderList()
    await userEvent.click(await screen.findByText('Weekly explore'))
    expect(await screen.findByTestId('generation-editor')).toBeInTheDocument()
  })

  it('offers the row action the caller asked for', async () => {
    const onClick = vi.fn()
    renderList({ rowAction: { label: 'Schedule', title: 'Run on a timetable', onPress: onClick } })
    await userEvent.click((await screen.findAllByRole('button', { name: /^Schedule$/ }))[0])
    expect(onClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'tpl-1' }))
  })

  it('names a resume template stages in words, not code', async () => {
    // This branch had no fixture at all, which is how it went on printing
    // `generate, execute, heal` — the internal words — on a screen an
    // operator reads. Both surfaces that render this list show it.
    api.listForVariant.mockResolvedValue([
      { id: 'tpl-3', kind: 'resume', name: 'Finish the backlog', pool: 'scheduler',
        phaseFilter: ['generate', 'execute', 'heal'] },
    ])
    renderList()
    expect(await screen.findByText(/Generate → Run → Heal/)).toBeInTheDocument()
    expect(screen.queryByText(/execute/)).toBeNull()
  })
})
