/**
 * The dashed area a file is dropped on or chosen from, shaped like Upload
 * CSV's. Choosing and dropping both work, and choosing the same file again
 * still reads it.
 *
 * Shared by the dialogs that take a file: a form's JSON Schema on the Data
 * Sets tab, and a zip of tests on the Tests page's Import Tests.
 */
import { useState, type ReactNode } from 'react'
import { Upload } from 'lucide-react'
import { cn } from '@/lib/utils'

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

export function FileDropArea({ multiple, accept, title, linkText, detail, onFiles }: FileDropAreaProps) {
  const [over, setOver] = useState(false)
  return (
    <label
      className={cn(
        'block border-2 border-dashed rounded p-6 text-center text-sm cursor-pointer hover:bg-muted/30 transition',
        over && 'bg-muted/30',
      )}
      onDragOver={(e) => {
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault()
        setOver(false)
        onFiles(Array.from(e.dataTransfer.files))
      }}
    >
      <Upload className="h-6 w-6 mx-auto mb-2 text-muted-foreground" />
      <div className="font-medium">
        {title} <span className="text-primary">{linkText}</span>
      </div>
      {detail && <div className="text-xs text-muted-foreground mt-1">{detail}</div>}
      <input
        type="file"
        accept={accept}
        multiple={multiple}
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? [])
          // Cleared so choosing the same file again still reads it.
          e.target.value = ''
          onFiles(picked)
        }}
      />
    </label>
  )
}
