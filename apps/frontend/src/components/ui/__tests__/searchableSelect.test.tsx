/**
 * SearchableSelect — keyboard + filter behavior in isolation.
 *
 * The Models-page tests cover the full integration (picker drives the
 * save body). These tests pin the primitive's behavior so a future
 * refactor / extraction doesn't silently regress the contract.
 *
 * Covered:
 *   - Trigger opens the popover and focuses the search input.
 *   - Substring filter is case-insensitive against the option label.
 *   - Group headers render and survive the filter when any option
 *     under them matches; a header with zero surviving children
 *     drops out.
 *   - ↑/↓ moves the highlight; Enter commits the highlighted option and
 *     closes; Esc closes without committing.
 *   - "No matches" appears when the filter empties the list.
 *   - An ungrouped option (no `group` field) renders above the
 *     grouped options without a header — the orphan-row case on the
 *     model picker.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, it, expect } from 'vitest'
import userEvent from '@testing-library/user-event'
import { closeLayerWithEscape, waitForLayerFocus } from '@/__tests__/popupLayer'
import { SearchableSelect, soleMatch, type SearchableSelectOption } from '../searchableSelect'

function Harness({
  options,
  groups,
  initialValue = '',
  facets,
  defaultFacet,
  pickSoleMatch,
}: {
  options: readonly SearchableSelectOption[]
  groups?: readonly { key: string; label: string }[]
  initialValue?: string
  facets?: readonly { key: string; label: string }[]
  defaultFacet?: string
  pickSoleMatch?: boolean
}) {
  const [v, setV] = useState(initialValue)
  return (
    <div>
      <SearchableSelect
        value={v}
        onChange={setV}
        options={options}
        groups={groups}
        facets={facets}
        defaultFacet={defaultFacet}
        pickSoleMatch={pickSoleMatch}
        aria-label="test picker"
        placeholder="Pick one"
        searchPlaceholder="Search…"
      />
      <div data-testid="current-value">{v}</div>
    </div>
  )
}

/** Open the picker with a real click, and wait for the search box inside
 * its popover to have focus. Returns the list. */
async function openPicker(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByLabelText('test picker'))
  await waitForLayerFocus(() => screen.queryByRole('dialog'))
  return screen.getByRole('listbox')
}

const PROVIDER_OPTIONS: readonly SearchableSelectOption[] = [
  { value: 'openai:gpt-4o', label: 'openai:gpt-4o', group: 'openai' },
  { value: 'openai:gpt-4o-mini', label: 'openai:gpt-4o-mini', group: 'openai' },
  { value: 'anthropic:claude-3-5-sonnet', label: 'anthropic:claude-3-5-sonnet', group: 'anthropic' },
  { value: 'anthropic:claude-3-5-haiku', label: 'anthropic:claude-3-5-haiku', group: 'anthropic' },
  { value: 'google:gemini-2.0-flash', label: 'google:gemini-2.0-flash', group: 'google' },
]

const PROVIDER_GROUPS = [
  { key: 'anthropic', label: 'anthropic' },
  { key: 'google', label: 'google' },
  { key: 'openai', label: 'openai' },
]

describe('SearchableSelect', () => {
  it('opens the popover and focuses the search input on trigger click', async () => {
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    const trigger = screen.getByLabelText('test picker')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    const search = await screen.findByPlaceholderText('Search…')
    // The focus moves via requestAnimationFrame so the input is mounted
    // before .focus() runs — assert with a waitFor to let the rAF tick.
    await waitFor(() => expect(search).toBe(document.activeElement))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
  })

  it('its trigger is a button that opens a list, as a select trigger is, and the keyboard opens it', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    const trigger = screen.getByRole('button', { name: 'test picker' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    await waitForLayerFocus(() => screen.queryByRole('dialog'))
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
  })

  it('filters options by case-insensitive substring on the label', async () => {
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const search = await screen.findByPlaceholderText('Search…')
    fireEvent.change(search, { target: { value: 'HAIKU' } })
    const listbox = screen.getByRole('listbox')
    const labels = within(listbox)
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('claude-3-5-haiku'))).toBe(true)
    expect(labels.some((t) => t.includes('gpt-4o'))).toBe(false)
    expect(labels.some((t) => t.includes('gemini'))).toBe(false)
  })

  it('renders group headers and drops empty ones after a filter', async () => {
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const listbox = screen.getByRole('listbox')
    // All three group headers visible before any filter.
    let headers = Array.from(listbox.querySelectorAll('[role="presentation"]'))
      .map((el) => el.textContent?.toLowerCase() ?? '')
    expect(headers).toContain('openai')
    expect(headers).toContain('anthropic')
    expect(headers).toContain('google')
    const search = screen.getByPlaceholderText('Search…')
    fireEvent.change(search, { target: { value: 'claude' } })
    await waitFor(() => {
      headers = Array.from(listbox.querySelectorAll('[role="presentation"]'))
        .map((el) => el.textContent?.toLowerCase() ?? '')
      // Only the anthropic header survives — the others have no
      // surviving options under them.
      expect(headers).toContain('anthropic')
      expect(headers).not.toContain('openai')
      expect(headers).not.toContain('google')
    })
  })

  it('↑/↓ moves the cursor and Enter commits', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    await openPicker(user)
    // Filter to a stable single-result set so the keyboard cursor is
    // unambiguous.
    await user.keyboard('sonnet')
    await user.keyboard('{ArrowDown}{Enter}')
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).toBeNull()
    })
    expect(screen.getByTestId('current-value').textContent).toBe(
      'anthropic:claude-3-5-sonnet',
    )
  })

  it('Esc closes without committing', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} initialValue="openai:gpt-4o" />)
    await openPicker(user)
    await closeLayerWithEscape(() => screen.queryByRole('dialog'))
    expect(screen.getByTestId('current-value').textContent).toBe('openai:gpt-4o')
  })

  it('shows a "No matches" affordance when the filter empties the list', async () => {
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const search = await screen.findByPlaceholderText('Search…')
    fireEvent.change(search, { target: { value: 'nope-no-such-model' } })
    const listbox = screen.getByRole('listbox')
    expect(within(listbox).getByText(/no matches/i)).toBeInTheDocument()
  })

  it('renders an ungrouped option above the grouped options (orphan case)', async () => {
    const orphan: SearchableSelectOption = {
      value: 'legacy:custom-model',
      label: 'legacy:custom-model (orphan)',
    }
    render(
      <Harness
        options={[orphan, ...PROVIDER_OPTIONS]}
        groups={PROVIDER_GROUPS}
        initialValue="legacy:custom-model"
      />,
    )
    fireEvent.click(screen.getByLabelText('test picker'))
    const listbox = await screen.findByRole('listbox')
    const options = within(listbox).getAllByRole('option')
    // The ungrouped orphan lands first because it ships in the
    // anonymous bucket which renders before any provider header.
    expect(options[0].textContent ?? '').toMatch(/legacy:custom-model/)
  })

  it('clicking an option commits and closes the popover', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    const listbox = await openPicker(user)
    const option = within(listbox)
      .getAllByRole('option')
      .find((o) => (o.textContent ?? '').includes('google:gemini-2.0-flash'))
    expect(option).toBeDefined()
    await user.click(option!)
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByTestId('current-value').textContent).toBe(
      'google:gemini-2.0-flash',
    )
  })

  it('keyboard-only operator can open from the trigger with ArrowDown', async () => {
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    const trigger = screen.getByLabelText('test picker')
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    // Popover opens, search input takes focus (via requestAnimationFrame).
    const search = await screen.findByPlaceholderText('Search…')
    await waitFor(() => expect(search).toBe(document.activeElement))
  })
})

describe('SearchableSelect — facets', () => {
  // Two facet-bearing "catalog" options plus a facet-exempt sentinel (no
  // `facets` field) that must stay visible under every facet.
  const FACET_OPTIONS: readonly SearchableSelectOption[] = [
    { value: '', label: '— (cascade to env)' }, // sentinel: no facets
    { value: 'anthropic:opus', label: 'anthropic:opus', group: 'anthropic', facets: ['otto-curated', 'frontier'] },
    { value: 'anthropic:haiku', label: 'anthropic:haiku', group: 'anthropic', facets: ['otto-curated', 'reads-images'] },
    { value: 'openai:gpt-x', label: 'openai:gpt-x', group: 'openai', facets: ['reads-images'] },
    { value: 'google:flash', label: 'google:flash', group: 'google', facets: [] }, // in catalog, no facet
  ]
  const FACETS = [
    { key: 'otto-curated', label: 'Otto Curated' },
    { key: 'frontier', label: 'Frontier' },
    { key: 'reads-images', label: 'Reads images' },
  ]

  function optionLabels() {
    return within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
  }

  it('opens on the default facet — only its members + facet-exempt options show', async () => {
    render(<Harness options={FACET_OPTIONS} facets={FACETS} defaultFacet="otto-curated" />)
    fireEvent.click(screen.getByLabelText('test picker'))
    await screen.findByRole('listbox')
    const labels = optionLabels()
    // Curated members + the facet-exempt sentinel.
    expect(labels.some((t) => t.includes('anthropic:opus'))).toBe(true)
    expect(labels.some((t) => t.includes('anthropic:haiku'))).toBe(true)
    expect(labels.some((t) => t.includes('cascade to env'))).toBe(true)
    // Not curated → hidden while the facet is active.
    expect(labels.some((t) => t.includes('openai:gpt-x'))).toBe(false)
    expect(labels.some((t) => t.includes('google:flash'))).toBe(false)
  })

  it('stays open, with focus in the search box, when a chip is pressed as Safari presses it', async () => {
    render(<Harness options={FACET_OPTIONS} facets={FACETS} defaultFacet="otto-curated" pickSoleMatch />)
    fireEvent.click(screen.getByLabelText('test picker'))
    await screen.findByRole('listbox')
    const search = screen.getByPlaceholderText('Search…')
    await waitFor(() => expect(document.activeElement).toBe(search))
    for (const name of [/Frontier/, /All Models/]) {
      const chip = screen.getByRole('button', { name })
      // Safari gives a pressed button no focus, so if the press were let
      // through, the search box would blur with no next element. Act that
      // out whenever the press isn't held back.
      const letThrough = fireEvent.mouseDown(chip)
      if (letThrough) fireEvent.blur(search, { relatedTarget: null })
      fireEvent.click(chip)
      expect(screen.getByRole('listbox')).toBeInTheDocument()
      expect(document.activeElement).toBe(search)
    }
  })

  it('shows per-chip counts (All Models counts only catalog rows, not the sentinel)', async () => {
    render(<Harness options={FACET_OPTIONS} facets={FACETS} defaultFacet="otto-curated" />)
    fireEvent.click(screen.getByLabelText('test picker'))
    await screen.findByRole('listbox')
    // JSX strips the newline between the label and its count span, so the
    // accessible name has no space (e.g. "Otto Curated2") — match with \s*.
    expect(screen.getByRole('button', { name: /Otto Curated\s*2/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Frontier\s*1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Reads images\s*2/ })).toBeInTheDocument()
    // 4 catalog rows carry a `facets` field; the sentinel does not.
    expect(screen.getByRole('button', { name: /All Models\s*4/ })).toBeInTheDocument()
  })

  it('clicking a facet chip narrows to that facet', async () => {
    render(<Harness options={FACET_OPTIONS} facets={FACETS} defaultFacet="otto-curated" />)
    fireEvent.click(screen.getByLabelText('test picker'))
    await screen.findByRole('listbox')
    fireEvent.click(screen.getByRole('button', { name: /Frontier\s*1/ }))
    await waitFor(() => {
      const labels = optionLabels()
      expect(labels.some((t) => t.includes('anthropic:opus'))).toBe(true) // frontier
      expect(labels.some((t) => t.includes('anthropic:haiku'))).toBe(false) // curated but not frontier
      expect(labels.some((t) => t.includes('cascade to env'))).toBe(true) // sentinel always
    })
  })

  it('search bypasses the active facet and spans the full catalog', async () => {
    render(<Harness options={FACET_OPTIONS} facets={FACETS} defaultFacet="otto-curated" />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const search = await screen.findByPlaceholderText('Search…')
    // gpt-x is NOT in the active "otto-curated" facet, but search must find it.
    fireEvent.change(search, { target: { value: 'gpt-x' } })
    await waitFor(() => {
      const labels = optionLabels()
      expect(labels.some((t) => t.includes('openai:gpt-x'))).toBe(true)
    })
  })

  it('"All Models" clears the facet and shows the whole catalog', async () => {
    render(<Harness options={FACET_OPTIONS} facets={FACETS} defaultFacet="otto-curated" />)
    fireEvent.click(screen.getByLabelText('test picker'))
    await screen.findByRole('listbox')
    fireEvent.click(screen.getByRole('button', { name: /All Models/ }))
    await waitFor(() => {
      const labels = optionLabels()
      expect(labels.some((t) => t.includes('openai:gpt-x'))).toBe(true)
      expect(labels.some((t) => t.includes('google:flash'))).toBe(true)
    })
  })

  it('renders an option\'s trailing adornment in its row', async () => {
    // The trailing slot is how the model picker shows each option's cost pill
    // while browsing. Generic here — any node, under the label.
    const options: readonly SearchableSelectOption[] = [
      { value: 'a', label: 'model-a', trailing: <span>badge-a</span> },
      { value: 'b', label: 'model-b' }, // no trailing → nothing extra
    ]
    render(<Harness options={options} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const listbox = await screen.findByRole('listbox')
    const rowA = within(listbox).getByRole('option', { name: /model-a/ })
    expect(within(rowA).getByText('badge-a')).toBeInTheDocument()
    // The option with no trailing carries no extra adornment.
    const rowB = within(listbox).getByRole('option', { name: /model-b/ })
    expect(within(rowB).queryByText('badge-a')).not.toBeInTheDocument()
  })
})

/**
 * Disabled options and hidden search text.
 *
 * Both exist for the person picker: a colleague who already holds what
 * you're granting must be visible (so searching for them answers the
 * question) but unpickable, and an admin who knows an email address but
 * not a name must still be able to find the row.
 */
describe('SearchableSelect — disabled options', () => {
  const WITH_DISABLED: readonly SearchableSelectOption[] = [
    { value: 'a', label: 'Ada Lovelace' },
    { value: 'b', label: 'Blocked Person', disabled: true },
    { value: 'c', label: 'Charles Babbage' },
  ]

  it('renders a disabled option but refuses to commit it on click', async () => {
    const user = userEvent.setup()
    render(<Harness options={WITH_DISABLED} />)
    await openPicker(user)

    const blocked = screen.getByText('Blocked Person')
    expect(blocked).toBeInTheDocument()
    await user.click(blocked)
    // Still nothing selected — the click was refused, not committed.
    expect(screen.getByTestId('current-value').textContent).toBe('')
  })

  it('marks the disabled option aria-disabled for assistive tech', async () => {
    render(<Harness options={WITH_DISABLED} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    await screen.findByPlaceholderText('Search…')

    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    const blocked = options.find((o) => o.textContent?.includes('Blocked Person'))
    expect(blocked?.getAttribute('aria-disabled')).toBe('true')
  })

  it('skips the disabled option when arrowing, so Enter can never commit it', async () => {
    const user = userEvent.setup()
    render(<Harness options={WITH_DISABLED} />)
    await openPicker(user)

    // The first ArrowDown lands on Ada; the next must land on Charles,
    // jumping over the disabled row between them.
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(screen.getByTestId('current-value').textContent).toBe('c')
  })
})

describe('SearchableSelect — hidden search text', () => {
  const WITH_SEARCH_TEXT: readonly SearchableSelectOption[] = [
    { value: 'u1', label: 'Ada Lovelace', searchText: 'ada@example.com' },
    { value: 'u2', label: 'Charles Babbage', searchText: 'charles@example.com' },
  ]

  it('matches on text that is not part of the visible label', async () => {
    render(<Harness options={WITH_SEARCH_TEXT} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const search = await screen.findByPlaceholderText('Search…')
    fireEvent.change(search, { target: { value: 'charles@ex' } })

    const labels = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('Charles Babbage'))).toBe(true)
    expect(labels.some((t) => t.includes('Ada Lovelace'))).toBe(false)
  })

  it('still matches the visible label', async () => {
    render(<Harness options={WITH_SEARCH_TEXT} />)
    fireEvent.click(screen.getByLabelText('test picker'))
    const search = await screen.findByPlaceholderText('Search…')
    fireEvent.change(search, { target: { value: 'lovelace' } })

    const labels = within(screen.getByRole('listbox'))
      .getAllByRole('option')
      .map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('Ada Lovelace'))).toBe(true)
    expect(labels.some((t) => t.includes('Charles Babbage'))).toBe(false)
  })
})

describe('SearchableSelect — an exact pasted name ranks first', () => {
  it('puts the exact match above longer names in earlier groups', async () => {
    const options: readonly SearchableSelectOption[] = [
      { value: 'aaa:zzz:mini-preview', label: 'aaa:zzz:mini-preview', group: 'aaa', facets: [] },
      { value: 'zzz:mini', label: 'zzz:mini', group: 'zzz', facets: [] },
    ]
    render(
      <Harness
        options={options}
        groups={[{ key: 'aaa', label: 'aaa' }, { key: 'zzz', label: 'zzz' }]}
        facets={[{ key: 'otto-curated', label: 'Otto Curated' }]}
      />,
    )
    fireEvent.click(screen.getByLabelText('test picker'))
    const search = await screen.findByPlaceholderText('Search…')
    fireEvent.change(search, { target: { value: 'zzz:mini' } })
    await waitFor(() => {
      const first = within(screen.getByRole('listbox')).getAllByRole('option')[0]!
      expect(first.textContent).toContain('zzz:mini')
      expect(first.textContent).not.toContain('preview')
    })
  })
})

/** The Assignments picker picks without Enter; every other picker
 * keeps today's behavior. */
describe('SearchableSelect — picking a sole match without Enter', () => {
  function SoleHarness({ onLeft }: { onLeft?: (text: string, count: number) => void }) {
    const [v, setV] = useState('')
    return (
      <div>
        <SearchableSelect
          value={v}
          onChange={setV}
          options={PROVIDER_OPTIONS}
          aria-label="test picker"
          searchPlaceholder="Search…"
          pickSoleMatch
          onSearchLeft={onLeft}
          searchHint={(_typed, sole) => (sole ? `names ${sole.value}` : null)}
        />
        <div data-testid="current-value">{v}</div>
        <button type="button">outside</button>
      </div>
    )
  }

  async function typeText(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
    await openPicker(user)
    await user.keyboard(text)
  }
  /** A click on the page outside the open list. */
  const clickOutside = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole('button', { name: 'outside', hidden: true }))

  it('picks the one option the text names when the list is left by a click outside', async () => {
    const user = userEvent.setup()
    const left: Array<[string, number]> = []
    render(<SoleHarness onLeft={(t, c) => left.push([t, c])} />)
    await typeText(user, 'haiku')
    expect(screen.getByTestId('search-hint')).toHaveTextContent('names anthropic:claude-3-5-haiku')
    await clickOutside(user)
    expect(screen.getByTestId('current-value')).toHaveTextContent('anthropic:claude-3-5-haiku')
    expect(left).toEqual([['haiku', 1]])
  })

  it('lets a full name win over the longer names that contain it', async () => {
    const user = userEvent.setup()
    render(<SoleHarness />)
    await typeText(user, 'OPENAI:GPT-4O')
    await clickOutside(user)
    expect(screen.getByTestId('current-value')).toHaveTextContent(/^openai:gpt-4o$/)
  })

  it('picks nothing and reports the count when the text matches several or none', async () => {
    const user = userEvent.setup()
    const left: Array<[string, number]> = []
    render(<SoleHarness onLeft={(t, c) => left.push([t, c])} />)
    await typeText(user, 'claude')
    await clickOutside(user)
    await typeText(user, 'zzz')
    await clickOutside(user)
    expect(screen.getByTestId('current-value')).toHaveTextContent(/^$/)
    expect(left).toEqual([['claude', 2], ['zzz', 0]])
  })

  it('picks when Tab leaves the whole picker, and not when it moves to a facet chip', async () => {
    function FacetHarness() {
      const [v, setV] = useState('')
      return (
        <div>
          <SearchableSelect
            value={v}
            onChange={setV}
            options={PROVIDER_OPTIONS.map((o) => ({ ...o, facets: ['all'] }))}
            facets={[{ key: 'all', label: 'Everything' }]}
            aria-label="test picker"
            searchPlaceholder="Search…"
            pickSoleMatch
          />
          <div data-testid="current-value">{v}</div>
          <button type="button">outside</button>
        </div>
      )
    }
    const user = userEvent.setup()
    render(<FacetHarness />)
    await openPicker(user)
    await user.keyboard('haiku')
    // Tab onto a facet chip: still inside the picker, nothing picked.
    await user.tab()
    expect(screen.getByRole('button', { name: /Everything/ })).toHaveFocus()
    expect(screen.getByTestId('current-value')).toHaveTextContent(/^$/)
    // On past the last chip, out of the picker: that is leaving.
    await user.tab()
    await user.tab()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByTestId('current-value')).toHaveTextContent('anthropic:claude-3-5-haiku')
  })

  it('does not pick again from the typing after an option is clicked', async () => {
    const user = userEvent.setup()
    render(<SoleHarness />)
    await typeText(user, 'gpt-4o')
    const listbox = screen.getByRole('listbox')
    const mini = within(listbox).getAllByRole('option').find((o) => (o.textContent ?? '').includes('gpt-4o-mini'))!
    await user.click(mini)
    // The list is gone; a click elsewhere then must not pick again.
    await clickOutside(user)
    expect(screen.getByTestId('current-value')).toHaveTextContent('openai:gpt-4o-mini')
  })

  it('never picks on Escape', async () => {
    const user = userEvent.setup()
    render(<SoleHarness />)
    await typeText(user, 'haiku')
    await closeLayerWithEscape(() => screen.queryByRole('dialog'))
    expect(screen.getByTestId('current-value')).toHaveTextContent(/^$/)
  })

  it('leaves a picker without the setting exactly as before: leaving picks nothing', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <Harness options={PROVIDER_OPTIONS} />
        <button type="button">outside</button>
      </div>,
    )
    await openPicker(user)
    await user.keyboard('haiku')
    await clickOutside(user)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByTestId('current-value')).toHaveTextContent(/^$/)
  })
})

describe('SearchableSelect — keyboard picks and the page around it', () => {
  it('picks the first match on Enter right after typing', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    await openPicker(user)
    await user.keyboard('claude{Enter}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByTestId('current-value').textContent).toBe('anthropic:claude-3-5-sonnet')
  })

  it('marks each option with its value as data-key, which Enter reads', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} />)
    const listbox = await openPicker(user)
    const keys = within(listbox).getAllByRole('option').map((o) => o.getAttribute('data-key'))
    expect(keys).toEqual(PROVIDER_OPTIONS.map((o) => o.value))
  })

  it('picks the first match on Enter after a deletion or a paste, as before', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    await openPicker(user)
    await user.keyboard('claudex{Backspace}{Enter}')
    expect(screen.getByTestId('current-value').textContent).toBe('anthropic:claude-3-5-sonnet')

    await openPicker(user)
    await user.paste('gemini')
    await user.keyboard('{Enter}')
    expect(screen.getByTestId('current-value').textContent).toBe('google:gemini-2.0-flash')
  })

  it('leaves Enter to an input method while it is composing text', async () => {
    const user = userEvent.setup()
    render(<Harness options={PROVIDER_OPTIONS} groups={PROVIDER_GROUPS} />)
    await openPicker(user)
    // An option is highlighted, so a plain Enter would pick it.
    await user.keyboard('claude{ArrowDown}')
    const search = screen.getByPlaceholderText('Search…')
    await waitFor(() => expect(search).toHaveAttribute('aria-activedescendant'))
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(screen.getByTestId('current-value').textContent).toBe('')
  })

  it('closes on Enter over the option already chosen, keeping it', async () => {
    const user = userEvent.setup()
    render(<Harness options={[{ value: 'a', label: 'alpha' }, { value: 'b', label: 'beta' }]} initialValue="b" />)
    await openPicker(user)
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByTestId('current-value').textContent).toBe('b')
  })

  // A Save beside the picker must take the click that closes the list, so
  // the page is not hidden or blocked while the list is open.
  it('leaves the page around it usable while the list is open', async () => {
    const user = userEvent.setup()
    function Page() {
      const [saved, setSaved] = useState(false)
      return (
        <div>
          <Harness options={PROVIDER_OPTIONS} />
          <button type="button" onClick={() => setSaved(true)}>Save</button>
          <output data-testid="saved">{saved ? 'saved' : ''}</output>
        </div>
      )
    }
    render(<Page />)
    await openPicker(user)
    // One click both closes the list and reaches Save.
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByTestId('saved')).toHaveTextContent('saved')
  })
})

describe('soleMatch', () => {
  it('prefers a full value, then one substring match, else null', () => {
    expect(soleMatch('openai:gpt-4o', PROVIDER_OPTIONS)?.value).toBe('openai:gpt-4o')
    expect(soleMatch('gemini', PROVIDER_OPTIONS)?.value).toBe('google:gemini-2.0-flash')
    expect(soleMatch('gpt', PROVIDER_OPTIONS)).toBeNull()
    expect(soleMatch('', PROVIDER_OPTIONS)).toBeNull()
  })

  it('skips options that cannot be picked', () => {
    const options = [
      { value: 'a:one', label: 'a:one', disabled: true },
      { value: 'b:one', label: 'b:one' },
    ]
    expect(soleMatch('one', options)?.value).toBe('b:one')
  })
})
