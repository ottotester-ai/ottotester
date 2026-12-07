/**
 * Drop files on an element in a test, the way a browser does: drag in,
 * drag over, drop. React Aria's `DropZone` reads the drop's `items`, not
 * only its `files`, so both are filled.
 */
import { act, fireEvent } from '@testing-library/react'

function transfer(files: File[]) {
  const items = files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file }))
  return {
    files,
    items: Object.assign(items, { add: () => undefined }),
    types: ['Files'],
    dropEffect: 'none',
    effectAllowed: 'all',
    getData: () => '',
    setData: () => undefined,
  }
}

export async function dropFiles(target: Element, files: File[]) {
  const dataTransfer = transfer(files)
  await act(async () => {
    fireEvent.dragEnter(target, { dataTransfer, clientX: 5, clientY: 5 })
    fireEvent.dragOver(target, { dataTransfer, clientX: 5, clientY: 5 })
    fireEvent.drop(target, { dataTransfer, clientX: 5, clientY: 5 })
  })
}

/** Drag files over an element without dropping them. */
export async function dragFilesOver(target: Element, files: File[]) {
  const dataTransfer = transfer(files)
  await act(async () => {
    fireEvent.dragEnter(target, { dataTransfer, clientX: 5, clientY: 5 })
    fireEvent.dragOver(target, { dataTransfer, clientX: 5, clientY: 5 })
  })
}

/** Drag back out of an element. */
export async function dragOut(target: Element) {
  await act(async () => {
    fireEvent.dragLeave(target, { dataTransfer: transfer([]), clientX: 5, clientY: 5 })
  })
}
