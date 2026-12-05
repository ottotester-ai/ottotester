/**
 * CSV export control for the quality detail reports.
 *
 * A contemporary download-icon button that opens a two-item menu:
 * "Scores only" (numeric, pivot-friendly) and "Full" (adds evidence
 * prose + token breakdown). Self-contained — given a `fetchCsv`
 * function it handles the blob → object-URL → anchor-click download
 * dance, so both report wrappers reuse it unchanged.
 */
import { useEffect, useRef, useState } from 'react'
import { Download } from 'lucide-react'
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
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  // Close the menu on an outside click.
  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [open])

  async function run(mode: CsvMode) {
    setOpen(false)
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

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        disabled={busy}
        onClick={singleAction ? () => run('scores') : () => setOpen(o => !o)}
        title="Export / save as CSV"
        className="inline-flex h-9 items-center gap-2 rounded-lg border border-input bg-card px-3 text-xs font-semibold hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
      >
        <Download size={16} />
        {busy ? 'Exporting…' : 'CSV'}
      </button>
      {!singleAction && open && (
        <div className="absolute right-0 z-20 mt-1 w-64 rounded-lg border border-input bg-card p-1 shadow-lg">
          <button
            type="button"
            onClick={() => run('scores')}
            className="w-full rounded-md px-2.5 py-2 text-left hover:bg-accent"
          >
            <div className="text-xs font-semibold">Scores only</div>
            <div className="text-[11px] text-muted-foreground">{scoresDescription}</div>
          </button>
          <button
            type="button"
            onClick={() => run('full')}
            className="w-full rounded-md px-2.5 py-2 text-left hover:bg-accent"
          >
            <div className="text-xs font-semibold">Full</div>
            <div className="text-[11px] text-muted-foreground">{fullDescription}</div>
          </button>
        </div>
      )}
      {error && <div className="absolute right-0 mt-1 text-[11px] text-red-600">{error}</div>}
    </div>
  )
}
