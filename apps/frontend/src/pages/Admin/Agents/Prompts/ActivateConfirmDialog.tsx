/**
 * Confirm modal for making a version the active one: from an older
 * version's Activate button in the versions rail, and from "Use the
 * current default", where the version is saved only once the admin
 * confirms. The activate endpoint needs no commit message (the audit row
 * records before and after, and who), but the admin should still see
 * which version goes live, and how to go back.
 */
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui'
import type { AdminPromptVersion } from '@/lib/api'

/** The version to make active. `pending` when it doesn't exist yet and is
 * saved on confirm, so `version` is the number it will get. */
export type ActivateTarget = Pick<AdminPromptVersion, 'version' | 'commitMessage'> & { pending?: boolean }

export interface ActivateConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: ActivateTarget | null
  /** What's currently active — included so the confirmation copy
   * can say "in place of v7", not just "v3". */
  currentVersion: number | null
  onConfirm: () => Promise<void>
  activating?: boolean
}

export function ActivateConfirmDialog({
  open,
  onOpenChange,
  target,
  currentVersion,
  onConfirm,
  activating = false,
}: ActivateConfirmDialogProps) {
  if (!target) return null
  return (
    <Dialog open={open} onOpenChange={(o) => !activating && onOpenChange(o)}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Activate v{target.version}?</DialogTitle>
          <DialogDescription>
            {currentVersion === null
              ? `v${target.version} becomes the version the agents use.`
              : `v${target.version} becomes the version the agents use, in place of v${currentVersion}. v${currentVersion} stays in the list, and you can make it active again at any time.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-2">
          <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
            <div className="font-mono text-xs text-muted-foreground">
              v{target.version}{target.pending ? ' · saved when you confirm' : ''}
            </div>
            <div className="mt-1">{target.commitMessage}</div>
          </div>
          <p className="text-xs text-muted-foreground">
            Agents use the new version from their next run.
          </p>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={activating}>Cancel</Button>
          <Button onClick={() => void onConfirm()} disabled={activating}>
            {activating ? 'Activating…' : `Activate v${target.version}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
