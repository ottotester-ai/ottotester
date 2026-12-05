/**
 * The permissions doc generator. Run by `pnpm --filter
 * @ottotester/permissions test` (Node's own test runner through tsx), which
 * CI's package-test step includes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PERMISSIONS, WORKSPACE_PERMISSIONS } from '../../src/index.js'
import {
  HAND_WRITTEN_START,
  HAND_WRITTEN_END,
  cellFor,
  describeRoles,
  handWrittenPart,
  renderPermissionsDoc,
} from '../generate-docs.js'

const PROSE = `${HAND_WRITTEN_START}\n## Notes\n\nKept  exactly, double space and all.\n${HAND_WRITTEN_END}`
const DOC = `# old generated part\n\n${PROSE}\n`

test('lists every resource of both tiers', () => {
  const out = renderPermissionsDoc(DOC)
  for (const resource of [...Object.keys(PERMISSIONS), ...Object.keys(WORKSPACE_PERMISSIONS)]) {
    assert.ok(out.includes(`| **${resource}** |`), `missing ${resource}`)
  }
  assert.ok(out.includes('| Object \\ Role | Owner | Admin | Billing | Member |'))
  assert.ok(out.includes('| Object \\ Role | Admin | Tester | Reviewer |'))
})

test('keeps the hand-written part exactly as written', () => {
  const out = renderPermissionsDoc(DOC)
  assert.ok(out.includes(PROSE))
  assert.ok(!out.includes('# old generated part'))
})

test('changes nothing when run twice', () => {
  const once = renderPermissionsDoc(DOC)
  assert.equal(renderPermissionsDoc(once), once)
})

test('fails, without a result, when the markers are damaged', () => {
  assert.throws(() => handWrittenPart('# no markers'), /exactly one/)
  assert.throws(() => handWrittenPart(`${PROSE}\n${PROSE}`), /exactly one/)
  assert.throws(() => handWrittenPart(`${HAND_WRITTEN_END}\n${HAND_WRITTEN_START}`), /comes before/)
  assert.throws(() => renderPermissionsDoc('# no markers'), /exactly one/)
})

test('fails when a role has no description', () => {
  assert.throws(() => describeRoles(['owner', 'auditor'], { owner: 'everything.' }), /"auditor" has no description/)
})

test('folds known verbs into letters and names other actions', () => {
  assert.equal(cellFor({ list: ['admin'], grant: ['admin'], update: ['admin'], revoke: ['admin'] }, 'admin'), 'CRUD')
  assert.equal(cellFor({ read: ['admin'], write: ['admin'], reportIntegration: ['admin'] }, 'admin'), 'CRUD (reportIntegration)')
  assert.equal(cellFor({ read: ['admin'] }, 'tester'), '–')
})
