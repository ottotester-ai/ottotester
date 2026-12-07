/**
 * The dashed area a file is dropped on or chosen from, shaped like Upload
 * CSV's. Choosing and dropping both work, and choosing the same file again
 * still reads it.
 *
 * Shared by the dialogs that take a file: a form's JSON Schema on the Data
 * Sets tab, and a zip of tests on the Tests page's Import Tests.
 */
import type { ReactNode } from 'react'
import { Upload } from 'lucide-react'
import { DropZone, FileTrigger } from '@/components/ui'

export interface FileDropAreaProps {
  multiple: boolean
  /** The files the picker offers, as an `<input accept>` lists them. */
  accept: string
  /** The words before the link, such as "Drop the export here, or". */
  title: string
  linkText: string
  /** A line under the title, such as what the file should hold. */
  detail?: ReactNode
  onFiles: (files: File[]) => void
}

/**
 * A `DropZone` holding one big `FileTrigger`: a click anywhere in the area
 * opens the picker, as before, and now Tab and Enter do too.
 */
export function FileDropArea({ multiple, accept, title, linkText, detail, onFiles }: FileDropAreaProps) {
  return (
    <DropZone
      aria-label={`${title} ${linkText}`}
      onFiles={onFiles}
      className="block rounded border-2 border-dashed text-sm transition data-[drop-target]:bg-muted/30"
    >
      <FileTrigger
        accept={accept}
        multiple={multiple}
        onFiles={onFiles}
        className="block w-full cursor-pointer rounded p-6 text-center hover:bg-muted/30"
      >
        <Upload className="h-6 w-6 mx-auto mb-2 text-muted-foreground" aria-hidden />
        <div className="font-medium">
          {title} <span className="text-primary">{linkText}</span>
        </div>
        {detail && <div className="text-xs text-muted-foreground mt-1">{detail}</div>}
      </FileTrigger>
    </DropZone>
  )
}
