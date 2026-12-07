/**
 * The CSV upload dialog, end to end in the browser part: choose a file,
 * see its row count, and send the rows with Upload.
 *
 * A global AMD loader is put in place before the file is chosen, the
 * way the Tests page's code editor leaves one behind. Without the fix
 * the dialog showed "0 rows" and an error. This file must be the first
 * to load papaparse in its worker, so the loader is there for that
 * first load.
 *
 * The later cases cover what the real reader does with awkward files: a
 * file with one column, mixed line endings, carriage returns inside quoted
 * values, quote marks inside a value, a semicolon-separated file, a broken
 * file, and spaces at either end of a value.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { TestDataSetColumn } from '@/lib/api'
import { dropFiles } from '@/__tests__/dropFiles'

const apiState = vi.hoisted(() => ({
  consumedSummary: vi.fn(),
  importCsv: vi.fn(),
}))
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    testDataSetsAPI: {
      ...actual.testDataSetsAPI,
      consumedSummary: apiState.consumedSummary,
      importCsv: apiState.importCsv,
    },
  }
})

const { CsvUploadModal } = await import('../TestDataSetEditor')

type GlobalWithDefine = { define?: ((deps: unknown, factory: unknown) => void) & { amd?: unknown } }
const g = globalThis as GlobalWithDefine

const COLUMNS: TestDataSetColumn[] = [
  { name: 'firstName', type: 'string', sensitive: false, system: false },
  { name: 'lastName', type: 'string', sensitive: false, system: false },
]

const FIVE_ROWS = [
  'firstName,lastName',
  'Ada,Lovelace',
  'Grace,Hopper',
  'Alan,Turing',
  'Katherine,Johnson',
  'Edsger,Dijkstra',
].join('\n')

afterEach(() => {
  delete g.define
})

describe('CsvUploadModal', () => {
  it('reads a 5-row CSV and uploads its rows while a global AMD loader is on the page', async () => {
    const amd = { jQuery: true }
    g.define = Object.assign(() => {}, { amd })
    apiState.consumedSummary.mockResolvedValue({ consumed: 0, total: 0 })
    const write = { summary: { rowCount: 5 }, write: { appended: 5, total: 5 } }
    apiState.importCsv.mockResolvedValue(write)
    const onUploaded = vi.fn()

    render(
      <CsvUploadModal
        open
        setId="set-1"
        setName="People"
        columns={COLUMNS}
        onClose={() => {}}
        onUploaded={onUploaded}
      />,
    )

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).not.toBeNull()
    const file = new File([FIVE_ROWS], 'people.csv', { type: 'text/csv' })
    fireEvent.change(input, { target: { files: [file] } })

    expect(await screen.findByText('5 rows')).toBeInTheDocument()
    expect(screen.getByText('people.csv')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))

    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith(write))
    expect(apiState.importCsv).toHaveBeenCalledTimes(1)
    const [setId, payload] = apiState.importCsv.mock.calls[0]
    expect(setId).toBe('set-1')
    expect(payload.mode).toBe('append')
    expect(payload.headers).toEqual(['firstName', 'lastName'])
    expect(payload.rows).toHaveLength(5)
    expect(payload.rows[4]).toEqual({ firstName: 'Edsger', lastName: 'Dijkstra' })
    expect(g.define?.amd).toBe(amd)
  })
})

describe('CsvUploadModal reading awkward files', () => {
  const ONE_COLUMN: TestDataSetColumn[] = [
    { name: 'patentNumber', type: 'string', sensitive: false, system: false },
  ]
  const PATENTS = Array.from({ length: 10 }, (_, i) => `US17446${i}`)

  /** Open the dialog for `columns`, pick a file holding `text`, and wait
   * for the reader to finish. "0 rows" shows the moment a file is picked,
   * so finishing means a nonzero count or an error. */
  async function pick(text: string, columns: TestDataSetColumn[] = ONE_COLUMN) {
    apiState.consumedSummary.mockResolvedValue({ consumed: 0, total: 0 })
    apiState.importCsv.mockReset()
    apiState.importCsv.mockResolvedValue({ summary: { rowCount: 0 }, write: { appended: 0, total: 0 } })
    render(
      <CsvUploadModal
        open
        setId="set-1"
        setName="Patents"
        columns={columns}
        onClose={() => {}}
        onUploaded={() => {}}
      />,
    )
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File([text], 'data.csv', { type: 'text/csv' })] } })
    await waitFor(() =>
      expect(screen.queryByText(/^[1-9]\d* rows?$/) ?? screen.queryByText(/^Parse error: /)).not.toBeNull(),
    )
  }

  /** Click Upload and return the rows sent to the server. */
  async function uploadedRows(): Promise<Array<Record<string, string>>> {
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    await waitFor(() => expect(apiState.importCsv).toHaveBeenCalledTimes(1))
    return apiState.importCsv.mock.calls[0][1].rows
  }

  it('reads a one-column file, shows its row count and no error, and uploads it', async () => {
    await pick(['patentNumber', ...PATENTS].join('\n') + '\n')

    expect(screen.getByText('10 rows')).toBeInTheDocument()
    expect(screen.queryByText(/Parse error/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Upload' })).toBeEnabled()

    const rows = await uploadedRows()
    expect(apiState.importCsv.mock.calls[0][1].headers).toEqual(['patentNumber'])
    expect(rows).toEqual(PATENTS.map((patentNumber) => ({ patentNumber })))
  })

  it('drops the line ending when the header ends in a newline and later lines in a carriage return and newline', async () => {
    await pick('patentNumber\n' + PATENTS.map((p) => `${p}\r\n`).join(''))

    expect(screen.getByText('10 rows')).toBeInTheDocument()
    const rows = await uploadedRows()
    expect(rows).toEqual(PATENTS.map((patentNumber) => ({ patentNumber })))
  })

  it('treats a carriage return on its own as a line ending after a header that ends in a newline', async () => {
    await pick('patentNumber\nUS174465\rUS174466\r')

    expect(screen.getByText('2 rows')).toBeInTheDocument()
    const rows = await uploadedRows()
    expect(rows).toEqual([{ patentNumber: 'US174465' }, { patentNumber: 'US174466' }])
  })

  it('keeps carriage returns inside quoted values, the way Export CSV writes them', async () => {
    await pick('patentNumber\n"US174465\r"\r\n"two\r\nlines"\r\nUS174466\r\n')

    expect(screen.getByText('3 rows')).toBeInTheDocument()
    const rows = await uploadedRows()
    expect(rows).toEqual([
      { patentNumber: 'US174465\r' },
      { patentNumber: 'two\r\nlines' },
      { patentNumber: 'US174466' },
    ])
  })

  it('does not read a quote mark inside a value as the start of a quoted value', async () => {
    await pick('item\r\n12" pizza\r\n14" pizza\r\n', [
      { name: 'item', type: 'string', sensitive: false, system: false },
    ])

    expect(screen.getByText('2 rows')).toBeInTheDocument()
    const rows = await uploadedRows()
    expect(rows).toEqual([{ item: '12" pizza' }, { item: '14" pizza' }])
  })

  it('does not read a quote after a semicolon as the start of a quoted value when the file is not semicolon-separated', async () => {
    await pick('item\n12;" pizza\r\n14" pizza\r\n', [
      { name: 'item', type: 'string', sensitive: false, system: false },
    ])

    expect(screen.getByText('2 rows')).toBeInTheDocument()
    const rows = await uploadedRows()
    expect(rows).toEqual([{ item: '12;" pizza' }, { item: '14" pizza' }])
  })

  it('keeps a line break inside a quoted value in a semicolon-separated file', async () => {
    await pick('code;note\nA1;"first\r\nsecond"\r\nA2;plain\r\n', [
      { name: 'code', type: 'string', sensitive: false, system: false },
      { name: 'note', type: 'string', sensitive: false, system: false },
    ])

    expect(screen.getByText('2 rows')).toBeInTheDocument()
    const rows = await uploadedRows()
    expect(apiState.importCsv.mock.calls[0][1].headers).toEqual(['code', 'note'])
    expect(rows).toEqual([
      { code: 'A1', note: 'first\r\nsecond' },
      { code: 'A2', note: 'plain' },
    ])
  })

  it('shows the error and keeps Upload disabled for a quote that is never closed', async () => {
    await pick('patentNumber\n"US174465\nUS174466\n')

    expect(screen.getByText(/^Parse error: /)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled()
  })

  it('keeps spaces at the start and end of a value', async () => {
    await pick('patentNumber\n  US174465\nUS174466  \n')

    const rows = await uploadedRows()
    expect(rows).toEqual([{ patentNumber: '  US174465' }, { patentNumber: 'US174466  ' }])
  })
})

describe('CsvUploadModal replacing and dropping files', () => {
  function open() {
    apiState.consumedSummary.mockResolvedValue({ consumed: 0, total: 0 })
    apiState.importCsv.mockReset()
    apiState.importCsv.mockResolvedValue({ summary: { rowCount: 0 }, write: { appended: 0, total: 0 } })
    render(
      <CsvUploadModal open setId="set-1" setName="People" columns={COLUMNS} onClose={() => {}} onUploaded={() => {}} />,
    )
  }
  const choose = (file: File) =>
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [file] } })

  it('uploads the replacing file, even when the replaced one finishes reading later', async () => {
    open()
    // old.csv reads slowly: its text arrives only when the test says so.
    let finishOld!: (text: string) => void
    const oldFile = new File([''], 'old.csv', { type: 'text/csv' })
    oldFile.text = () => new Promise<string>((resolve) => { finishOld = resolve })
    choose(oldFile)
    fireEvent.click(await screen.findByRole('button', { name: 'Replace' }))

    choose(new File(['firstName,lastName\nGrace,Hopper\n'], 'new.csv', { type: 'text/csv' }))
    expect(await screen.findByText('1 row')).toBeInTheDocument()

    finishOld('firstName,lastName\nOld,One\nOld,Two\n')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByText('new.csv')).toBeInTheDocument()
    expect(screen.getByText('1 row')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    await waitFor(() => expect(apiState.importCsv).toHaveBeenCalledTimes(1))
    expect(apiState.importCsv.mock.calls[0][1].rows).toEqual([{ firstName: 'Grace', lastName: 'Hopper' }])
  })

  it('refuses a drop of several files, with a message', async () => {
    open()
    const zone = screen.getByRole('group', { name: /Drop a CSV here/ })
    await dropFiles(zone, [
      new File(['a'], 'a.csv', { type: 'text/csv' }),
      new File(['b'], 'b.csv', { type: 'text/csv' }),
    ])
    expect(await screen.findByText('Drop one CSV at a time (got 2).')).toBeInTheDocument()
    expect(screen.queryByText('a.csv')).toBeNull()
  })
})

describe('CsvUploadModal — when rows already exist', () => {
  it('offers the three ways as radio buttons, and Merge asks for its key column', async () => {
    apiState.consumedSummary.mockResolvedValue({ consumed: 0, total: 0 })
    render(<CsvUploadModal open setId="set-1" setName="People" columns={COLUMNS} onClose={() => {}} onUploaded={() => {}} />)
    fireEvent.change(document.querySelector('input[type="file"]') as HTMLInputElement, {
      target: { files: [new File(['firstName,lastName\nAda,Lovelace\n'], 'p.csv', { type: 'text/csv' })] },
    })
    const modes = await screen.findByRole('radiogroup', { name: 'When rows already exist' })
    expect(within(modes).getByRole('radio', { name: /Append/ })).toBeChecked()
    fireEvent.click(within(modes).getByRole('radio', { name: /Merge by key column/ }))
    expect(within(modes).getByRole('radio', { name: /Merge by key column/ })).toBeChecked()
    expect(screen.getByText('Key column')).toBeInTheDocument()
  })
})
