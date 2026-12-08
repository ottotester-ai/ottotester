/**
 * Test Data catalog — workspace list view.
 *
 * The first surface an operator hits after the new nav entry
 * activates. Renders every TestDataSet in the workspace as a
 * polished catalog table: name + columns + row count + used-by
 * count + last-modified (with the operator's name resolved
 * server-side) + a clickable navigation into the matrix editor.
 *
 * Search box filters by Set name OR column name (case-
 * insensitive); the sort menu offers name / row count / used-by /
 * last modified. "+ New Set" opens a tiny name-only modal that
 * creates the Set and redirects straight to the matrix editor
 * with `$CONSUMED` already seeded.
 *
 * Vocabulary lock: "Used by" replaces every prior "Bound to"
 * surface (post-merge corrections). Code identifiers stay
 * (`DataBinding`, `bindingId`); user-visible strings use the
 * action-oriented "Used by" / "Tests using this Set" everywhere.
 */
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Plus,
  Trash2,
  Lock,
  Database,
  Link2,
  Import as ImportIcon,
  FileBraces,
} from 'lucide-react'
import {
  Badge,
  Button,
  SearchField,
  TextField,
  Chip,
  Card,
  EmptyState,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  SearchableSelect,
  type SearchableSelectOption,
  Tooltip,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  withSortArrow,
} from '@/components/ui'
import {
  testDataAPI,
  testDataSetsAPI,
  type ImportTestDataResult,
  type TestDataSetSummary,
} from '@/lib/api'
import { useToast } from '@/hooks/useToast'
import { useConfirm } from '@/hooks/useConfirm'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { useAppContext } from '@/hooks/useAppContext'
import { useCanIWorkspace } from '@/hooks/useCanI'
import { useUserTimezone } from '@/hooks/useUserTimezone'
import { formatDate, formatLocalDateTime } from '@/lib/utils'
import { importMessage } from '@/lib/importTestDataMessage'
import { TestDataFormSchemaDialog } from '@/pages/TestDataFormSchemaDialog'
import type { Variant } from '@/types'

type SortKey = 'updated' | 'name' | 'rows' | 'usedBy'

/** Which way each sort runs: names A to Z, the rest largest or newest
 * first. The picker and the column heads share these. */
const SORT_DIRECTION: Record<SortKey, 'ascending' | 'descending'> = {
  name: 'ascending',
  rows: 'descending',
  usedBy: 'descending',
  updated: 'descending',
}

export default function TestDataSetsCatalog() {
  const navigate = useNavigate()
  const wp = useWorkspacePath()
  const toast = useToast()
  const confirm = useConfirm()
  // Scope to the app + variant selected in the header — same as Tests,
  // Runs, Start, and Agent Memory. The catalog used
  // to be workspace-wide with a manual App filter; operators expected
  // it to follow the header selection like every other variant-scoped
  // surface, so it now reads the global selection directly.
  const { selectedApp, selectedAppId, selectedVariant, selectedVariantId, variants = [], workspaceId } = useAppContext()
  // Importing needs Test Data permission; credentials come along only for
  // someone who may also change them. The server checks both again.
  const canImport = useCanIWorkspace('testData.write', workspaceId)
  const canCopyCredentials = useCanIWorkspace('credentials.write', workspaceId)
  const [importOpen, setImportOpen] = useState(false)
  const [formSchemaOpen, setFormSchemaOpen] = useState(false)
  const variantName = useMemo(() => new Map(variants.map((v) => [v.id, v.name])), [variants])

  const [sets, setSets] = useState<TestDataSetSummary[] | null>(null)
  // A Set of rows a form should refuse names the Set it was made from.
  // Both are in this variant's list, so it is found here rather than asked
  // for again.
  const setById = useMemo(() => new Map((sets ?? []).map((s) => [s._id, s])), [sets])
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [sortKey, setSortKey] = useState<SortKey>('updated')
  const [newOpen, setNewOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')

  async function refresh() {
    // Guard: nothing to list until both app + variant are chosen. The
    // render below shows the "pick an app and variant" prompt in that
    // case; this keeps an unscoped (whole-workspace) request from ever
    // firing.
    if (!selectedAppId || !selectedVariantId) return
    try {
      const data = await testDataSetsAPI.list({ applicationId: selectedAppId, variantId: selectedVariantId })
      setSets(data.sets)
      // Clear a previous error on a successful refresh — without
      // this, a transient failure pinned the message forever.
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  // Re-list whenever the selected app or variant changes (server-side
  // scope follows the header selection).
  useEffect(() => {
    setSets(null)
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAppId, selectedVariantId])

  /** Search across Set name and every column name — case-
   * insensitive substring match. Empty query passes everything. */
  const filtered = useMemo(() => {
    if (!sets) return []
    const q = query.trim().toLowerCase()
    let list = sets
    if (q) {
      list = sets.filter((s) => {
        if (s.name.toLowerCase().includes(q)) return true
        return s.columns.some((c) => c.name.toLowerCase().includes(q))
      })
    }
    const sorted = [...list]
    switch (sortKey) {
      case 'name':
        sorted.sort((a, b) => a.name.localeCompare(b.name))
        break
      case 'rows':
        sorted.sort((a, b) => b.rowCount - a.rowCount)
        break
      case 'usedBy':
        sorted.sort((a, b) => b.usedByCount - a.usedByCount)
        break
      case 'updated':
      default:
        sorted.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        break
    }
    return sorted
  }, [sets, query, sortKey])

  async function handleCreate() {
    const name = newName.trim()
    if (!name) return
    setCreating(true)
    try {
      // Stamp the new Set with the current app + variant so it lands in
      // this same scoped view (not as a workspace-level orphan that the
      // scoped list would hide).
      const { set } = await testDataSetsAPI.create(name, [], {
        applicationId: selectedAppId,
        variantId: selectedVariantId,
      })
      toast({ title: `Test Data Set "${name}" created`, variant: 'success' })
      setNewOpen(false)
      setNewName('')
      navigate(wp(`/test-data/${set._id}`))
    } catch (err) {
      toast({ title: 'Could not create Set', description: err instanceof Error ? err.message : String(err), variant: 'error' })
    } finally {
      setCreating(false)
    }
  }

  async function handleDelete(set: TestDataSetSummary) {
    const usedBy = set.usedByCount
    const confirmed = await confirm({
      title: `Delete "${set.name}"?`,
      description:
        usedBy > 0
          ? `This Set is used by ${usedBy} test${usedBy === 1 ? '' : 's'}. Deleting it leaves those tests without a Set — they keep their column-to-field mappings but need a new Set picked before they can run. This cannot be undone.`
          : set.rowCount > 0
            ? `This Set has ${set.rowCount} row${set.rowCount === 1 ? '' : 's'} and is not used by any test. Deleting cannot be undone.`
            : `This Set is not used by any test. Deleting cannot be undone.`,
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!confirmed) return
    try {
      const result = await testDataSetsAPI.delete(set._id)
      toast({
        title:
          result.orphanedBindings > 0
            ? `Deleted "${set.name}" — ${result.orphanedBindings} test${result.orphanedBindings === 1 ? '' : 's'} now need a new Set`
            : `Deleted "${set.name}"`,
        variant: 'success',
      })
      await refresh()
    } catch (err) {
      toast({ title: 'Delete failed', description: err instanceof Error ? err.message : String(err), variant: 'error' })
    }
  }

  // Scope gate — same shape as Tests/Runs/Start. Test Data Sets belong
  // to a specific app + variant; without both chosen there's nothing to
  // scope to, so prompt for the header selection rather than dumping the
  // whole workspace.
  if (!selectedApp || !selectedAppId || !selectedVariantId) {
    return (
      <div className="p-6 max-w-7xl mx-auto">
        <h1 className="text-2xl font-semibold tracking-tight mb-6">Test Data</h1>
        <EmptyState
          icon={Database}
          title="Pick an app and variant"
          body="Test Data is scoped to a specific app and variant. Choose both from the header above to see this variant's data."
        />
      </div>
    )
  }

  return (
    <div className="p-6 max-w-7xl mx-auto">
      <div className="flex items-start justify-between mb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Test Data</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {sets
              ? sets.length === 0
                ? `No Sets for ${selectedVariant?.name ?? 'this variant'} yet.`
                : `${sets.length} ${sets.length === 1 ? 'Set' : 'Sets'} for ${selectedVariant?.name ?? 'this variant'}.`
              : `${selectedApp.name} · ${selectedVariant?.name ?? 'variant'}`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canImport && selectedVariant && (
            // Shown exactly when "Import from another variant" is: both
            // bring Test Data in, and both need Test Data permission.
            <Button variant="outline" onPress={() => setFormSchemaOpen(true)}>
              <FileBraces className="h-4 w-4 mr-1" /> Import form schema
            </Button>
          )}
          {canImport && selectedVariant && (
            // With only one variant there is nothing to import from. The
            // button stays reachable (aria-disabled, not disabled) so the
            // shared Tooltip can say why on hover or focus; a truly
            // disabled button gets neither, and a `title` on it usually
            // shows nothing. Same pattern as "Import issues" on the
            // Proposed tab (ProposedSources).
            <Tooltip
              wrap
              align="end"
              content={variants.length < 2 ? `${selectedApp.name} has no other variant to import from.` : null}
            >
              <Button
                variant="outline"
                aria-disabled={variants.length < 2 ? true : undefined}
                // Looks like a disabled Button: faded, and no hover highlight.
                className={variants.length < 2 ? 'opacity-50 hover:bg-background hover:text-foreground' : undefined}
                onPress={() => {
                  if (variants.length >= 2) setImportOpen(true)
                }}
              >
                <ImportIcon className="h-4 w-4 mr-1" /> Import from another variant
              </Button>
            </Tooltip>
          )}
          <Button onPress={() => setNewOpen(true)}>
            <Plus className="h-4 w-4 mr-1" /> New Set
          </Button>
        </div>
      </div>

      <Card className="p-4 mb-4">
        <div className="flex items-center gap-3">
          <SearchField
            placeholder="Search by Set name or column"
            aria-label="Search by Set name or column"
            value={query}
            onChange={setQuery}
            className="flex-1 max-w-md"
            inputClassName="h-9 text-sm"
          />
          <div className="flex items-center gap-1">
            <span className="text-xs text-muted-foreground" aria-hidden>Sort:</span>
            <Select
              aria-label="Sort"
              value={sortKey}
              onChange={(v) => setSortKey(v as SortKey)}
              options={[
                { value: 'updated', label: 'Last modified' },
                { value: 'name', label: 'Name' },
                { value: 'rows', label: 'Row count' },
                { value: 'usedBy', label: 'Used by' },
              ]}
              className="h-8 w-auto px-2 shadow-none"
            />
          </div>
        </div>
      </Card>

      {error && (
        <div className="border border-destructive bg-destructive/10 text-destructive rounded p-3 mb-4 text-sm">
          {error}
        </div>
      )}

      {sets === null && !error && (
        <Card className="p-6 text-sm text-muted-foreground">Loading Test Data Sets…</Card>
      )}

      {sets !== null && sets.length === 0 && !error && (
        <EmptyState
          icon={Database}
          title={`No Test Data yet for ${selectedVariant?.name ?? 'this variant'}`}
          body="Sets are created automatically when a test in this variant is generated. You can also create one now to add rows manually or upload a CSV."
          action={{
            label: 'Create your first Set',
            onPress: () => setNewOpen(true),
          }}
        />
      )}

      {sets !== null && sets.length > 0 && filtered.length === 0 && (
        <Card className="p-6 text-sm text-muted-foreground">No Sets match "{query}".</Card>
      )}

      {filtered.length > 0 && (
        <Card className="overflow-hidden">
          {/* A head sorts the same way the Sort picker does, and each
              shows the other's choice. */}
          <Table
            aria-label="Sets"
            sort={{ column: sortKey, direction: SORT_DIRECTION[sortKey] }}
            onSort={(column) => setSortKey(column as SortKey)}
          >
            <TableHeader className="border-0 bg-muted/40 text-xs uppercase tracking-wider">
              <TableRow>
                <TableHead id="name" sortable className="h-auto px-3 py-2">{withSortArrow('Name')}</TableHead>
                <TableHead className="h-auto px-3 py-2">Columns</TableHead>
                <TableHead id="rows" sortable className="h-auto px-3 py-2 text-right">{withSortArrow('Rows')}</TableHead>
                <TableHead id="usedBy" sortable className="h-auto px-3 py-2 text-right">{withSortArrow('Used by')}</TableHead>
                <TableHead id="updated" sortable className="h-auto px-3 py-2">{withSortArrow('Last modified')}</TableHead>
                <TableHead className="h-auto px-3 py-2" aria-label="Delete" />
              </TableRow>
            </TableHeader>
            {/* Rows draw the line above them, the last one too. */}
            <TableBody className="[&>tr:last-child]:border-t">
              {filtered.map((s) => (
                <CatalogRow
                  key={s._id}
                  set={s}
                  copiedFrom={s.copiedFromVariantId ? (variantName.get(s.copiedFromVariantId) ?? 'another variant') : undefined}
                  refusedFrom={s.refusedRowsOf ? setById.get(s.refusedRowsOf) : undefined}
                  href={wp(`/test-data/${s._id}`)}
                  usedByHref={wp(`/test-data/${s._id}?tab=used-by`)}
                  onOpen={() => navigate(wp(`/test-data/${s._id}`))}
                  onDelete={() => handleDelete(s)}
                />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <Dialog open={newOpen} onOpenChange={(open) => { if (!open && !creating) { setNewOpen(false); setNewName('') } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New Test Data Set</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <TextField
              label="Set name"
              labelClassName="block leading-normal mb-1"
              autoFocus
              value={newName}
              onChange={setNewName}
              placeholder="Customers"
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleCreate()
              }}
              description={
                <>
                  You'll add columns and rows in the next step. The system column
                  {' '}<code>$CONSUMED</code>{' '} is added automatically.
                </>
              }
            />
          </DialogBody>
          <DialogFooter>
            <Button variant="outline" onPress={() => { setNewOpen(false); setNewName('') }} disabled={creating}>
              Cancel
            </Button>
            <Button onPress={handleCreate} disabled={!newName.trim() || creating}>
              {creating ? 'Creating…' : 'Create'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {selectedVariant && (
        <ImportTestDataDialog
          open={importOpen}
          onOpenChange={setImportOpen}
          target={selectedVariant}
          variants={variants}
          canCopyCredentials={canCopyCredentials}
          onImported={(result, source) => {
            setImportOpen(false)
            const message = importMessage(result, source.name, selectedVariant.name)
            toast({
              title: message.title,
              description: message.description,
              variant: result.stoppedAt ? 'error' : 'success',
              ...(message.sticky ? { kind: 'sticky' as const } : {}),
            })
            void refresh()
          }}
        />
      )}

      {canImport && selectedVariant && (
        <TestDataFormSchemaDialog
          mode="import"
          open={formSchemaOpen}
          onOpenChange={setFormSchemaOpen}
          variantId={selectedVariantId}
          applicationId={selectedAppId}
          variantName={selectedVariant.name}
          onDone={() => void refresh()}
        />
      )}
    </div>
  )
}

/**
 * "Import from another variant": pick one of the app's other variants and
 * copy its own Test Data Sets, and its credentials for the roles this
 * variant lacks. Shaped like the New Test Data Set dialog. A production
 * variant spreads its passwords to a variant more people use, so its name
 * must be typed first; the server checks the same.
 */
function ImportTestDataDialog({
  open,
  onOpenChange,
  target,
  variants,
  canCopyCredentials,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The variant the page shows, which the import copies into. */
  target: Variant
  /** Every variant of the app. The target is left out of the list. */
  variants: Variant[]
  canCopyCredentials: boolean
  onImported: (result: ImportTestDataResult, source: Variant) => void
}) {
  const [sourceId, setSourceId] = useState('')
  const [typed, setTyped] = useState('')
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setSourceId('')
      setTyped('')
      setError(null)
    }
  }, [open])

  const sources = variants.filter((v) => v.id !== target.id)
  const source = sources.find((v) => v.id === sourceId)
  const fromProduction = source?.status === 'production'
  const ready = !!source && (!fromProduction || typed === source.name) && !importing

  const options: SearchableSelectOption[] = sources.map((v) => ({
    value: v.id,
    label: v.name,
    searchText: `${v.name} ${v.status} ${v.baseUrl ?? ''}`,
    trailing: (
      <span className="flex items-center gap-2 min-w-0">
        {v.status && <Badge variant={v.status as never} className="text-[10px] px-1.5 py-0">{v.status}</Badge>}
        <span className="font-mono text-[11px] text-muted-foreground truncate">{v.baseUrl}</span>
      </span>
    ),
  }))

  async function handleImport() {
    if (!source || !ready) return
    setImporting(true)
    setError(null)
    try {
      const result = await testDataAPI.importFrom(target.id, source.id, fromProduction ? typed : undefined)
      onImported(result, source)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !importing) onOpenChange(false) }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import Test Data from another variant</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <label htmlFor="import-test-data-source" className="block text-sm font-medium mb-1">Copy from</label>
          <SearchableSelect
            id="import-test-data-source"
            value={sourceId}
            onChange={(v) => { setSourceId(v); setTyped(''); setError(null) }}
            options={options}
            placeholder="Pick a variant…"
            searchPlaceholder="Search variants"
            optionClassName="font-sans"
            aria-label="Copy from"
          />

          {source && !fromProduction && (
            <ul className="mt-3 list-disc pl-5 space-y-1.5 text-sm">
              <li>
                {source.name}'s own Test Data Sets, with their columns, rows and uploaded files.{' '}
                <span className="text-muted-foreground">Single-use sets start with every row unused.</span>
              </li>
              {canCopyCredentials ? (
                <li>
                  {source.name}'s credentials for any role {target.name} doesn't have yet, with sign-in pages moved to {target.name}'s address.{' '}
                  <span className="text-muted-foreground">Passwords stay encrypted.</span>
                </li>
              ) : (
                <li>Credentials aren't copied, because you can't change credentials.</li>
              )}
              <li>
                Importing again adds any columns {source.name}'s sets have gained since, and keeps values you changed on {target.name}.
              </li>
              <li>Sets that belong to no variant aren't copied. Any variant's tests can already use them.</li>
            </ul>
          )}

          {source && fromProduction && (
            <>
              <div className="mt-3 rounded border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40 p-3 text-sm">
                {canCopyCredentials ? (
                  <>
                    <div className="font-medium text-amber-800 dark:text-amber-300">
                      {source.name}'s passwords will be copied to {target.name}.
                    </div>
                    <div className="text-muted-foreground mt-0.5">
                      Anyone who can change Test Data on {target.name} can use them. Change them after the import if {target.name} should have its own.
                    </div>
                  </>
                ) : (
                  <div className="font-medium text-amber-800 dark:text-amber-300">
                    {source.name} is a production variant. Its Test Data Sets will be copied to {target.name}.
                  </div>
                )}
              </div>
              <TextField
                id="import-test-data-confirm"
                label={<>Type <b>{source.name}</b> to import</>}
                labelClassName="block font-normal leading-normal mt-3 mb-1"
                autoComplete="off"
                value={typed}
                onChange={setTyped}
                onKeyDown={(e) => { if (e.key === 'Enter') void handleImport() }}
              />
            </>
          )}

          {error && <p className="text-sm text-destructive mt-3">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onPress={() => onOpenChange(false)} disabled={importing}>
            Cancel
          </Button>
          <Button onPress={() => void handleImport()} disabled={!ready}>
            {importing ? 'Importing…' : 'Import'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The line under a Set of rows a form should refuse: what it is, and the
 * Set it was made from with that Set's form version. The main Set may be
 * gone, and then only what it is is said. */
function refusedRowsLine(main: TestDataSetSummary | undefined): string {
  if (!main) return 'Rows the form should refuse'
  const version = main.formSchema?.version ? `, version ${main.formSchema.version}` : ''
  return `Rows the form should refuse · from ${main.name}${version}`
}

function CatalogRow({
  set,
  copiedFrom,
  refusedFrom,
  href,
  usedByHref,
  onOpen,
  onDelete,
}: {
  set: TestDataSetSummary
  /** The variant an imported set came from, by name. */
  copiedFrom?: string
  /** On a Set of rows a form should refuse: the Set it was made from,
   * when it is in the list. */
  refusedFrom?: TestDataSetSummary
  /** The Set's page: its name links there. */
  href: string
  /** The Set's "Tests using this Set" tab. */
  usedByHref: string
  onOpen: () => void
  onDelete: () => void
}) {
  const tz = useUserTimezone()
  // Show the first 5 user columns; system columns ($CONSUMED) and any
  // beyond five collapse into "+N more" so a wide-column Set doesn't
  // wrap the row.
  const userColumns = set.columns.filter((c) => !c.system)
  const visibleCols = userColumns.slice(0, 5)
  const overflow = userColumns.length - visibleCols.length
  const sensitiveCount = userColumns.filter((c) => c.sensitive).length
  // Where the Set came from, under its name: another variant, a form
  // schema, or both (a copied Set keeps the form it was made from).
  const origin = [
    copiedFrom ? `Copied from ${copiedFrom}` : null,
    set.formSchema
      ? `From form schema${set.formSchema.version ? `, version ${set.formSchema.version}` : ''}`
      : null,
  ].filter((part): part is string => part !== null)

  return (
    // The row opens the Set on a click anywhere on it, or Enter on it.
    // The name stays a link too, so it can open in a new tab; the links
    // and Delete keep their own press.
    <TableRow
      id={set._id}
      className="border-b-0 border-t hover:bg-muted/30"
      onAction={onOpen}
    >
      <TableCell className="px-3 py-3">
        <Button
          variant="bare"
          href={href}
          aria-label={`Open Set ${set.name}`}
          className="block font-medium"
        >
          {set.name}
        </Button>
        <div className="text-xs text-muted-foreground mt-0.5">
          {/* A Set of rows to refuse says what it is and where it came
              from instead. Its own time is in Last modified. */}
          {set.refusedRowsOf
            ? [refusedRowsLine(refusedFrom), ...(copiedFrom ? [`Copied from ${copiedFrom}`] : [])].join(' · ')
            : origin.length > 0
              ? `${origin.join(' · ')} · ${formatRelative(new Date(set.updatedAt), tz)}`
              : `Updated ${formatRelative(new Date(set.updatedAt), tz)}`}
        </div>
      </TableCell>
      <TableCell className="px-3 py-3 text-muted-foreground">
        <div className="flex items-center gap-1 flex-wrap">
          {/* Column names are tags, so the shared Chip with no press or
              link: the Set's name is the link. */}
          {visibleCols.map((c) => (
            <Chip key={c.name} className="gap-1 py-0.5 font-normal hover:bg-transparent">
              {c.sensitive && <Lock className="h-3 w-3 text-amber-600" />}
              {c.name}
            </Chip>
          ))}
          {overflow > 0 && (
            <span className="text-xs">+{overflow} more</span>
          )}
          {sensitiveCount > 0 && (
            <span className="text-xs text-amber-700 ml-1">
              ({sensitiveCount} sensitive)
            </span>
          )}
        </div>
      </TableCell>
      <TableCell className="px-3 py-3 text-right tabular-nums">
        {set.rowCount.toLocaleString()}
      </TableCell>
      <TableCell className="px-3 py-3 text-right">
        {set.usedByCount === 0 ? (
          <span className="text-muted-foreground tabular-nums">—</span>
        ) : (
          <Button
            variant="bare"
            href={usedByHref}
            className="inline-flex items-center gap-1 text-xs hover:underline text-foreground tabular-nums"
            title={`See the ${set.usedByCount} test${set.usedByCount === 1 ? '' : 's'} using this Set`}
          >
            <Link2 className="h-3 w-3 text-muted-foreground" />
            {set.usedByCount.toLocaleString()}
          </Button>
        )}
      </TableCell>
      <TableCell className="px-3 py-3 text-muted-foreground text-xs">
        {set.lastModifiedBy ? (
          <div className="flex flex-col">
            <span className="text-foreground">{set.lastModifiedBy.name}</span>
            <span>{formatRelative(new Date(set.updatedAt), tz)}</span>
          </div>
        ) : (
          <span>{formatLocalDateTime(set.updatedAt, tz)}</span>
        )}
      </TableCell>
      <TableCell className="px-3 py-3 w-12">
        <Button
          variant="bare"
          type="button"
          aria-label={`Delete ${set.name}`}
          className="text-muted-foreground hover:text-destructive p-1"
          onPress={onDelete}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </TableCell>
    </TableRow>
  )
}

/** Crude relative-time formatter for the catalog "Updated X ago"
 * subtitle. Falls back to the full timestamp once we cross 30 days
 * because relative deltas at that scale stop being useful. The date is
 * the one in `tz`, the viewer's zone. */
function formatRelative(d: Date, tz: string): string {
  const now = Date.now()
  const delta = now - d.getTime()
  const min = 60_000
  const hr = 60 * min
  const day = 24 * hr
  if (delta < min) return 'just now'
  if (delta < hr) return `${Math.floor(delta / min)}m ago`
  if (delta < day) return `${Math.floor(delta / hr)}h ago`
  if (delta < 30 * day) return `${Math.floor(delta / day)}d ago`
  return formatDate(d, tz)
}
