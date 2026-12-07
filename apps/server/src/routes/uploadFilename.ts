/**
 * The name a stored file or reference document is saved and shown under,
 * cleaned from what the uploader sent (or, for a linked web page, its
 * title). The upload routes in `applications.ts` and `testDataSets.ts`
 * both use it, so they keep one rule.
 */

/** Characters that end a line for a regex `.`, which the rule below
 * follows: a path is dropped from one line only. */
const LINE_BREAKS = new Set(['\n', '\r', '\u2028', '\u2029'])

/**
 * Drop the path in front of a name: on the first line that holds a `/`
 * or `\`, everything from the line's start through its last slash.
 * Lines before it are kept. This is what `raw.replace(/.*[\\/]/, '')`
 * did, since `.` stops at a line break, but in one pass, so a long
 * name takes time in step with its length.
 */
function dropPath(raw: string): string {
  let lineStart = 0
  let lastSlash = -1
  for (let i = 0; i <= raw.length; i++) {
    const c = raw[i]
    if (c === undefined || LINE_BREAKS.has(c)) {
      if (lastSlash !== -1) return raw.slice(0, lineStart) + raw.slice(lastSlash + 1)
      lineStart = i + 1
      continue
    }
    if (c === '/' || c === '\\') lastSlash = i
  }
  return raw
}

/** Clean a filename for storage and display. Drops path components
 * (`/path/to/file.txt` → `file.txt`, `C:\foo\bar.docx` → `bar.docx`),
 * removes ASCII control characters, and caps the length at 200
 * characters. Keeps Unicode and case: people name files in their own
 * languages. */
export function sanitizeFilename(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return dropPath(raw).replace(/[\x00-\x1F\x7F]+/g, '').slice(0, 200)
}
