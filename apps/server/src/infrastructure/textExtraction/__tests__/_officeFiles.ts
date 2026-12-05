/**
 * Builds small Office files (Word, Excel, PowerPoint) at test time, so
 * the text-reader tests need no committed binary fixtures. Each is the
 * smallest package its reader accepts: the content-type list, the
 * package relationships, and the main part.
 *
 * The content-type list matters beyond the readers: `sniffContent` reads
 * it to tell `.docx` from `.docm` and `.xlsx` from `.xlsm`, which share
 * every file name inside the zip.
 *
 * Shared by the text-reader tests and the link-route tests, which feed
 * these bytes through a faked download into the real readers.
 */
import JSZip from 'jszip'

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

async function pack(files: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(files)) zip.file(name, content)
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
}

function contentTypes(overrides: Record<string, string>): string {
  return (
    XML +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    Object.entries(overrides)
      .map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`)
      .join('') +
    '</Types>'
  )
}

function packageRels(mainPart: string): string {
  return (
    XML +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="${mainPart}"/>` +
    '</Relationships>'
  )
}

/** A one-paragraph Word document. `macroEnabled` marks it as `.docm`. */
export async function makeDocx(
  paragraphText: string,
  opts: { bookmark?: string; macroEnabled?: boolean } = {},
): Promise<Buffer> {
  const mainType = opts.macroEnabled
    ? 'application/vnd.ms-word.document.macroEnabled.main+xml'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
  const bookmark = opts.bookmark
    ? `<w:bookmarkStart w:id="0" w:name="${opts.bookmark}"/><w:bookmarkEnd w:id="0"/>`
    : ''
  return pack({
    '[Content_Types].xml': contentTypes({ 'word/document.xml': mainType }),
    '_rels/.rels': packageRels('word/document.xml'),
    'word/document.xml':
      XML +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      `<w:body><w:p>${bookmark}<w:r><w:t>${escapeXml(paragraphText)}</w:t></w:r></w:p></w:body>` +
      '</w:document>',
  })
}

/** A PowerPoint package with no slides: enough for its type to be read. */
export async function makePptx(): Promise<Buffer> {
  return pack({
    '[Content_Types].xml': contentTypes({
      'ppt/presentation.xml': 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
    }),
    '_rels/.rels': packageRels('ppt/presentation.xml'),
    'ppt/presentation.xml':
      XML + '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
  })
}

/** A cell as the tests write it. A date is saved the way Excel saves
 * one: a day count with a date format. A formula is saved with its
 * last result, as Excel does. */
export type CellInput =
  | string
  | number
  | boolean
  | null
  | { date: Date }
  | { formula: string; result: number }

export interface SheetInput {
  name: string
  rows: CellInput[][]
}

function columnName(index: number): string {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name
  }
  return name
}

/** Excel's day count: days since 30 December 1899, in UTC. */
function excelSerial(date: Date): number {
  return (date.getTime() - Date.UTC(1899, 11, 30)) / 86_400_000
}

function cellXml(ref: string, cell: CellInput): string {
  if (cell === null) return ''
  if (typeof cell === 'string') {
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>`
  }
  if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`
  if (typeof cell === 'boolean') return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`
  if ('date' in cell) {
    const serial = excelSerial(cell.date)
    // Style 1 is a date format, style 2 a date-and-time format.
    return `<c r="${ref}" s="${Number.isInteger(serial) ? 1 : 2}"><v>${serial}</v></c>`
  }
  return `<c r="${ref}"><f>${escapeXml(cell.formula)}</f><v>${cell.result}</v></c>`
}

/** A workbook with the given sheets, in order. `padding` adds that many
 * spaces inside the first sheet, which compress to almost nothing but
 * count fully when unpacked. `lockedSheets` locks every sheet against
 * edits, without a password to open the file. `macroEnabled` marks it
 * as `.xlsm`. */
export async function makeWorkbook(
  sheets: SheetInput[],
  opts: { padding?: number; lockedSheets?: boolean; macroEnabled?: boolean } = {},
): Promise<Buffer> {
  const mainType = opts.macroEnabled
    ? 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'
    : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'
  const files: Record<string, string> = {
    '_rels/.rels': packageRels('xl/workbook.xml'),
    'xl/workbook.xml':
      XML +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>` +
      sheets.map((s, i) => `<sheet name="${escapeXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
      '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels':
      XML +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets
        .map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
        .join('') +
      `<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/>` +
      '</Relationships>',
    'xl/styles.xml':
      XML +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="3">' +
      '<xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/>' +
      '</cellXfs></styleSheet>',
  }
  const overrides: Record<string, string> = {
    'xl/workbook.xml': mainType,
    'xl/styles.xml': 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
  }
  sheets.forEach((sheet, i) => {
    const part = `xl/worksheets/sheet${i + 1}.xml`
    overrides[part] = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
    const rows = sheet.rows
      .map((row, r) => `<row r="${r + 1}">${row.map((cell, c) => cellXml(`${columnName(c)}${r + 1}`, cell)).join('')}</row>`)
      .join('')
    const padding = i === 0 && opts.padding ? ' '.repeat(opts.padding) : ''
    const lock = opts.lockedSheets ? '<sheetProtection sheet="1" objects="1" scenarios="1"/>' : ''
    files[part] =
      XML +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      `<sheetData>${padding}${rows}</sheetData>${lock}</worksheet>`
  })
  files['[Content_Types].xml'] = contentTypes(overrides)
  return pack(files)
}

/** The first bytes of an Office "compound file": the container both a
 * password-protected `.xlsx` and a legacy `.xls` use. Enough for the
 * type sniff, which is all the reader looks at before refusing it. */
export function compoundFileBytes(): Buffer {
  const bytes = Buffer.alloc(1024)
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(bytes)
  return bytes
}
