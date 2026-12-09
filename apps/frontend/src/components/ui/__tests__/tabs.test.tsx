/**
 * Tabs: what a screen reader and a keyboard user get. The row is a
 * tablist, the selected tab says so, the shown panel is named by its tab,
 * and the arrow keys, Home and End move between tabs and open them.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import userEvent from '@testing-library/user-event'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../tabs'
import { Tooltip } from '../tooltip'

function renderTabs() {
  return render(
    <Tabs defaultValue="one">
      <TabsList>
        <TabsTrigger value="one">One</TabsTrigger>
        <TabsTrigger value="two">Two</TabsTrigger>
        <TabsTrigger value="three">Three</TabsTrigger>
      </TabsList>
      <TabsContent value="one">First panel</TabsContent>
      <TabsContent value="two">Second panel</TabsContent>
      <TabsContent value="three">Third panel</TabsContent>
    </Tabs>,
  )
}

describe('Tabs', () => {
  it('marks the selected tab, names its panel, and keeps only that tab in the Tab-key order', () => {
    renderTabs()
    expect(screen.getByRole('tablist')).toBeInTheDocument()
    const one = screen.getByRole('tab', { name: 'One' })
    expect(one).toHaveAttribute('aria-selected', 'true')
    expect(one).toHaveAttribute('tabindex', '0')
    expect(screen.getByRole('tab', { name: 'Two' })).toHaveAttribute('tabindex', '-1')
    const panel = screen.getByRole('tabpanel', { name: 'One' })
    expect(panel).toHaveTextContent('First panel')
    expect(one).toHaveAttribute('aria-controls', panel.id)
  })

  it('opens a tab when clicked', () => {
    renderTabs()
    fireEvent.click(screen.getByRole('tab', { name: 'Two' }))
    expect(screen.getByRole('tab', { name: 'Two' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'One' })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Second panel')
  })

  it.each([
    ['ArrowRight', 'Two'],
    ['ArrowLeft', 'Three'],
    ['End', 'Three'],
  ])('moves to and opens the next tab with %s', (key, expected) => {
    renderTabs()
    const one = screen.getByRole('tab', { name: 'One' })
    one.focus()
    fireEvent.keyDown(one, { key })
    const target = screen.getByRole('tab', { name: expected })
    expect(target).toHaveFocus()
    expect(target).toHaveAttribute('aria-selected', 'true')
  })

  it('goes back to the first tab with Home', () => {
    renderTabs()
    fireEvent.click(screen.getByRole('tab', { name: 'Three' }))
    const three = screen.getByRole('tab', { name: 'Three' })
    three.focus()
    fireEvent.keyDown(three, { key: 'Home' })
    expect(screen.getByRole('tab', { name: 'One' })).toHaveFocus()
    expect(screen.getByRole('tabpanel')).toHaveTextContent('First panel')
  })
})

describe('Tabs, reached with the keyboard', () => {
  it('lets Tab reach a panel with nothing focusable in it, and marks it', async () => {
    const user = userEvent.setup()
    renderTabs()
    await user.tab()
    expect(screen.getByRole('tab', { name: 'One' })).toHaveFocus()
    await user.tab()
    const panel = screen.getByRole('tabpanel', { name: 'One' })
    expect(panel).toHaveFocus()
    expect(panel).toHaveAttribute('data-focus-visible')
  })
})

describe('Tabs, each inside a hover tip', () => {
  function renderTipped() {
    return render(
      <Tabs defaultValue="one">
        <TabsList>
          <Tooltip wrap content="About one"><TabsTrigger value="one">One</TabsTrigger></Tooltip>
          <Tooltip wrap content="About two"><TabsTrigger value="two">Two</TabsTrigger></Tooltip>
        </TabsList>
        <TabsContent value="one">First panel</TabsContent>
        <TabsContent value="two">Second panel</TabsContent>
      </Tabs>,
    )
  }

  it('still opens by click and moves with the arrow keys, with no other control in the row', () => {
    renderTipped()
    expect(within(screen.getByRole('tablist')).queryAllByRole('button')).toHaveLength(0)
    fireEvent.click(screen.getByRole('tab', { name: 'Two' }))
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Second panel')
    const two = screen.getByRole('tab', { name: 'Two' })
    act(() => two.focus())
    fireEvent.keyDown(two, { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: 'One' })).toHaveFocus()
    expect(screen.getByRole('tabpanel')).toHaveTextContent('First panel')
  })

  it('shows the tip on keyboard focus, and the tab is described by it', () => {
    renderTipped()
    const one = screen.getByRole('tab', { name: 'One' })
    expect(one).not.toHaveAttribute('aria-describedby')
    act(() => one.focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent('About one')
    expect(one).toHaveAccessibleDescription('About one')
  })

  it('shows one tip at a time: a clicked tab\'s tip closes when the pointer moves on', async () => {
    const user = userEvent.setup()
    renderTipped()
    await user.click(screen.getByRole('tab', { name: 'Two' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent('About two')
    await user.hover(screen.getByRole('tab', { name: 'One' }))
    expect(screen.getAllByRole('tooltip')).toHaveLength(1)
    expect(screen.getByRole('tooltip')).toHaveTextContent('About one')
  })

  it('keeps the tip out of the tab name, and Esc closes it', () => {
    renderTipped()
    const one = screen.getByRole('tab', { name: 'One' })
    act(() => one.focus())
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    expect(screen.getByRole('tablist')).not.toHaveTextContent('About one')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

describe('a tab row that draws tabs it was not given', () => {
  // Tabs inside another Tabs, outside its panels, hand their tabs to the
  // outer row. The row says so, and in tests that is an error.
  it('throws when inner tabs sit inside the outer tabs but outside a panel', () => {
    let thrown: unknown
    try {
      render(
        <Tabs defaultValue="a">
          <TabsList aria-label="Outer">
            <TabsTrigger value="a">A</TabsTrigger>
          </TabsList>
          <TabsContent value="a">Panel A</TabsContent>
          <Tabs defaultValue="x">
            <TabsList aria-label="Inner">
              <TabsTrigger value="x">X</TabsTrigger>
              <TabsTrigger value="y">Y</TabsTrigger>
            </TabsList>
            <TabsContent value="x">Panel X</TabsContent>
          </Tabs>
        </Tabs>,
      )
    } catch (e) {
      thrown = e
    }
    // React gathers the errors from each tab's check into one.
    const errors = thrown instanceof AggregateError ? thrown.errors : [thrown]
    expect(errors.map((e) => String((e as Error)?.message))).toContainEqual(expect.stringMatching(/A tab row was given 1 tabs but draws 3/))
  })

  it('throws too when the inner tabs arrive after the first render, as an opened dialog does', () => {
    function Page({ open }: { open: boolean }) {
      return (
        <Tabs defaultValue="a">
          <TabsList aria-label="Outer">
            <TabsTrigger value="a">A</TabsTrigger>
          </TabsList>
          <TabsContent value="a">Panel A</TabsContent>
          {open && (
            <Tabs defaultValue="x">
              <TabsList aria-label="Inner">
                <TabsTrigger value="x">X</TabsTrigger>
                <TabsTrigger value="y">Y</TabsTrigger>
              </TabsList>
              <TabsContent value="x">Panel X</TabsContent>
            </Tabs>
          )}
        </Tabs>
      )
    }
    const { rerender } = render(<Page open={false} />)
    let thrown: unknown
    try {
      rerender(<Page open />)
    } catch (e) {
      thrown = e
    }
    const errors = thrown instanceof AggregateError ? thrown.errors : [thrown]
    expect(errors.map((e) => String((e as Error)?.message))).toContainEqual(expect.stringMatching(/A tab row was given 1 tabs but draws 3/))
  })

  it('stays quiet when the inner tabs sit inside a panel', () => {
    render(
      <Tabs defaultValue="a">
        <TabsList aria-label="Outer">
          <TabsTrigger value="a">A</TabsTrigger>
        </TabsList>
        <TabsContent value="a">
          <Tabs defaultValue="x">
            <TabsList aria-label="Inner">
              <TabsTrigger value="x">X</TabsTrigger>
              <TabsTrigger value="y">Y</TabsTrigger>
            </TabsList>
            <TabsContent value="x">Panel X</TabsContent>
          </Tabs>
        </TabsContent>
      </Tabs>,
    )
    expect(within(screen.getByRole('tablist', { name: 'Outer' })).getAllByRole('tab')).toHaveLength(1)
    expect(within(screen.getByRole('tablist', { name: 'Inner' })).getAllByRole('tab')).toHaveLength(2)
  })
})
