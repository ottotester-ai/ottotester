/**
 * Smoke + dirty-detection tests for the McpStepsEditor introduced
 * alongside the move to structured steps. The editor is a controlled input — every
 * change rebroadcasts the next `McpStep[]` to the parent — so the
 * tests focus on (a) the pure `mcpStepsEqual` helper that backs the
 * parent's dirty detection, and (b) the editor's render contract for
 * the per-step controls.
 *
 * `expect` carries typed assertion clauses, so the
 * fixtures below use `TypedAssertion` objects.
 *
 * The number checks (`number_saved` / `number_compare`) add the
 * mirrored `findSavedNumberProblems`, whose messages must match the
 * server's word for word, and `renderAssertion` sentences that must match
 * the server's too. Both are pinned here.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { renderAssertion } from '@/types'
import type { McpStep, TypedAssertion } from '@/types'
import { chooseOption, optionLabels, selectedValue } from '@/__tests__/chooseOption'
import { setNumber } from '@/__tests__/numberBox'
import { McpStepsEditor, findSavedNumberProblems, mcpStepsEqual } from '../McpStepsEditor'

const freeform = (text: string): TypedAssertion => ({ kind: 'freeform', text })
const save = (name: string, target = 'the results total'): TypedAssertion => ({
  kind: 'number_saved',
  target,
  measure: 'shown',
  name,
})
const compare = (against: string): TypedAssertion => ({
  kind: 'number_compare',
  target: 'the results total',
  measure: 'shown',
  op: 'greater_than',
  against,
})

describe('mcpStepsEqual', () => {
  it('returns true for two empty arrays', () => {
    expect(mcpStepsEqual([], [])).toBe(true)
  })

  it('returns false when lengths differ', () => {
    expect(mcpStepsEqual([{ perform: 'a', expect: [] }], [])).toBe(false)
  })

  it('returns false when a step\'s perform text differs', () => {
    expect(
      mcpStepsEqual(
        [{ perform: 'click X', expect: [] }],
        [{ perform: 'click Y', expect: [] }],
      ),
    ).toBe(false)
  })

  it('returns false when expect[] order differs', () => {
    // Order matters — reordering the per-step assertions is a real
    // edit, not a no-op.
    expect(
      mcpStepsEqual(
        [{ perform: 'go', expect: [freeform('a'), freeform('b')] }],
        [{ perform: 'go', expect: [freeform('b'), freeform('a')] }],
      ),
    ).toBe(false)
  })

  it('returns false when a typed assertion field differs', () => {
    expect(
      mcpStepsEqual(
        [{ perform: 'go', expect: [{ kind: 'visible', target: 'heading', value: true }] }],
        [{ perform: 'go', expect: [{ kind: 'visible', target: 'heading', value: false }] }],
      ),
    ).toBe(false)
  })

  it('returns false when a number check\'s measure, name, op or compare target differs', () => {
    // Each of these fields must be in the canonical key list, or an edit
    // to it would serialize away and the form would not see a change.
    const step = (e: TypedAssertion): McpStep[] => [{ perform: 'go', expect: [e] }]
    expect(mcpStepsEqual(step(save('AND total')), step(save('OR total')))).toBe(false)
    expect(
      mcpStepsEqual(step(save('AND total')), step({ ...save('AND total'), measure: 'elements' } as TypedAssertion)),
    ).toBe(false)
    expect(
      mcpStepsEqual(step(compare('AND total')), step({ ...compare('AND total'), op: 'less_than' } as TypedAssertion)),
    ).toBe(false)
    expect(mcpStepsEqual(step(compare('AND total')), step(compare('OR total')))).toBe(false)
    expect(mcpStepsEqual(step(compare('AND total')), step(compare('AND total')))).toBe(true)
  })

  it('treats `undefined` perform as equivalent to empty string', () => {
    expect(
      mcpStepsEqual(
        [{ perform: undefined as unknown as string, expect: [] }],
        [{ perform: '', expect: [] }],
      ),
    ).toBe(true)
  })

  it('returns true for deeply equal structured input', () => {
    const a: McpStep[] = [
      { perform: 'click search', expect: [freeform('form visible')] },
      {
        perform: 'type query',
        expect: [
          { kind: 'visible', target: 'the suggestions list', value: true },
          freeform('no error toast'),
        ],
      },
    ]
    const b: McpStep[] = [
      { perform: 'click search', expect: [freeform('form visible')] },
      {
        perform: 'type query',
        expect: [
          { kind: 'visible', target: 'the suggestions list', value: true },
          freeform('no error toast'),
        ],
      },
    ]
    expect(mcpStepsEqual(a, b)).toBe(true)
  })
})

describe('McpStepsEditor render contract', () => {
  it('renders the empty-state CTA when value is []', () => {
    render(<McpStepsEditor value={[]} onChange={() => {}} />)
    expect(screen.getByText(/No steps yet/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Add step/i })).toBeInTheDocument()
  })

  it('renders one step row per array entry with the perform Textarea pre-filled', () => {
    render(
      <McpStepsEditor
        value={[
          { perform: 'click search', expect: [] },
          { perform: 'type query', expect: [freeform('suggestions appear')] },
        ]}
        onChange={() => {}}
      />,
    )
    expect(screen.getByText('Step 1')).toBeInTheDocument()
    expect(screen.getByText('Step 2')).toBeInTheDocument()
    expect(screen.getByDisplayValue('click search')).toBeInTheDocument()
    expect(screen.getByDisplayValue('type query')).toBeInTheDocument()
    // The freeform clause's text renders into its input.
    expect(screen.getByDisplayValue('suggestions appear')).toBeInTheDocument()
  })

  it('dispatches a next-value with the appended step when "Add step" is clicked', () => {
    const onChange = vi.fn()
    render(<McpStepsEditor value={[{ perform: 'first', expect: [] }]} onChange={onChange} />)
    // Two "Add step" buttons render — header is empty-state, here the
    // bottom one is the real add. Pick the unique role+name from the
    // bottom of the editor (there's only one with this exact name when
    // value is non-empty).
    fireEvent.click(screen.getByRole('button', { name: /Add step/i }))
    expect(onChange).toHaveBeenCalledWith([
      { perform: 'first', expect: [] },
      { perform: '', expect: [] },
    ])
  })

  it('dispatches a next-value with the step removed when the per-row trash is clicked', () => {
    const onChange = vi.fn()
    render(
      <McpStepsEditor
        value={[
          { perform: 'first', expect: [] },
          { perform: 'second', expect: [] },
        ]}
        onChange={onChange}
      />,
    )
    const removeButtons = screen.getAllByTitle('Remove step')
    expect(removeButtons).toHaveLength(2)
    fireEvent.click(removeButtons[0])
    expect(onChange).toHaveBeenCalledWith([{ perform: 'second', expect: [] }])
  })

  it('appends a default typed assertion when "Add expect" is clicked on a specific step', () => {
    const onChange = vi.fn()
    render(
      <McpStepsEditor
        value={[
          { perform: 'one', expect: [] },
          { perform: 'two', expect: [freeform('existing')] },
        ]}
        onChange={onChange}
      />,
    )
    // There are two "Add expect" buttons — one per step. Click the
    // second one (index 1) and confirm it appended a default `visible`
    // clause to step 2.
    const addExpectButtons = screen.getAllByRole('button', { name: /Add expect/i })
    expect(addExpectButtons).toHaveLength(2)
    fireEvent.click(addExpectButtons[1])
    expect(onChange).toHaveBeenCalledWith([
      { perform: 'one', expect: [] },
      { perform: 'two', expect: [freeform('existing'), { kind: 'visible', target: '', value: true }] },
    ])
  })

  it('honors `disabled` by passing it to inputs + buttons', () => {
    render(
      <McpStepsEditor
        value={[{ perform: 'first', expect: [freeform('ok')] }]}
        onChange={() => {}}
        disabled
      />,
    )
    expect(screen.getByDisplayValue('first')).toBeDisabled()
    expect(screen.getByDisplayValue('ok')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Add step/i })).toBeDisabled()
  })
})

describe('McpStepsEditor number checks', () => {
  it('offers the two number kinds last in the kind dropdown', () => {
    render(<McpStepsEditor value={[{ perform: 'go', expect: [freeform('x')] }]} onChange={() => {}} />)
    const kind = screen.getByLabelText('Assertion kind')
    const labels = optionLabels(kind)
    expect(labels.slice(-2)).toEqual(['save a number', 'compare a number'])
  })

  it('renders a save row as kind, target, which number, "as", and the name', () => {
    render(<McpStepsEditor value={[{ perform: 'search', expect: [save('AND total')] }]} onChange={() => {}} />)
    expect(selectedValue(screen.getByLabelText('Assertion kind'))).toBe('number_saved')
    expect(screen.getByDisplayValue('the results total')).toBeInTheDocument()
    const measure = screen.getByLabelText('Which number')
    expect(selectedValue(measure)).toBe('shown')
    expect(optionLabels(measure)).toEqual([
      'number shown in it',
      'how many match',
    ])
    expect(screen.getByText('as')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Saved number name' })).toHaveValue('AND total')
  })

  it('lists only names saved in earlier steps in a compare row', () => {
    render(
      <McpStepsEditor
        value={[
          { perform: 'one', expect: [save('AND total')] },
          { perform: 'two', expect: [compare('AND total'), save('same step')] },
          { perform: 'three', expect: [save('later')] },
        ]}
        onChange={() => {}}
      />,
    )
    const compareWith = screen.getByLabelText('Compare with')
    expect(optionLabels(compareWith)).toEqual([
      'AND total (step 1)',
      '──────────',
      'a fixed number…',
    ])
    expect(selectedValue(compareWith)).toBe('saved:AND total')
    const op = screen.getByLabelText('How to compare')
    expect(optionLabels(op)).toEqual([
      'is more than',
      'is less than',
      'equals',
      'does not equal',
    ])
    expect(screen.queryByText(/No earlier step saves/)).not.toBeInTheDocument()
  })

  it('flags a compare whose name no earlier step saves', () => {
    render(
      <McpStepsEditor
        value={[
          { perform: 'one', expect: [compare('AND total')] },
          { perform: 'two', expect: [save('AND total')] },
        ]}
        onChange={() => {}}
      />,
    )
    const compareWith = screen.getByLabelText('Compare with')
    expect(optionLabels(compareWith)).toContain('AND total (not saved)')
    expect(
      screen.getByText(
        'No earlier step saves a number called "AND total". Pick another, or add a step that saves it.',
      ),
    ).toBeInTheDocument()
  })

  it('choosing a fixed number sets `value` and drops `against`', async () => {
    const onChange = vi.fn()
    render(
      <McpStepsEditor
        value={[
          { perform: 'one', expect: [save('AND total')] },
          { perform: 'two', expect: [compare('AND total')] },
        ]}
        onChange={onChange}
      />,
    )
    expect(screen.queryByRole('textbox', { name: 'Fixed number' })).not.toBeInTheDocument()
    await chooseOption(screen.getByLabelText('Compare with'), 'fixed')
    const next = onChange.mock.calls[0][0] as McpStep[]
    expect(next[1].expect[0]).toEqual({
      kind: 'number_compare',
      target: 'the results total',
      measure: 'shown',
      op: 'greater_than',
      value: 0,
    })
    expect('against' in next[1].expect[0]).toBe(false)
  })

  it('choosing a saved name sets `against` and drops `value`', async () => {
    const onChange = vi.fn()
    render(
      <McpStepsEditor
        value={[
          { perform: 'one', expect: [save('AND total')] },
          {
            perform: 'two',
            expect: [{ kind: 'number_compare', target: 'the results total', measure: 'shown', op: 'less_than', value: 5 }],
          },
        ]}
        onChange={onChange}
      />,
    )
    expect(screen.getByRole('textbox', { name: 'Fixed number' })).toHaveValue('5')
    await chooseOption(screen.getByLabelText('Compare with'), 'saved:AND total')
    const next = onChange.mock.calls[0][0] as McpStep[]
    expect(next[1].expect[0]).toEqual({
      kind: 'number_compare',
      target: 'the results total',
      measure: 'shown',
      op: 'less_than',
      against: 'AND total',
    })
    expect('value' in next[1].expect[0]).toBe(false)
  })

  it('keeps the target when switching to a number kind', async () => {
    const onChange = vi.fn()
    render(
      <McpStepsEditor
        value={[{ perform: 'go', expect: [{ kind: 'visible', target: 'the results total', value: true }] }]}
        onChange={onChange}
      />,
    )
    await chooseOption(screen.getByLabelText('Assertion kind'), 'number_saved')
    expect(onChange).toHaveBeenCalledWith([
      { perform: 'go', expect: [{ kind: 'number_saved', target: 'the results total', measure: 'shown', name: '' }] },
    ])
  })
})

describe('McpStepsEditor expected count', () => {
  function countEditor(onChange: (steps: McpStep[]) => void) {
    render(
      <McpStepsEditor
        value={[{ perform: 'Search', expect: [{ kind: 'count_equals', target: 'result rows', value: 3 }] }]}
        onChange={onChange}
      />,
    )
    return screen.getByRole('textbox', { name: 'Expected count' })
  }

  it('never goes below 0: a negative count saves 0 when the box is left', () => {
    const onChange = vi.fn()
    setNumber(countEditor(onChange), '-4')
    const next = onChange.mock.calls.at(-1)![0] as McpStep[]
    expect(next[0].expect[0]).toEqual({ kind: 'count_equals', target: 'result rows', value: 0 })
  })

  it('keeps a typed count, and saves 0 for an empty box', () => {
    const onChange = vi.fn()
    const box = countEditor(onChange)
    setNumber(box, '7')
    expect((onChange.mock.calls.at(-1)![0] as McpStep[])[0].expect[0]).toMatchObject({ value: 7 })
    setNumber(box, '')
    expect((onChange.mock.calls.at(-1)![0] as McpStep[])[0].expect[0]).toMatchObject({ value: 0 })
  })
})

describe('findSavedNumberProblems (mirror of the server check)', () => {
  it('passes a compare that uses a name saved in an earlier step, ignoring capitals and spaces', () => {
    expect(findSavedNumberProblems([{ expect: [save('AND total')] }, { expect: [compare(' and TOTAL ')] }])).toEqual([])
  })

  it('names a compare with no earlier save', () => {
    expect(findSavedNumberProblems([{ expect: [compare('AND total')] }])).toEqual([
      'Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    ])
  })

  it('does not count a save in a later step or in the same step', () => {
    expect(findSavedNumberProblems([{ expect: [compare('AND total')] }, { expect: [save('AND total')] }])).toEqual([
      'Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    ])
    expect(findSavedNumberProblems([{ expect: [save('AND total'), compare('AND total')] }])).toEqual([
      'Step 1 compares with "AND total", but no earlier step saves a number by that name.',
    ])
  })

  it('names a repeated name that differs only in capitals or spaces', () => {
    expect(findSavedNumberProblems([{ expect: [save('AND total')] }, { expect: [save('  and TOTAL ')] }])).toEqual([
      'Step 2 saves a number called "and TOTAL", but step 1 already saves one by that name.',
    ])
    expect(findSavedNumberProblems([{ expect: [save('AND total'), save('and total')] }])).toEqual([
      'Step 1 saves a number called "and total", but this step already saves one by that name.',
    ])
  })

  it('names a compare with both or neither of a saved name and a fixed number', () => {
    const both = { kind: 'number_compare', target: 't', measure: 'shown', op: 'equals', against: 'x', value: 3 }
    const neither = { kind: 'number_compare', target: 't', measure: 'shown', op: 'equals' }
    const msg = 'Step 1 has a number comparison that needs either a saved number or a fixed number, not both.'
    expect(findSavedNumberProblems([{ expect: [both] }])).toEqual([msg])
    expect(findSavedNumberProblems([{ expect: [neither] }])).toEqual([msg])
  })

  it('names a save without a name', () => {
    expect(findSavedNumberProblems([{ expect: [save('   ')] }])).toEqual(['Step 1 saves a number without a name.'])
  })

  it('counts a blank saved name as given, beside or without a fixed number', () => {
    const c = { kind: 'number_compare', target: 't', measure: 'shown', op: 'equals' }
    expect(findSavedNumberProblems([{ expect: [{ ...c, against: ' ', value: 1 }] }])).toEqual([
      'Step 1 has a number comparison that needs either a saved number or a fixed number, not both.',
    ])
    expect(findSavedNumberProblems([{ expect: [{ ...c, against: ' ' }] }])).toEqual([
      'Step 1 compares with a saved number but does not say which one.',
    ])
  })

  it('leaves a shape that is not a list of steps alone', () => {
    expect(findSavedNumberProblems({ expect: [] })).toEqual([])
  })
})

describe('renderAssertion for number checks (same sentences as the server)', () => {
  it('reads a save, for both ways of reading the number', () => {
    expect(renderAssertion(save('AND total'))).toBe('save the number in the results total as "AND total"')
    expect(renderAssertion({ kind: 'number_saved', target: 'the result rows', measure: 'elements', name: 'rows' })).toBe(
      'save the count of the result rows as "rows"',
    )
  })

  it('reads a compare against a saved name or a fixed number', () => {
    expect(renderAssertion(compare('AND total'))).toBe('the number in the results total is more than "AND total"')
    expect(
      renderAssertion({ kind: 'number_compare', target: 'the result rows', measure: 'elements', op: 'not_equals', value: 0 }),
    ).toBe('the count of the result rows does not equal 0')
    expect(
      renderAssertion({ kind: 'number_compare', target: 'the total', measure: 'shown', op: 'less_than', value: 2.5 }),
    ).toBe('the number in the total is less than 2.5')
    expect(
      renderAssertion({ kind: 'number_compare', target: 'the total', measure: 'shown', op: 'equals', against: 'x' }),
    ).toBe('the number in the total equals "x"')
  })
})

describe('URL checks', () => {
  const PARAM: TypedAssertion = { kind: 'url_param_equals', param: 'query', value: 'laptops' }
  const WHOLE: TypedAssertion = { kind: 'url_equals', value: '/search?query=laptops' }
  const step = (...expect: TypedAssertion[]): McpStep[] => [{ perform: 'Search', expect }]

  it('reads as the server words it', () => {
    expect(renderAssertion(PARAM)).toBe('URL parameter "query" is "laptops"')
    expect(renderAssertion(WHOLE)).toBe('URL is exactly "/search?query=laptops"')
  })

  it('counts a change to the parameter alone, the value alone, or the address as a change', () => {
    expect(mcpStepsEqual(step(PARAM), step({ ...PARAM, param: 'q' } as TypedAssertion))).toBe(false)
    expect(mcpStepsEqual(step(PARAM), step({ ...PARAM, value: 'phones' } as TypedAssertion))).toBe(false)
    expect(mcpStepsEqual(step(WHOLE), step({ ...WHOLE, value: '/search' } as TypedAssertion))).toBe(false)
    expect(mcpStepsEqual(step(PARAM), step({ value: 'laptops', param: 'query', kind: 'url_param_equals' }))).toBe(true)
  })

  it('lists both after "URL matches", in the order of the list', () => {
    render(<McpStepsEditor value={step(PARAM)} onChange={vi.fn()} />)
    const options = optionLabels(screen.getByLabelText('Assertion kind'))
    expect(options).toEqual([
      'is visible', 'is checked', 'is enabled', 'text equals', 'text contains', 'value equals', 'count equals',
      'URL matches', 'URL is exactly', 'URL parameter is', 'freeform', 'save a number', 'compare a number',
    ])
  })

  it('starts empty when picked, with the boxes the kind has and no others', async () => {
    const onChange = vi.fn()
    const { rerender } = render(<McpStepsEditor value={step({ kind: 'visible', target: 'the list', value: true })} onChange={onChange} />)
    await chooseOption(screen.getByLabelText('Assertion kind'), 'url_param_equals')
    expect(onChange).toHaveBeenLastCalledWith(step({ kind: 'url_param_equals', param: '', value: '' }))
    await chooseOption(screen.getByLabelText('Assertion kind'), 'url_equals')
    expect(onChange).toHaveBeenLastCalledWith(step({ kind: 'url_equals', value: '' }))

    rerender(<McpStepsEditor value={step({ kind: 'url_param_equals', param: '', value: '' })} onChange={onChange} />)
    expect(screen.getByPlaceholderText('Parameter (e.g. ‘query’)')).toHaveValue('')
    expect(screen.getByText('is')).toBeInTheDocument()
    expect(screen.getByPlaceholderText('Exact value')).toHaveValue('')
    expect(screen.queryByPlaceholderText('Expected text')).toBeNull()

    rerender(<McpStepsEditor value={step({ kind: 'url_equals', value: '' })} onChange={onChange} />)
    expect(screen.getByPlaceholderText('Whole URL or path (e.g. ‘/search’)')).toHaveValue('')
    expect(screen.queryByPlaceholderText('URL substring or pattern')).toBeNull()
  })

  it('hands up each box as it is typed, and leaves the other as it was', () => {
    const onChange = vi.fn()
    render(<McpStepsEditor value={step(PARAM, WHOLE)} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText('URL parameter name'), { target: { value: 'q' } })
    expect(onChange).toHaveBeenLastCalledWith(step({ kind: 'url_param_equals', param: 'q', value: 'laptops' }, WHOLE))
    fireEvent.change(screen.getByLabelText('URL parameter value'), { target: { value: 'desk lamp' } })
    expect(onChange).toHaveBeenLastCalledWith(step({ kind: 'url_param_equals', param: 'query', value: 'desk lamp' }, WHOLE))
    fireEvent.change(screen.getByLabelText('Whole URL'), { target: { value: '/search' } })
    expect(onChange).toHaveBeenLastCalledWith(step(PARAM, { kind: 'url_equals', value: '/search' }))
  })

  it('turns off every box with the rest of the editor', () => {
    render(<McpStepsEditor value={step(PARAM, WHOLE)} onChange={vi.fn()} disabled />)
    for (const label of ['URL parameter name', 'URL parameter value', 'Whole URL']) expect(screen.getByLabelText(label)).toBeDisabled()
  })
})
