import { useState, useMemo } from 'react'
import { CheckCircle2, XCircle, Clock } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody, DialogFooter, Button, SearchField, Checkbox, Badge, Chip, Select, ToggleButton, ToggleButtonGroup } from '@/components/ui'
import type { TestCase, ScriptHealthStatus } from '@/types'

interface TestCasePickerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  testCases: TestCase[]
  onSelect: (testCaseIds: string[]) => void
}

type HealthFilter = 'all' | 'passing' | 'failing' | 'unknown'

function getHealthIcon(status?: ScriptHealthStatus) {
  switch (status) {
    case 'passing':
    case 'passing':
      return <CheckCircle2 className="h-3.5 w-3.5 text-success" />
    case 'failing':
    case 'failing':
      return <XCircle className="h-3.5 w-3.5 text-destructive" />
    case 'failing':
      return <XCircle className="h-3.5 w-3.5 text-warning" />
    default:
      return <Clock className="h-3.5 w-3.5 text-muted-foreground" />
  }
}

function getHealthLabel(status?: ScriptHealthStatus): string {
  switch (status) {
    case 'passing':
      return 'Passing'
    case 'passing':
      return 'Passing'
    case 'failing':
    case 'failing':
      return 'Failing'
    case 'failing':
      return 'Failing'
    default:
      return 'Unknown'
  }
}

function getHealthBadgeVariant(status?: ScriptHealthStatus): 'statusOk' | 'statusBad' | 'statusOff' {
  switch (status) {
    case 'passing':
      return 'statusOk'
    case 'failing':
      return 'statusBad'
    default:
      return 'statusOff'
  }
}

export function TestCasePicker({ open, onOpenChange, testCases, onSelect }: TestCasePickerProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [searchText, setSearchText] = useState('')
  const [healthFilter, setHealthFilter] = useState<HealthFilter>('all')
  const [categoryFilter, setCategoryFilter] = useState<string>('')

  // Get unique categories
  const categories = useMemo(() => {
    const cats = new Set<string>()
    testCases.forEach(tc => {
      if (tc.category) cats.add(tc.category)
    })
    return Array.from(cats).sort()
  }, [testCases])

  // Count by health status
  const healthCounts = useMemo(() => {
    const counts = { passing: 0, failing: 0, unknown: 0 }
    testCases.forEach(tc => {
      if (tc.healthStatus === 'passing') {
        counts.passing++
      } else if (tc.healthStatus === 'failing') {
        counts.failing++
      } else {
        counts.unknown++
      }
    })
    return counts
  }, [testCases])

  // Filter test cases
  const filteredTestCases = useMemo(() => {
    return testCases.filter(tc => {
      // Search filter
      if (searchText && !tc.name.toLowerCase().includes(searchText.toLowerCase())) {
        return false
      }
      // Category filter
      if (categoryFilter && tc.category !== categoryFilter) {
        return false
      }
      // Health filter
      if (healthFilter !== 'all') {
        if (healthFilter === 'passing') {
          if (tc.healthStatus !== 'passing') {
            return false
          }
        } else if (healthFilter === 'failing') {
          if (tc.healthStatus !== 'failing') {
            return false
          }
        } else if (healthFilter === 'unknown') {
          if (tc.healthStatus) {
            return false
          }
        }
      }
      return true
    })
  }, [testCases, searchText, categoryFilter, healthFilter])

  const toggleCase = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const selectAll = () => {
    setSelectedIds(new Set(filteredTestCases.map(tc => tc.id)))
  }

  const clearSelection = () => {
    setSelectedIds(new Set())
  }

  const handleConfirm = () => {
    onSelect(Array.from(selectedIds))
    onOpenChange(false)
  }

  const handleCancel = () => {
    setSelectedIds(new Set())
    setSearchText('')
    setHealthFilter('all')
    setCategoryFilter('')
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Select Test Cases</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex-1 overflow-hidden flex flex-col gap-4">
          {/* Search */}
          <SearchField
            value={searchText}
            onChange={setSearchText}
            placeholder="Search test cases..."
            inputClassName="h-9 text-sm"
          />

          {/* Filters */}
          <div className="flex flex-wrap gap-2">
            {/* Health filter: one at a time, so it reads as radio buttons
                and the arrow keys move. */}
            <ToggleButtonGroup
              selectionMode="single"
              aria-label="Show tests by health"
              value={healthFilter}
              onChange={(v) => setHealthFilter(v as typeof healthFilter)}
              className="flex gap-1"
            >
              {(['all', 'passing', 'failing', 'unknown'] as const).map(filter => {
                const count = filter === 'all' ? testCases.length : healthCounts[filter]
                return (
                  <ToggleButton
                    key={filter}
                    value={filter}
                    className="px-2.5 py-1 text-xs rounded-full transition-colors flex items-center gap-1 bg-muted text-muted-foreground hover:bg-muted/80 data-[selected]:bg-primary data-[selected]:text-primary-foreground data-[selected]:hover:bg-primary"
                  >
                    {filter === 'passing' && <CheckCircle2 className="h-3 w-3" />}
                    {filter === 'failing' && <XCircle className="h-3 w-3" />}
                    {filter === 'unknown' && <Clock className="h-3 w-3" />}
                    {filter.charAt(0).toUpperCase() + filter.slice(1)} ({count})
                  </ToggleButton>
                )
              })}
            </ToggleButtonGroup>

            {/* Category filter */}
            {categories.length > 0 && (
              <Select
                aria-label="Category"
                value={categoryFilter}
                onChange={(v) => setCategoryFilter(v)}
                options={[{ value: '', label: 'All categories' }, ...categories.map(cat => ({ value: cat, label: cat }))]}
                className="h-7 w-auto px-2 text-xs bg-muted rounded border-0 shadow-none cursor-pointer hover:bg-muted/80"
              />
            )}
          </div>

          {/* Selection controls */}
          <div className="flex items-center justify-between text-sm">
            <span className="text-muted-foreground">
              {selectedIds.size} of {filteredTestCases.length} selected
            </span>
            <div className="flex gap-2">
              <Button
                variant="bare"
                type="button"
                onPress={selectAll}
                className="text-primary hover:underline text-xs"
              >
                Select all visible
              </Button>
              {selectedIds.size > 0 && (
                <Button
                  variant="bare"
                  type="button"
                  onPress={clearSelection}
                  className="text-muted-foreground hover:underline text-xs"
                >
                  Clear
                </Button>
              )}
            </div>
          </div>

          {/* Test case list */}
          <div className="flex-1 overflow-y-auto border rounded-lg min-h-0">
            {filteredTestCases.length === 0 ? (
              <div className="p-8 text-center text-muted-foreground text-sm">
                {testCases.length === 0
                  ? 'No test cases yet. Press New Test on the Tests page first.'
                  : 'No test cases match your filters.'}
              </div>
            ) : (
              <div className="divide-y">
                {filteredTestCases.map(tc => (
                  <Checkbox key={tc.id}
                    labelClassName="flex items-center gap-3 p-3 hover:bg-muted/50 cursor-pointer transition-colors"
                      checked={selectedIds.has(tc.id)}
                      onCheckedChange={() => toggleCase(tc.id)}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium truncate">{tc.name}</span>
                        <Chip className="shrink-0 hover:bg-transparent">
                          {tc.category}
                        </Chip>
                      </div>
                      {tc.description && (
                        <p className="text-xs text-muted-foreground truncate mt-0.5">
                          {tc.description}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {getHealthIcon(tc.healthStatus)}
                      <Badge variant={getHealthBadgeVariant(tc.healthStatus)}>
                        {getHealthLabel(tc.healthStatus)}
                      </Badge>
                    </div>
                  </Checkbox>
                ))}
              </div>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onPress={handleCancel}>
            Cancel
          </Button>
          <Button onPress={handleConfirm} disabled={selectedIds.size === 0}>
            Run {selectedIds.size} Test{selectedIds.size !== 1 ? 's' : ''}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
