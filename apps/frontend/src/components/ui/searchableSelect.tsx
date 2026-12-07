/**
 * SearchableSelect — pick one option from a known list, with a search box.
 *
 * Distinct from this directory's free-text `Combobox` (used by the audit
 * filter, where typing an unknown value is a feature): `SearchableSelect`
 * only sends values that exist in `options`. The trigger looks like a
 * normal `Select`, so it sits well in an admin form; clicking it opens a
 * popover with a focused search box, ↑/↓ to move through the list, Enter
 * to pick, and Esc, a click outside or Tab to close. Optional `groups`
 * render headers over sub-lists when the list is long enough that grouping
 * helps (provider headers on the model picker).
 *
 * Built on React Aria Components: the popover is React Aria's `Popover`,
 * placed under the trigger and kept inside the window, and the search box
 * and list are its `Autocomplete`, `TextField` and `ListBox`. React Aria
 * gives the WAI-ARIA combobox-with-listbox pattern: the search box keeps
 * focus while the arrow keys move a highlight through the options
 * (`aria-activedescendant`), and group headers aren't read as options.
 *
 * Filter rules (applied here, before React Aria sees the list):
 *   - Case-insensitive substring on the option's `label`, plus its hidden
 *     `searchText`.
 *   - A group header shows when at least one of its options matches.
 *   - At most `maxOptions` render; past that, the search box is the way in.
 *
 * Picking without Enter (`pickSoleMatch`): opt-in. When the popover closes
 * by an outside click or Tab with text typed, and `soleMatch` finds the one
 * option that text names, that option is picked, so pressing a Save beside
 * the picker uses what was typed. Escape still closes without picking.
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Autocomplete,
  Button as AriaButton,
  Dialog as AriaDialog,
  Header,
  Input as AriaInput,
  ListBox,
  ListBoxItem,
  ListBoxSection,
  Popover,
  TextField,
} from 'react-aria-components'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ToggleButton } from './toggleButton'

export interface SearchableSelectOption {
  value: string
  label: string
  /** Optional grouping key. When set on at least one option, the
   * popover renders headers grouping options by this key in
   * `groups`-supplied order (or insertion order as a fallback). */
  group?: string
  /** Optional facet membership. The `facets` prop renders
   * a chip per key; an option shows under a facet when its `facets` include
   * that key. An option with NO `facets` field is facet-exempt — always
   * visible regardless of the active facet (e.g. a sentinel / orphan row).
   * Search always spans the full set, ignoring the active facet. */
  facets?: readonly string[]
  /** Optional adornment rendered at the RIGHT of the option row (the
   * cost-category pill, so cost is visible while browsing,
   * not only after selection). Purely decorative: it never affects search
   * (which matches `label`), grouping, or selection. Keep it compact — the
   * row is a tight `text-xs` line next to the (possibly long) label. */
  trailing?: ReactNode
  /** Renders the row visible but unpickable. Search still finds
   * it and it keeps its `trailing` adornment — the point is to answer
   * "why isn't this person in the list?" rather than leave the searcher
   * staring at an empty result. Keyboard navigation skips it and both
   * click and Enter refuse it, so it can never be committed. */
  disabled?: boolean
  /** Extra text search matches against, beyond the visible `label`.
   * Lets a row show one thing and be findable by another —
   * the person picker renders a name on the first line and the email
   * on the second via `trailing`, but an admin who only knows the
   * email address still has to be able to find them.
   *
   * Not rendered anywhere; supply only text the user could reasonably
   * type. */
  searchText?: string
}

/** A facet chip shown above the option list. Membership is declared per
 * option via `SearchableSelectOption.facets`; the component renders the chip
 * with a live count plus a built-in "All Models" chip that clears it. */
export interface SearchableSelectFacet {
  key: string
  label: string
  /** One line explaining what this chip is showing, rendered under the chip bar
   * while the chip is active.
   *
   * Exists because a chip that filters on *evidence* can be misread as filtering
   * on *fitness* — an operator seeing a short list needs to be told the others
   * are still available, not broken. A tooltip was the cheaper option and was
   * rejected: the misreading happens to someone who never hovers.
   *
   * Optional, so every existing facet renders exactly as before. */
  hint?: string
}

export interface SearchableSelectProps {
  /** Currently selected value (one of `options[i].value`, or `''`). */
  value: string
  /** Fired with the new value when the operator picks an option. */
  onChange: (value: string) => void
  options: readonly SearchableSelectOption[]
  /** Optional facet chips rendered above the option list.
   * Narrows browsing without confining search: typing in the search box
   * bypasses the active facet and spans the full option set. When provided,
   * a built-in "All Models" chip clears the filter. */
  facets?: readonly SearchableSelectFacet[]
  /** Facet key active on open (e.g. a curated shortlist); re-applied on
   * every open. Omit to open on "All Models". */
  defaultFacet?: string
  /** Optional group ordering. Headers render in this order; any group
   * referenced by an option but missing here falls through to the end
   * in first-seen order. Pass `[]` (or omit) to disable grouping. */
  groups?: readonly { key: string; label: string }[]
  /** Placeholder shown in the trigger when `value === ''`. */
  placeholder?: string
  /** Text shown in the search input. */
  searchPlaceholder?: string
  /** Disables the trigger. */
  disabled?: boolean
  /** Maximum options the popover renders at once. Defaults to 200 —
   * the pricing catalog can comfortably hold ~200 rows; beyond that
   * the operator should narrow the search. */
  maxOptions?: number
  /** Extra classes on the trigger button (e.g. inherited-styling
   * `italic text-muted-foreground` on the model picker rows). */
  className?: string
  /** Typography for the option rows. Defaults to `font-mono`, which
   * suits the model-id catalog this picker was built for. A picker
   * listing people's names passes a proportional class instead —
   * monospace names read as machine output, which is exactly the
   * impression being removed from these screens. */
  optionClassName?: string
  /** Forwarded as the trigger button's `id`. */
  id?: string
  /** A line under the options, for saying why some are missing (the model
   * picker names suppliers it cannot offer). Outside the listbox, so a
   * screen reader does not read it as an option. */
  footer?: ReactNode
  /** Forwarded as the trigger's accessible name when there's no
   * associated `<label htmlFor>`. */
  'aria-label'?: string
  /** Opt-in: closing the popover by an outside click or Tab picks
   * the one option the typed text names (see `soleMatch`), so no Enter is
   * needed. Escape never picks. */
  pickSoleMatch?: boolean
  /** With `pickSoleMatch`: told what was typed when the popover closes, and
   * how many options it matched; 1 when it picked one. Empty text and 0
   * when nothing was typed, so the caller can forget an earlier miss. */
  onSearchLeft?: (query: string, matchCount: number) => void
  /** A line shown under the options while text is typed, given the typed
   * text and the option it names (`soleMatch`), or null. */
  searchHint?: (query: string, sole: SearchableSelectOption | null) => ReactNode
}

/**
 * The one option typed text names, or null. A full value or
 * label, in any case, wins; otherwise exactly one pickable option must
 * contain the text, by the same rule the list filters with. A full name
 * wins first so a model that is also part of a longer name can still be
 * typed in full.
 */
export function soleMatch(
  query: string,
  options: readonly SearchableSelectOption[],
): SearchableSelectOption | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  const pickable = options.filter((o) => !o.disabled)
  const exact = pickable.find((o) => o.value.toLowerCase() === needle || o.label.toLowerCase() === needle)
  if (exact) return exact
  const matches = pickable.filter((o) => matchesQuery(o, needle))
  return matches.length === 1 ? matches[0]! : null
}

/** The list's filter rule, shared with `soleMatch` so the two never
 * disagree: case-insensitive substring on the label or the hidden
 * search text. `needle` is already trimmed and lower-cased. */
function matchesQuery(o: SearchableSelectOption, needle: string): boolean {
  return o.label.toLowerCase().includes(needle) || o.searchText?.toLowerCase().includes(needle) === true
}

export const SearchableSelect = forwardRef<HTMLButtonElement, SearchableSelectProps>(
  function SearchableSelect(
    {
      value,
      onChange,
      options,
      facets,
      defaultFacet,
      groups,
      placeholder = 'Select…',
      searchPlaceholder = 'Search…',
      disabled,
      maxOptions = 200,
      className,
      optionClassName,
      id,
      footer,
      'aria-label': ariaLabel,
      pickSoleMatch = false,
      onSearchLeft,
      searchHint,
    },
    ref,
  ) {
    const [open, setOpen] = useState(false)
    const [query, setQuery] = useState('')
    // The active facet (null = "All Models"). Seeded on open below, which
    // falls back to All Models when the default facet has no members.
    const [activeFacet, setActiveFacet] = useState<string | null>(null)
    const triggerRef = useRef<HTMLButtonElement | null>(null)
    const popoverRef = useRef<HTMLElement | null>(null)
    const listboxId = useId()
    // One press can arrive as both a selection and an action; only the
    // first picks.
    const picked = useRef(false)
    // Closed already in this open: a press outside and the focus leaving
    // can both report the same leave.
    const closedRef = useRef(false)

    const setTriggerRef = useCallback(
      (el: HTMLButtonElement | null) => {
        triggerRef.current = el
        if (typeof ref === 'function') ref(el)
        else if (ref) ref.current = el
      },
      [ref],
    )

    // Each open starts fresh: no text typed, and the default facet again.
    useEffect(() => {
      if (!open) return
      setQuery('')
      picked.current = false
      closedRef.current = false
      // Seed the facet on open ONLY (not on later `options` changes, or a
      // user's facet click mid-session would be clobbered). Fall back to All
      // Models when the default facet has no members, so the picker never
      // opens empty.
      const defaultHasMembers =
        defaultFacet != null && options.some((o) => o.facets?.includes(defaultFacet))
      setActiveFacet(defaultHasMembers ? defaultFacet : null)
      // eslint-disable-next-line react-hooks/exhaustive-deps -- `options` is
      // read at open-time on purpose; adding it would reset the facet on every
      // options change and defeat the user's manual facet selection.
    }, [open, defaultFacet])

    // Leaving the popover by an outside click or Tab. With `pickSoleMatch`,
    // the one option the typed text names is picked first, and the caller is
    // told what was left typed.
    const leave = () => {
      if (pickSoleMatch) {
        const typed = query.trim()
        const sole = soleMatch(typed, options)
        if (sole) onChange(sole.value)
        const needle = typed.toLowerCase()
        onSearchLeft?.(
          typed,
          sole ? 1 : needle ? options.filter((o) => !o.disabled && matchesQuery(o, needle)).length : 0,
        )
      }
    }

    // The popover doesn't block the page: a click on Save beside the picker
    // both closes the list and saves, which is what `pickSoleMatch` is for.
    // So leaving is noticed here: a press anywhere outside the trigger and
    // the popover, or focus moving out of them.
    const closeRef = useRef<(reason: 'escape' | 'pick' | 'leave') => void>(() => {})
    const inside = (node: Node | null) =>
      !!node && (!!triggerRef.current?.contains(node) || !!popoverRef.current?.contains(node))
    useEffect(() => {
      if (!open) return
      const onPress = (e: Event) => {
        if (!inside(e.target as Node)) closeRef.current('leave')
      }
      document.addEventListener('pointerdown', onPress, true)
      document.addEventListener('mousedown', onPress, true)
      return () => {
        document.removeEventListener('pointerdown', onPress, true)
        document.removeEventListener('mousedown', onPress, true)
      }
    }, [open])

    const close = (reason: 'escape' | 'pick' | 'leave') => {
      if (!open || closedRef.current) return
      closedRef.current = true
      if (reason === 'leave') leave()
      // Escape drops what was typed; a pick from the list resolves it.
      else if (pickSoleMatch) onSearchLeft?.('', 0)
      setOpen(false)
    }

    // Filter to the visible options. Precedence (matches the picker's
    // "search always reaches everything"):
    //   1. A non-empty search spans the FULL option set — the active facet
    //      is bypassed, so search is never confined to a facet subset.
    //   2. Otherwise the active facet narrows browsing; `null` (All Models),
    //      or no facets configured, means everything.
    //   3. A facet-exempt option (no `facets` field) is always visible, so
    //      sentinels/orphans never vanish behind a facet.
    const filtered = useMemo(() => {
      const needle = query.trim().toLowerCase()
      if (needle) {
        const matches = options.filter((o) => matchesQuery(o, needle))
        // A pasted full name (e.g. copied from the model catalog) should land
        // on that exact option, not on whichever longer name sorts first.
        // It also leaves its group: groups render in a fixed order, so only
        // the headerless bucket, which renders first, puts it at the top.
        const exact = matches.findIndex(o => o.value.toLowerCase() === needle)
        if (exact >= 0) {
          const [hit] = matches.splice(exact, 1)
          matches.unshift({ ...hit!, group: undefined })
        }
        return matches
      }
      if (!facets || facets.length === 0 || activeFacet == null) return options
      return options.filter((o) => o.facets === undefined || o.facets.includes(activeFacet))
    }, [options, query, facets, activeFacet])

    const visible = useMemo(
      () => (filtered.length > maxOptions ? filtered.slice(0, maxOptions) : filtered),
      [filtered, maxOptions],
    )

    // Per-facet counts (+ the All-Models total) for the chip labels —
    // computed over the FULL option set, independent of query/active facet.
    // "All Models" counts only facet-bearing options (catalog rows), so the
    // synthetic sentinels (cascade / orphan) don't inflate it.
    const activeFacetHint = useMemo(
      () => facets?.find((f) => f.key === activeFacet)?.hint,
      [facets, activeFacet],
    )
    const facetCounts = useMemo(() => {
      const counts = new Map<string, number>()
      if (facets) {
        for (const f of facets) {
          counts.set(
            f.key,
            options.reduce((n, o) => n + (o.facets?.includes(f.key) ? 1 : 0), 0),
          )
        }
      }
      return counts
    }, [facets, options])
    const allCount = useMemo(
      () => options.reduce((n, o) => n + (o.facets !== undefined ? 1 : 0), 0),
      [options],
    )

    // Bucket the visible options into ordered groups. Grouping is opt-in via
    // the `groups` prop: without it, one headerless list. With it, groups in
    // `groups` order, then any extra group keys in first-seen order;
    // ungrouped options (no `group` field) come first, with no header.
    const bucketed = useMemo(() => {
      if (!groups || groups.length === 0) {
        return visible.length > 0
          ? [{ groupKey: null, label: null, items: visible }]
          : []
      }
      const order: string[] = groups.map((g) => g.key)
      const byKey = new Map<string, SearchableSelectOption[]>(groups.map((g) => [g.key, []]))
      const ungrouped: SearchableSelectOption[] = []
      for (const opt of visible) {
        if (!opt.group) {
          ungrouped.push(opt)
          continue
        }
        let bucket = byKey.get(opt.group)
        if (!bucket) {
          bucket = []
          byKey.set(opt.group, bucket)
          order.push(opt.group)
        }
        bucket.push(opt)
      }
      const out: Array<{ groupKey: string | null; label: string | null; items: SearchableSelectOption[] }> = []
      if (ungrouped.length > 0) out.push({ groupKey: null, label: null, items: ungrouped })
      for (const key of order) {
        const items = byKey.get(key) ?? []
        if (items.length === 0) continue
        const groupDef = groups.find((g) => g.key === key)
        out.push({ groupKey: key, label: groupDef?.label ?? key, items })
      }
      return out
    }, [visible, groups])

    const disabledKeys = useMemo(() => visible.filter((o) => o.disabled).map((o) => o.value), [visible])

    const selectedLabel = useMemo(
      () => options.find((o) => o.value === value)?.label ?? '',
      [options, value],
    )

    closeRef.current = close

    const pick = (next: string) => {
      const option = options.find((o) => o.value === next)
      if (!option || option.disabled || picked.current) return
      picked.current = true
      onChange(next)
      close('pick')
    }

    // A chip press keeps focus in the search box (`preventFocusOnPress`).
    // Safari doesn't give a pressed button focus anyway, so this keeps the
    // search box's focus in every browser; keyboard use of the chips is
    // unchanged. The last chip's id marks where Tab leaves the picker.
    const lastChipId = useId()

    const triggerLabel = value && selectedLabel ? selectedLabel : placeholder
    const showPlaceholder = !value || !selectedLabel

    const optionRow = (opt: SearchableSelectOption) => (
      <ListBoxItem
        key={opt.value}
        id={opt.value}
        textValue={opt.label}
        className={({ isFocused, isSelected, isDisabled }) => cn(
          'flex w-full cursor-default flex-col items-start gap-0.5 px-3 py-1.5 text-left text-xs outline-hidden',
          optionClassName ?? 'font-mono',
          isFocused && 'bg-muted/60',
          isSelected && !isFocused && 'bg-muted/30',
          isSelected && 'font-semibold',
          isDisabled && 'cursor-not-allowed opacity-50',
        )}
      >
        {/* The option's NAME owns its own line, so its metadata never
          * squeezes it: on a narrow picker, four adornments beside the name
          * left it as `o…`. It still truncates, but only after using the
          * whole row. */}
        <span className="w-full truncate">{opt.label}</span>
        {opt.trailing != null && (
          // Second line. `flex-wrap` so a narrow picker stacks the
          // adornments rather than clipping them.
          <span className="flex w-full flex-wrap items-center gap-1">
            {opt.trailing}
          </span>
        )}
      </ListBoxItem>
    )

    return (
      <div className="relative">
        {/* A React Aria button that opens a list, as React Aria's own
            Select trigger is: a screen reader hears a button with a pop-up
            list, and whether it's open. */}
        <AriaButton
          ref={setTriggerRef}
          type="button"
          id={id}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-label={ariaLabel}
          isDisabled={disabled}
          onPress={() => setOpen((o) => !o)}
          // ArrowDown opens it too, as a native <select> does; Enter and
          // Space press the button.
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setOpen(true)
            } else {
              e.continuePropagation()
            }
          }}
          // Match the visual weight of `Select` — same height, border,
          // focus ring, chevron — so the picker doesn't jump out next
          // to a sibling Select on the same form.
          className={cn(
            'flex h-9 w-full items-center justify-between rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors outline-hidden data-[focus-visible]:ring-1 data-[focus-visible]:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
            className,
          )}
        >
          <span className={cn('truncate text-left', showPlaceholder && 'text-muted-foreground')}>
            {triggerLabel}
          </span>
          <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
        </AriaButton>
        <Popover
          ref={popoverRef}
          triggerRef={triggerRef}
          isOpen={open}
          isNonModal
          onOpenChange={(next) => { if (!next) close('leave') }}
          placement="bottom start"
          offset={4}
          containerPadding={8}
          className="z-50 w-[var(--trigger-width)] min-w-[16rem] rounded-md border bg-popover text-popover-foreground shadow-md outline-hidden"
        >
          <AriaDialog aria-label={searchPlaceholder} className="outline-hidden">
          <div
            onBlur={(e) => {
              // Focus moving out of the picker is leaving it. Focus going
              // nowhere (a press on plain page) is caught by the press check.
              const next = e.relatedTarget as Node | null
              if (next && !inside(next)) close('leave')
            }}
            onKeyDownCapture={(e) => {
              if (e.key === 'Escape') {
                // One press closes the list, without picking, and goes no
                // further: not to the dialog or drawer it sits in.
                e.preventDefault()
                e.stopPropagation()
                close('escape')
                return
              }
              if (e.key === 'Enter') {
                // Enter while composing text (an input method) finishes the
                // text; it doesn't pick.
                if (e.nativeEvent.isComposing) return
                // Enter picks the highlighted option, the one the search box
                // points at. React Aria passes Enter on to the list only in
                // some cases, and reports nothing for the option already
                // chosen, so it is done here. With text typed and nothing
                // highlighted (React Aria drops the highlight on a paste or a
                // deletion), it picks the first match, as before.
                const active = (e.target as HTMLElement).getAttribute('aria-activedescendant')
                const highlighted = active ? document.getElementById(active)?.getAttribute('data-key') : null
                const key = highlighted
                  ?? (query.trim() ? bucketed.flatMap((b) => b.items).find((o) => !o.disabled)?.value : undefined)
                if (key != null) {
                  e.preventDefault()
                  e.stopPropagation()
                  pick(key)
                }
                return
              }
              if (e.key !== 'Tab') return
              // Tab leaves the picker. With a facet bar, Tab from the search
              // box moves into the chips first, so they can be reached, and
              // Tab past the last chip leaves.
              const target = e.target as HTMLElement
              const fromSearch = target.tagName === 'INPUT'
              const hasChips = !!facets && facets.length > 0
              const leaving = e.shiftKey
                ? fromSearch
                : (fromSearch && !hasChips) || target.id === lastChipId
              if (leaving) {
                // Taken here: React Aria's focus trap would otherwise send
                // focus back into the search box as the popover closes.
                e.preventDefault()
                e.stopPropagation()
                close('leave')
              }
            }}
          >
            {/* The list is already filtered above; a filter that keeps
                everything still makes React Aria highlight the first match
                as text is typed, so Enter picks it. */}
            <Autocomplete inputValue={query} onInputChange={setQuery} filter={() => true}>
              <div className="border-b p-2">
                <TextField aria-label={searchPlaceholder} autoFocus>
                  <AriaInput
                    placeholder={searchPlaceholder}
                    autoComplete="off"
                    className="h-8 w-full rounded-sm border border-input bg-transparent px-2 text-sm focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
                  />
                </TextField>
              </div>
              {facets && facets.length > 0 && (
                // Facet bar. Chips are real buttons, so they work by keyboard
                // (Enter/Space on a focused chip) as well as mouse, and Tab
                // from the search box moves into the bar. Each press puts
                // focus back in the search box so typing goes on. Typing
                // bypasses the facet (see `filtered`).
                <div role="group" aria-label="Filter options" className="flex flex-wrap gap-1 border-b p-2">
                  {[...facets.map((f) => ({ key: f.key as string | null, label: f.label, count: facetCounts.get(f.key) ?? 0 })),
                    { key: null, label: 'All Models', count: allCount }].map((chip, i, all) => {
                    const on = activeFacet === chip.key
                    return (
                      // Lone toggles, not a one-at-a-time group: each press
                      // sends focus back to the search box, so the arrow
                      // keys a group would use belong to the list.
                      <ToggleButton
                        key={chip.key ?? '_all'}
                        pressed={on}
                        id={i === all.length - 1 ? lastChipId : undefined}
                        preventFocusOnPress
                        onPressedChange={() => {
                          setActiveFacet(chip.key)
                          popoverRef.current?.querySelector<HTMLInputElement>('input')?.focus()
                        }}
                        className={cn(
                          'rounded-full border px-2 py-0.5 text-xs transition-colors',
                          on
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-input text-muted-foreground hover:bg-muted/60',
                        )}
                      >
                        {chip.label}
                        <span className="ml-1 opacity-70">{chip.count}</span>
                      </ToggleButton>
                    )
                  })}
                  {/* Hint for the active chip, on its own row below the chips
                      so it never reflows the bar. */}
                  {activeFacetHint && (
                    <p className="w-full pt-1 text-[11px] leading-snug text-muted-foreground">
                      {activeFacetHint}
                    </p>
                  )}
                </div>
              )}
              <ListBox
                id={listboxId}
                aria-label="Options"
                selectionMode="single"
                // The chosen option, while it is in the list: the arrow keys
                // start from it, and one filtered out would leave them
                // nowhere to start.
                selectedKeys={visible.some((o) => o.value === value) ? [value] : []}
                disabledKeys={disabledKeys}
                disallowEmptySelection
                // React Aria reports a press as a new selection when another
                // option is selected, and as an action otherwise (pressing
                // the selected one again). Both pick.
                onSelectionChange={(keys) => {
                  const key = [...keys][0]
                  if (key != null) pick(String(key))
                }}
                onAction={(key) => pick(String(key))}
                renderEmptyState={() => (
                  <p className="px-3 py-2 text-xs text-muted-foreground">No matches.</p>
                )}
                className="max-h-64 overflow-y-auto py-1 text-sm outline-hidden"
              >
                {bucketed.map((bucket) =>
                  bucket.label ? (
                    <ListBoxSection key={bucket.groupKey ?? '_ungrouped'} id={bucket.groupKey ?? '_ungrouped'}>
                      <Header className="px-3 pt-2 pb-1 text-[10px] uppercase tracking-wide text-muted-foreground">
                        {bucket.label}
                      </Header>
                      {bucket.items.map(optionRow)}
                    </ListBoxSection>
                  ) : (
                    bucket.items.map(optionRow)
                  ),
                )}
              </ListBox>
            </Autocomplete>
            {filtered.length > maxOptions && (
              <p className="border-t px-3 py-1.5 text-[10px] text-muted-foreground" aria-hidden="true">
                Showing first {maxOptions} of {filtered.length} matches — narrow your search to see more.
              </p>
            )}
            {searchHint && query.trim() !== '' && (() => {
              const hint = searchHint(query.trim(), soleMatch(query, options))
              return hint ? (
                <div className="border-t px-3 py-1.5 text-xs text-muted-foreground" role="status" data-testid="search-hint">
                  {hint}
                </div>
              ) : null
            })()}
            {footer && (
              // Outside the listbox, so a screen reader does not read it as
              // an option.
              <div className="border-t px-3 py-1.5 text-xs text-muted-foreground">{footer}</div>
            )}
          </div>
          </AriaDialog>
        </Popover>
      </div>
    )
  },
)
