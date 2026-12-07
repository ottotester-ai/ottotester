/**
 * The scope-filter builder on a GitHub binding: it writes GitHub search,
 * shows the count and the refusal from the shared preview, opens text it
 * can't show in the Advanced view unchanged, re-runs its lookups for the
 * selected repositories (throwing away late replies), and marks saved names
 * no repository has. Jira's builder keeps its own fields and makes no value
 * check.
 */
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { chooseOption, optionLabels, selectButtons, selectedLabel, selectedValue } from '@/__tests__/chooseOption'

const api = {
  previewIssueSourceFilter: vi.fn(),
  suggestIssueSourceLabels: vi.fn(),
  searchIssueSourceUsers: vi.fn(),
  getIssueSourceVersions: vi.fn(),
  getIssueSourcePriorities: vi.fn(),
  checkIssueSourceFilterValues: vi.fn(),
}
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/api')
  return { ...actual, applicationsAPI: { ...(actual.applicationsAPI as object), ...api } }
})

const { ScopeFilterBuilder } = await import('@/components/ScopeFilterBuilder')
const { getScopeFilterTranslator } = await import('@/lib/scopeFilter')
const GITHUB = getScopeFilterTranslator('github-search')!
const JQL = getScopeFilterTranslator('jql')!

beforeEach(() => {
  vi.clearAllMocks()
  api.previewIssueSourceFilter.mockResolvedValue({ count: 34 })
  api.getIssueSourceVersions.mockResolvedValue([{ id: '1', name: 'v2' }, { id: '2', name: 'v3' }])
  api.getIssueSourcePriorities.mockResolvedValue([])
  api.checkIssueSourceFilterValues.mockResolvedValue({})
  api.suggestIssueSourceLabels.mockResolvedValue([])
  api.searchIssueSourceUsers.mockResolvedValue([])
})

function renderBuilder(props: Partial<Parameters<typeof ScopeFilterBuilder>[0]> = {}) {
  const onChange = vi.fn()
  const onValidityChange = vi.fn()
  const all = {
    translator: GITHUB,
    projectsWord: 'repositories',
    appId: 'app-1',
    connectionId: 'c-gh',
    projectKeys: ['101', '102'],
    issueTypeIds: [],
    value: '',
    onChange,
    onValidityChange,
    classifierWord: 'label',
    ...props,
  }
  const utils = render(<ScopeFilterBuilder {...all} />)
  return { ...utils, onChange, onValidityChange, props: all }
}

describe('ScopeFilterBuilder — a GitHub binding', () => {
  it('shows a saved assignee by login when no name was looked up', async () => {
    renderBuilder({ value: 'assignee:octocat' })
    expect(await screen.findByText('octocat')).toBeInTheDocument()
    expect(screen.queryByText('Unknown user')).toBeNull()
  })

  it('reopens a saved rule as conditions and shows its count', async () => {
    const saved = 'is:open AND (label:"area:auth" OR label:ui) AND no:assignee AND created:>2026-09-01'
    const { onChange } = renderBuilder({ value: saved })
    expect(screen.getByText('Advanced — edit as GitHub search')).toBeInTheDocument()
    expect(screen.getByText(saved)).toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(saved)
    expect(selectButtons().some((b) => selectedLabel(b) === 'is unassigned')).toBe(true)
    expect(await screen.findByText('✓ About 34 issues match right now.')).toBeInTheDocument()
    expect(api.previewIssueSourceFilter).toHaveBeenCalledWith('app-1', expect.objectContaining({ projectKeys: ['101', '102'], scopeFilter: saved }))
    expect(screen.getByText(/Leave empty to include every mapped label in the repositories above\./)).toBeInTheDocument()
  })

  it('writes State as is:open from its short list', async () => {
    const { onChange } = renderBuilder()
    fireEvent.click(screen.getByRole('button', { name: '+ Add condition' }))
    await chooseOption(screen.getByLabelText('Field'), 'state')
    expect(selectedValue(screen.getByLabelText('Comparison'))).toBe('is')
    await chooseOption(screen.getByLabelText('State value'), 'Open')
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('is:open'))
  })

  it('clears a picked value back to Pick one…', async () => {
    const { onChange } = renderBuilder()
    fireEvent.click(screen.getByRole('button', { name: '+ Add condition' }))
    await chooseOption(screen.getByLabelText('Field'), 'state')
    await chooseOption(screen.getByLabelText('State value'), 'Open')
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('is:open'))
    await chooseOption(screen.getByLabelText('State value'), '')
    expect(selectedLabel(screen.getByLabelText('State value'))).toBe('Pick one…')
    await waitFor(() => expect(onChange).not.toHaveBeenLastCalledWith('is:open'))
  })

  it('opens a filter the builder cannot show in the Advanced view, exactly as saved', async () => {
    const saved = 'label:a label:b comments:>5'
    const { onChange } = renderBuilder({ value: saved })
    expect(screen.getByLabelText('Scope filter (GitHub search)')).toHaveValue(saved)
    expect(onChange).toHaveBeenLastCalledWith(saved)
  })

  it('shows a refused filter in the red line and blocks saving', async () => {
    api.previewIssueSourceFilter.mockRejectedValue(new Error('The filter can only narrow the repositories this app uses.'))
    const { onValidityChange } = renderBuilder({ value: 'repo:acme-co/payments is:open' })
    expect(await screen.findByText('✕ The filter can only narrow the repositories this app uses.')).toBeInTheDocument()
    await waitFor(() => expect(onValidityChange).toHaveBeenLastCalledWith(false))
  })

  it('warns on a filter that matches nothing, and still lets it save', async () => {
    api.previewIssueSourceFilter.mockResolvedValue({ count: 0 })
    const { onValidityChange } = renderBuilder({ value: 'label:none-such' })
    expect(await screen.findByText('⚠ This filter matches 0 issues right now.')).toBeInTheDocument()
    expect(onValidityChange).toHaveBeenLastCalledWith(true)
  })

  it('marks saved names no repository has, and ones it could not check, without changing the filter', async () => {
    api.checkIssueSourceFilterValues.mockImplementation(async (_app: string, input: { field: string }) =>
      input.field === 'versions'
        ? { v2: 'found', 'v1-beta': 'missing', launch: 'unknown' }
        : { ui: 'found' })
    const saved = '(milestone:v2 OR milestone:v1-beta OR milestone:launch) AND label:ui'
    const { onChange } = renderBuilder({ value: saved })
    expect(await screen.findByText('v1-beta · not found')).toBeInTheDocument()
    expect(screen.getByText('launch · couldn’t check')).toBeInTheDocument()
    expect(screen.getByText('v2')).toBeInTheDocument()
    expect(api.checkIssueSourceFilterValues).toHaveBeenCalledWith('app-1', {
      connectionId: 'c-gh', projectKeys: ['101', '102'], field: 'versions', names: ['v2', 'v1-beta', 'launch'],
    })
    expect(api.checkIssueSourceFilterValues).toHaveBeenCalledWith('app-1', expect.objectContaining({ field: 'labels', names: ['ui'] }))
    expect(onChange).toHaveBeenLastCalledWith(saved)
  })

  it('re-runs the label search for the new repositories, throws away a late reply, and clears with none left', async () => {
    let releaseOld: (v: string[]) => void = () => {}
    api.suggestIssueSourceLabels.mockImplementation((_a: string, _c: string, _q: string, keys: string[]) =>
      keys.includes('101') ? new Promise<string[]>((r) => { releaseOld = r }) : Promise.resolve(['checkout-only']))
    const { rerender, props } = renderBuilder({ value: 'label:x', projectKeys: ['101'] })
    const input = screen.getByLabelText('+ label')
    // A person types into a focused box; the list opens for one.
    act(() => input.focus())
    fireEvent.change(input, { target: { value: 'c' } })
    await waitFor(() => expect(api.suggestIssueSourceLabels).toHaveBeenCalledWith('app-1', 'c-gh', 'c', ['101']))

    // The admin swaps the repository before the first reply arrives.
    rerender(<ScopeFilterBuilder {...props} projectKeys={['102']} />)
    await waitFor(() => expect(api.suggestIssueSourceLabels).toHaveBeenCalledWith('app-1', 'c-gh', 'c', ['102']))
    expect(await screen.findByText('checkout-only')).toBeInTheDocument()
    await act(async () => { releaseOld(['storefront-only']) })
    expect(screen.queryByText('storefront-only')).toBeNull()
    expect(screen.getByText('checkout-only')).toBeInTheDocument()

    // No repository left: nothing to suggest.
    rerender(<ScopeFilterBuilder {...props} projectKeys={[]} />)
    await waitFor(() => expect(screen.queryByText('checkout-only')).toBeNull())
  })

  it('reloads milestones for the new repositories and ignores a late reply for the old ones', async () => {
    let releaseOld: (v: Array<{ id: string; name: string }>) => void = () => {}
    api.getIssueSourceVersions.mockImplementation((_a: string, _c: string, keys: string[]) =>
      keys.includes('101') ? new Promise((r) => { releaseOld = r }) : Promise.resolve([{ id: '9', name: 'checkout-v1' }]))
    const { rerender, props } = renderBuilder({ value: 'milestone:checkout-v1', projectKeys: ['101'] })
    rerender(<ScopeFilterBuilder {...props} projectKeys={['102']} />)
    await waitFor(() => expect(api.getIssueSourceVersions).toHaveBeenCalledWith('app-1', 'c-gh', ['102']))
    await act(async () => { releaseOld([{ id: '1', name: 'storefront-v9' }]) })
    fireEvent.click(screen.getByLabelText('Milestone values'))
    expect(screen.queryByText('storefront-v9')).toBeNull()
    expect(screen.getByText('+ milestone')).toBeInTheDocument()
  })
})

describe('ScopeFilterBuilder — review fixes', () => {
  it("clears the old repositories' suggestions at once, before the new search replies", async () => {
    api.suggestIssueSourceLabels.mockImplementation((_a: string, _c: string, _q: string, keys: string[]) =>
      keys.includes('101') ? Promise.resolve(['storefront-only']) : new Promise<string[]>(() => {}))
    const { rerender, props, onChange } = renderBuilder({ value: 'label:x', projectKeys: ['101'] })
    act(() => screen.getByLabelText('+ label').focus())
    fireEvent.change(screen.getByLabelText('+ label'), { target: { value: 's' } })
    expect(await screen.findByText('storefront-only')).toBeInTheDocument()

    // Swap the repository; the new search never replies in this test.
    rerender(<ScopeFilterBuilder {...props} projectKeys={['102']} />)
    expect(screen.queryByText('storefront-only')).toBeNull()
    await waitFor(() => expect(api.suggestIssueSourceLabels).toHaveBeenCalledWith('app-1', 'c-gh', 's', ['102']))
    expect(screen.queryByText('storefront-only')).toBeNull()
    expect(onChange).toHaveBeenLastCalledWith('label:x')
  })

  it('marks a missing label in a filter shown as text, without changing the text', async () => {
    api.checkIssueSourceFilterValues.mockResolvedValue({ retired: 'missing' })
    const saved = 'label:retired comments:>5'
    const { onChange } = renderBuilder({ value: saved })
    expect(screen.getByLabelText('Scope filter (GitHub search)')).toHaveValue(saved)
    expect(await screen.findByText('retired · not found')).toBeInTheDocument()
    expect(api.checkIssueSourceFilterValues).toHaveBeenCalledWith('app-1', {
      connectionId: 'c-gh', projectKeys: ['101', '102'], field: 'labels', names: ['retired'],
    })
    expect(screen.getByLabelText('Scope filter (GitHub search)')).toHaveValue(saved)
    expect(onChange).toHaveBeenLastCalledWith(saved)
  })

  it("says couldn't check for a filter shown as text when a repository read fails", async () => {
    api.checkIssueSourceFilterValues.mockImplementation(async (_a: string, input: { field: string }) =>
      input.field === 'versions' ? { 'v1-beta': 'unknown' } : { 'area: auth': 'found' })
    renderBuilder({ value: '-label:"area: auth" milestone:v1-beta comments:>5' })
    expect(await screen.findByText('v1-beta · couldn’t check')).toBeInTheDocument()
    expect(screen.queryByText(/area: auth ·/)).toBeNull()
  })

  it("shows no marks in Jira's Advanced view", async () => {
    const saved = 'labels in ("retired") ORDER BY created'
    renderBuilder({ translator: JQL, value: saved, projectKeys: ['SHOP'], classifierWord: undefined, projectsWord: 'projects' })
    expect(screen.getByLabelText('Scope filter (JQL)')).toHaveValue(saved)
    await new Promise((r) => setTimeout(r, 500))
    expect(api.checkIssueSourceFilterValues).not.toHaveBeenCalled()
    expect(screen.queryByText(/not found|couldn’t check/)).toBeNull()
  })
})

describe('ScopeFilterBuilder — a Jira binding is unchanged', () => {
  it("keeps Jira's fields, wording and output, and checks no saved values", async () => {
    const saved = 'statusCategory not in ("Done") AND labels in ("web") AND updated >= -30d'
    const { onChange } = renderBuilder({ translator: JQL, value: saved, projectKeys: ['SHOP'], classifierWord: undefined, projectsWord: 'projects' })
    expect(screen.getByText('Advanced — edit as JQL')).toBeInTheDocument()
    expect(selectButtons().some((b) => optionLabels(b).includes('is not any of'))).toBe(true)
    expect(selectButtons().some((b) => optionLabels(b).includes('in the last'))).toBe(true)
    expect(screen.getByText(/Leave empty to include every mapped type in the projects above\./)).toBeInTheDocument()
    expect(onChange).toHaveBeenLastCalledWith(saved)
    await screen.findByText('✓ About 34 issues match right now.')
    expect(api.checkIssueSourceFilterValues).not.toHaveBeenCalled()
  })
})

describe('ScopeFilterBuilder — a date condition', () => {
  it('writes Created after a date once it is typed in full', async () => {
    const user = userEvent.setup()
    const { onChange } = renderBuilder()
    fireEvent.click(screen.getByRole('button', { name: '+ Add condition' }))
    await chooseOption(screen.getByLabelText('Field'), 'created')
    await chooseOption(screen.getByLabelText('Comparison'), 'after')
    const date = screen.getAllByRole('group', { name: 'Date' })[0]!
    await user.click(within(date).getByRole('spinbutton', { name: /^month/ }))
    await user.keyboard('0901')
    expect(screen.getByText('Finish each condition (pick a value) to see how many issues match.')).toBeInTheDocument()
    await user.keyboard('2026')
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('created:>2026-09-01'))
  })
})

describe('ScopeFilterBuilder — the label picker', () => {
  it('adds a suggested label with the keyboard, and clears the box', async () => {
    const user = userEvent.setup()
    api.suggestIssueSourceLabels.mockResolvedValue(['checkout', 'checkout-v2'])
    const { onChange } = renderBuilder({ value: 'label:x', projectKeys: ['101'] })
    const box = screen.getByRole('combobox', { name: '+ label' })
    await user.type(box, 'check')
    await screen.findByRole('option', { name: 'checkout-v2' })
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('(label:x OR label:checkout-v2)'))
    expect(box).toHaveValue('')
  })

  it('offers the typed text as its own label', async () => {
    const user = userEvent.setup()
    api.suggestIssueSourceLabels.mockResolvedValue([])
    const { onChange } = renderBuilder({ value: 'label:x', projectKeys: ['101'] })
    await user.type(screen.getByRole('combobox', { name: '+ label' }), 'brand-new')
    await user.click(await screen.findByRole('option', { name: 'Add “brand-new”' }))
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith('(label:x OR label:brand-new)'))
  })
})
