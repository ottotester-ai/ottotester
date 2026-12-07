/**
 * Export Tests: asks for the passphrase that locks the export, typed twice.
 *
 * Every export holds everything for the variant, passwords included, so
 * every export is locked; there is no unlocked choice. The passphrase is
 * the person's own and can't be recovered, which the dialog says. It goes
 * to the server in the request body only.
 *
 * Built to the approved design: a field for the passphrase and
 * one to confirm it, a help line, and Export grayed out until the
 * passphrase has at least 12 characters and both match.
 */
import { useEffect, useState } from 'react'
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  PasswordInput,
} from '@/components/ui'

/** The fewest characters a passphrase may have; the server checks again. */
export const MIN_PASSPHRASE_LENGTH = 12

export interface ExportTestsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The variant's name, as the subtitle says it. */
  variantName: string
  /** True while the export downloads. */
  exporting: boolean
  /** Start the export with the passphrase. The dialog closes when it
   * resolves true, and stays open on false so the person can try again. */
  onExport: (passphrase: string) => Promise<boolean>
}

export function ExportTestsDialog({ open, onOpenChange, variantName, exporting, onExport }: ExportTestsDialogProps) {
  const [passphrase, setPassphrase] = useState('')
  const [confirm, setConfirm] = useState('')

  // A fresh dialog each time it opens: a passphrase never lingers.
  useEffect(() => {
    if (!open) return
    setPassphrase('')
    setConfirm('')
  }, [open])

  const tooShort = passphrase.length > 0 && passphrase.length < MIN_PASSPHRASE_LENGTH
  const mismatch = confirm.length > 0 && confirm !== passphrase
  const ready = passphrase.length >= MIN_PASSPHRASE_LENGTH && confirm === passphrase

  async function handleExport() {
    if (!ready || exporting) return
    if (await onExport(passphrase)) onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Export Tests</DialogTitle>
          <DialogDescription>Download everything for {variantName} as a locked zip.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <PasswordInput
            label="Passphrase"
            id="export-passphrase"
            value={passphrase}
            onChange={setPassphrase}
            autoComplete="new-password"
            revealLabel="passphrase"
            errorMessage={tooShort ? `Use at least ${MIN_PASSPHRASE_LENGTH} characters.` : undefined}
            className={tooShort ? 'border-destructive' : undefined}
            autoFocus
          />
          <PasswordInput
            label="Confirm passphrase"
            id="export-passphrase-confirm"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
            revealLabel="passphrase confirmation"
            description={mismatch ? undefined : "Anyone opening the zip needs it. It can't be recovered."}
            errorMessage={mismatch ? "Doesn't match." : undefined}
            className={mismatch ? 'border-destructive' : undefined}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleExport()
            }}
          />
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onPress={() => onOpenChange(false)} disabled={exporting}>
            Cancel
          </Button>
          <Button onPress={() => void handleExport()} disabled={!ready || exporting}>
            {exporting ? 'Exporting…' : 'Export'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
