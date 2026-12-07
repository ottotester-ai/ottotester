/**
 * CSV export control for the quality detail reports.
 *
 * A download-icon button that opens a two-item menu (the shared KebabMenu):
 * "Scores only" (numeric, pivot-friendly) and "Full" (adds evidence
 * prose + token breakdown). Self-contained — given a `fetchCsv`
 * function it handles the blob → object-URL → anchor-click download
 * dance, so both report wrappers reuse it unchanged.
 */
import { useState } from 'react'
import { Download } from 'lucide-react'
import { KebabMenu } from '@/components/ui'
import type { CsvMode } from '@/lib/api'

/** Menu copy for the two export modes. Defaults describe the Test / Plan /
 * Heal reports (identity + scores + efficiency; full adds token split);
 * a report whose rows carry no efficiency or token columns (CQI)
 * passes its own accurate copy so the menu never promises columns the CSV
 * doesn't have. */
const DEFAULT_SCORES_DESCRIPTION = 'Identity + numeric scores + band + efficiency. Pivot-friendly.'
const DEFAULT_FULL_DESCRIPTION = 'Adds evidence prose and the prompt / completion token split.'

export function CsvExportButton({
  fetchCsv,
  filenameBase,
  scoresDescription = DEFAULT_SCORES_DESCRIPTION,
  fullDescription = DEFAULT_FULL_DESCRIPTION,
  singleAction = false,
}: {
  fetchCsv: (mode: CsvMode) => Promise<Blob>
  filenameBase: string
  scoresDescription?: string
  fullDescription?: string
  /** One download, no menu — for a report with no scores-vs-full split
   * (the Cost report). The button downloads directly on click and
   * `fetchCsv` is called with `'scores'`, which such a report ignores. */
  singleAction?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function run(mode: CsvMode) {
    setBusy(true)
    setError(null)
    try {
      const blob = await fetchCsv(mode)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${filenameBase}-${mode}-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed')
    } finally {
      setBusy(false)
    }
  }

  const buttonClass =
    'inline-flex h-9 items-center gap-2 rounded-lg border border-input bg-card px-3 text-xs font-semibold hover:bg-accent hover:text-accent-foreground disabled:opacity-50 data-[disabled]:opacity-50'
  const face = (
    <>
      <Download size={16} />
      {busy ? 'Exporting…' : 'CSV'}
    </>
  )

  return (
    <div className="relative">
      {singleAction ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => run('scores')}
          title="Export / save as CSV"
          className={buttonClass}
        >
          {face}
        </button>
      ) : (
        // A menu of the two downloads: React Aria's, through the shared
        // KebabMenu, so the arrow keys, Escape and a click outside work.
        <KebabMenu
          ariaLabel="Export / save as CSV"
          trigger={face}
          triggerClassName={buttonClass}
          triggerTitle="Export / save as CSV"
          triggerDisabled={busy}
          menuClassName="w-64"
          items={[
            { key: 'scores', label: 'Scores only', detail: scoresDescription, onClick: () => void run('scores') },
            { key: 'full', label: 'Full', detail: fullDescription, onClick: () => void run('full') },
          ]}
        />
      )}
      {error && <div className="absolute right-0 mt-1 text-[11px] text-red-600">{error}</div>}
    </div>
  )
}
