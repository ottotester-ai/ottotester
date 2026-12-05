import { describe, it, expect } from 'vitest'
import {
  serializeTestCase,
  parseTestCase,
  dataLinkFromRow,
  firstFormatPlan,
  testFileFields,
  serializeExportManifest,
  parseExportManifest,
  EXPORT_FORMAT_VERSION,
  TestFileError,
  serializeTestCaseMarkdown,
  testCaseFilename,
  canonicalRelpath,
  type TestCaseDataLink,
  serializeSuites,
  parseSuites,
} from '@server/infrastructure/git/serializers.js'
import { TestCase, type TestCaseRow } from '@server/db/models/TestCase.js'

function tcDefaults(): TestCaseRow {
  return {
    _id: '11111111-2222-3333-4444-555555555555',
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'app-1',
    variantId: 'variant-1',
    name: 'Login happy path',
    description: '',
    workflow: '',
    intent: 'happy-path',
    categories: [],
    priority: 'P1',
    status: 'planned',
    mcpSteps: [],
    snapshots: [],
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
}

/**
 * A test with every field set, built through the real model so it has the
 * shape a stored row has, defaults included. The fields a test's file
 * leaves out are set too, so the read-back shows they stay out.
 */
function everyFieldTest(over: Record<string, unknown> = {}): TestCaseRow {
  return new TestCase({
    _id: '11111111-2222-3333-4444-555555555555',
    workspaceId: 'ws-1',
    planId: 'plan-1',
    applicationId: 'app-1',
    variantId: 'variant-1',
    name: 'Create an order',
    description: 'Creates an order and checks the total.\n  An indented second line.',
    workflow: 'Orders',
    intent: 'edge-case',
    categories: ['crud', 'search'],
    priority: 'P0',
    status: 'scripted',
    suite: 'Orders',
    role: 'admin',
    loginId: 'login-1',
    stateId: 'order:paid',
    rerunPolicy: 'self-skip-if-present',
    type: 'test',
    dependencies: ['dep-1', 'dep-2'],
    deletedPrerequisites: [{ stateId: 'customer:active', name: 'Make a customer' }],
    ownCopies: [{ stateId: 'customer:active', details: [{ stateId: 'customer:active', key: 'customerName', value: 'Ada' }] }],
    mcpSteps: [
      {
        perform: 'Open the order form',
        expect: [{ kind: 'visible', target: 'the order form', value: true }],
        observedLocators: [{ kind: 'role', selector: "getByRole('button', { name: 'New order' })" }],
      },
      {
        perform: 'Type the amount: 3',
        expect: [
          { kind: 'count_equals', target: 'the result rows', value: 3, generationContext: { observedValue: '3', derivedFrom: [{ source: 'input', key: 'amount' }] } },
          { kind: 'number_compare', target: 'the total', measure: 'shown', op: 'greater_than', against: 'AND total' },
          { kind: 'url_param_equals', param: 'query', value: 'desk lamp' },
          { kind: 'url_equals', value: '/orders?query=desk+lamp' },
        ],
      },
    ],
    cleanupSteps: [{ perform: 'Delete the order', expect: [{ kind: 'freeform', text: 'The order is gone' }] }],
    noCleanupReason: 'yes',
    plannedDataFields: [
      { key: 'amount', value: '3', source: 'fill', freshPerRun: true, column: 'Amount',
        classes: [{ key: 'min', label: 'Smallest', value: '1', origin: 'dom-constraint', confidence: 'high' }] },
      { key: 'receipt', source: 'fill', kind: 'file' },
      { key: 'customerId', source: 'fill', from: { stateId: 'customer:active', key: 'customerId' } },
    ],
    candidateTestId: 'cand-1',
    copiedFromTestCaseId: undefined,
    chosenDataSetId: 'set-1',
    sourceLibraryId: 'loginGov',
    sourceLibraryVersion: 4,
    signInHelperFingerprint: 'abc123',
    signInHelperUpgradeAvailable: 5,
    signInSourceUrl: 'https://idp.example.com/authorize',
    signInMatchedVia: 'scan',
    signInMatchConfidence: 'high',
    signInMatchReason: 'host matched',
    signInResolvedAt: new Date('2026-11-20T10:00:00.123Z'),
    signInEntryUrl: 'https://app.example.com/login',
    signInWalk: { loginUrl: 'https://app.example.com/login', reachedUrl: 'https://app.example.com/home', steps: [{ selectors: { username: '#user', password: '#pass' }, submit: '#go' }] },
    signInNavigation: {
      recordingId: 'rec-1', startUrl: 'https://app.example.com/', providerKey: 'loginGov', schemaVersion: 1,
      capturedAt: new Date('2026-11-19T00:00:00.000Z'), landingUrl: 'https://app.example.com/home',
      steps: [{ action: 'click', locator: { type: 'role', role: 'link', name: 'Sign in', exact: true } }],
    },
    file: 'tests/orders/create-an-order.spec.ts',
    seedFile: 'seed: 2026-11-20',
    snapshots: [{ stepIndex: 0, url: 'https://app.example.com/', snapshot: '<html>big</html>' }],
    vector: [0.1, 0.2],
    embeddingModel: 'm',
    embeddingDimensions: 2,
    embeddedAt: new Date(),
    pendingEmbed: false,
    testScriptId: 'script-1',
    writtenAt: new Date(),
    blockedReason: 'r',
    blockedAt: new Date(),
    blockedKind: 'generation',
    generationAttempts: 2,
    lastGenerationAttemptAt: new Date(),
    lastGenerationRunId: 'run-1',
    wasConsumed: true,
    wasConsumedDiagnosis: 'd',
    wasConsumedFlaggedAt: new Date(),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  }).toObject() as unknown as TestCaseRow
}

/** What a test's file leaves out, as the issue lists it: identity and
 * place in the tree, run history, links to things saved on this variant,
 * the workspace, page snapshots, embeddings. `copiedFromTestCaseId` is
 * written as `originId`. Pinned here, so leaving out one more field is a
 * deliberate change to this test. */
const LEFT_OUT = [
  'planId', 'variantId', 'applicationId', 'createdAt', 'updatedAt', '__v', 'workspaceId',
  'testScriptId', 'writtenAt', 'blockedReason', 'blockedAt', 'blockedKind',
  'generationAttempts', 'lastGenerationAttemptAt', 'lastGenerationRunId',
  'wasConsumed', 'wasConsumedDiagnosis', 'wasConsumedFlaggedAt',
  'loginId', 'candidateTestId', 'chosenDataSetId',
  'snapshots', 'vector', 'embeddingModel', 'embeddingDimensions', 'embeddedAt', 'pendingEmbed',
  'copiedFromTestCaseId',
]

function withoutLeftOut(tc: TestCaseRow): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(tc as unknown as Record<string, unknown>) }
  for (const f of LEFT_OUT) delete out[f]
  return out
}

const LINK: TestCaseDataLink = {
  setId: 'set-9',
  fieldMappings: { amount: 'Amount', receipt: 'Receipt file' },
  overrides: { amount: true },
  consumption: 'single-use',
  archived: true,
}

describe('serializeTestCase and parseTestCase', () => {
  it("holds each field the old file left out", () => {
    const out = serializeTestCase(everyFieldTest())
    for (const field of [
      'stateId: order:paid', 'ownCopies:', 'rerunPolicy: self-skip-if-present', 'cleanupSteps:',
      'noCleanupReason: yes', 'plannedDataFields:', 'sourceLibraryId: loginGov', 'sourceLibraryVersion: 4',
      'signInNavigation:', 'signInWalk:', 'observedLocators:', 'generationContext:',
    ]) {
      expect(out).toContain(field)
    }
  })

  it("reads back every field equal to the test's own, except the ones a file leaves out", () => {
    const tc = everyFieldTest()
    const { testCase, dataLink } = parseTestCase(serializeTestCase(tc))
    expect(testCase).toEqual(withoutLeftOut(tc))
    expect(dataLink).toBeNull()
  })

  it('reads back a test with only the fields a new test has', () => {
    const tc = new TestCase({
      _id: 'min-1', workspaceId: 'ws-1', planId: 'p', applicationId: 'a', variantId: 'v', name: 'Smallest test',
    }).toObject() as unknown as TestCaseRow
    expect(parseTestCase(serializeTestCase(tc)).testCase).toEqual(withoutLeftOut(tc))
  })

  it('carries every field of the test model unless it is one a file leaves out', () => {
    const model = [...new Set(Object.keys(TestCase.schema.paths).map((p) => p.split('.')[0]))]
    const unaccounted = model.filter((f) => f !== '_id' && !LEFT_OUT.includes(f) && !testFileFields().includes(f))
    expect(unaccounted).toEqual([])
    for (const f of LEFT_OUT) expect(testFileFields()).not.toContain(f)
  })

  it("names the original test's id for a copy, and reads it back as the copy's source", () => {
    const copy = everyFieldTest({ copiedFromTestCaseId: 'original-1' })
    const out = serializeTestCase(copy)
    expect(out).toContain('originId: original-1')
    expect(parseTestCase(out).testCase.copiedFromTestCaseId).toBe('original-1')
  })

  it('names its own id as the origin for a test that is not a copy', () => {
    const out = serializeTestCase(everyFieldTest())
    expect(out).toContain('originId: 11111111-2222-3333-4444-555555555555')
    expect(parseTestCase(out).testCase).not.toHaveProperty('copiedFromTestCaseId')
  })

  it('holds the whole data link and reads it back', () => {
    const out = serializeTestCase(everyFieldTest(), LINK)
    expect(out).toContain('dataLink:')
    expect(parseTestCase(out).dataLink).toEqual(LINK)
  })

  it('reads back a link to no Set, and a test with no link, the same way', () => {
    const noSet = { ...LINK, setId: null, archived: false, consumption: 'reusable' as const }
    expect(parseTestCase(serializeTestCase(everyFieldTest(), noSet)).dataLink).toEqual(noSet)
    const none = serializeTestCase(everyFieldTest(), null)
    expect(none).not.toContain('dataLink')
    expect(parseTestCase(none).dataLink).toBeNull()
  })

  it('builds the link from a stored row, whose maps come back as maps or plain objects', () => {
    const row = {
      _id: 'b1', workspaceId: 'ws-1', scriptId: 's', testCaseId: 't', setId: 'set-9', wasOrphaned: true,
      fieldMappings: new Map([['receipt', 'Receipt file'], ['amount', 'Amount']]),
      overrides: { amount: true }, consumption: 'single-use', archived: true, pendingDiff: null,
    }
    expect(dataLinkFromRow(row)).toEqual(LINK)
  })

  it('reads text back exactly when it would otherwise read as something else', () => {
    for (const name of ['2026-11-20', '[draft] login', 'yes', 'true', '123', 'a: b', '# hash', '  leading', 'line\n  two']) {
      expect(parseTestCase(serializeTestCase(everyFieldTest({ name }))).testCase.name).toBe(name)
    }
  })

  it('keeps old fields still stored on a row but gone from the model out of the file', () => {
    const tc = { ...everyFieldTest(), steps: ['legacy'], expectedResult: 'legacy' } as unknown as TestCaseRow
    const out = serializeTestCase(tc)
    expect(out).not.toMatch(/^steps:/m)
    expect(out).not.toMatch(/^expectedResult:/m)
  })

  it('reads a file written in the format before every field was carried', () => {
    const old = [
      'id: old-1',
      'name: Login happy path',
      'type: test',
      'intent: happy-path',
      'priority: P1',
      'status: planned',
      'categories:',
      '  - crud',
      'description: |-',
      '  line one',
      '  line two',
      'mcpSteps:',
      '  - perform: Open page',
      '    expect:',
      '      - kind: visible',
      '        target: the heading',
      '        value: true',
      'file: tests/login.spec.ts',
      '',
    ].join('\n')
    const { testCase, dataLink, formatVersion } = parseTestCase(old)
    expect(formatVersion).toBe(0)
    expect(testCase).toEqual({
      _id: 'old-1', name: 'Login happy path', type: 'test', intent: 'happy-path', priority: 'P1', status: 'planned',
      categories: ['crud'], description: 'line one\nline two',
      mcpSteps: [{ perform: 'Open page', expect: [{ kind: 'visible', target: 'the heading', value: true }] }],
      file: 'tests/login.spec.ts',
    })
    expect(dataLink).toBeNull()
  })

  it('names the format that wrote it', () => {
    const out = serializeTestCase(everyFieldTest())
    expect(out.startsWith(`formatVersion: ${EXPORT_FORMAT_VERSION}\n`)).toBe(true)
    const parsed = parseTestCase(out)
    expect(parsed.formatVersion).toBe(EXPORT_FORMAT_VERSION)
    expect(parsed.testCase).not.toHaveProperty('formatVersion')
  })

  it('reduces a test to what the first format held, the same from either format', () => {
    // The test the old-format file above describes, as a stored row.
    const tc = new TestCase({
      _id: 'old-1', workspaceId: 'ws-1', planId: 'p', applicationId: 'a', variantId: 'v',
      name: 'Login happy path', categories: ['crud'], description: 'line one\nline two',
      mcpSteps: [{ perform: 'Open page', expect: [{ kind: 'visible', target: 'the heading', value: true }],
        observedLocators: [{ kind: 'role', selector: 'x' }] }],
      cleanupSteps: [{ perform: 'Undo', expect: [] }],
      file: 'tests/login.spec.ts',
    }).toObject() as unknown as TestCaseRow
    const old = [
      'id: old-1', 'name: Login happy path', 'type: test', 'intent: happy-path', 'priority: P1', 'status: planned',
      'categories:', '  - crud', 'description: |-', '  line one', '  line two',
      'mcpSteps:', '  - perform: Open page', '    expect:', '      - kind: visible', '        target: the heading', '        value: true',
      'file: tests/login.spec.ts', '',
    ].join('\n')
    const fromNew = firstFormatPlan(parseTestCase(serializeTestCase(tc)).testCase)
    expect(fromNew).toEqual(firstFormatPlan(parseTestCase(old).testCase))
    expect(fromNew).not.toHaveProperty('cleanupSteps')
  })

  it("leaves out a planned value that exactly equals one of the test's secrets", () => {
    const tc = everyFieldTest({
      plannedDataFields: [
        { key: 'password', value: 'hunter2-secret', source: 'fill' },
        { key: 'note', value: 'my hunter2-secret note', source: 'fill' },
        { key: 'amount', value: '3', source: 'fill' },
      ],
    })
    const out = serializeTestCase(tc, null, new Set(['hunter2-secret']))
    expect(out).not.toMatch(/value: hunter2-secret$/m)
    expect(parseTestCase(out).testCase.plannedDataFields).toEqual([
      { key: 'password', source: 'fill' },
      { key: 'note', value: 'my hunter2-secret note', source: 'fill' },
      { key: 'amount', value: '3', source: 'fill' },
    ])
  })

  it('keeps a planned value when the test has no secrets', () => {
    const tc = everyFieldTest({ plannedDataFields: [{ key: 'password', value: 'hunter2-secret', source: 'fill' }] })
    expect(parseTestCase(serializeTestCase(tc)).testCase.plannedDataFields).toEqual([
      { key: 'password', value: 'hunter2-secret', source: 'fill' },
    ])
  })

  it('keeps a field this version does not know', () => {
    expect(parseTestCase('id: x\nname: n\nfromALaterVersion: 7\n').testCase.fromALaterVersion).toBe(7)
  })

  it('refuses a file that is not YAML, holds no fields, or has no id or name', () => {
    expect(() => parseTestCase('name: [unclosed')).toThrow(TestFileError)
    expect(() => parseTestCase('- a\n- b\n')).toThrow('it holds no fields')
    expect(() => parseTestCase('name: n\n')).toThrow('This test file has no id.')
    expect(() => parseTestCase('id: x\n')).toThrow('Test file x has no name.')
  })

  it('produces the same file for the same test', () => {
    expect(serializeTestCase(everyFieldTest(), LINK)).toBe(serializeTestCase(everyFieldTest(), LINK))
  })
})

describe('export.json', () => {
  it('reads back what was written, stamped with the format version', () => {
    const m = {
      application: { id: 'a', name: 'Shop' }, variant: { id: 'v', name: 'Staging' },
      exportedAt: '2026-11-20T12:00:00.000Z', ottotesterVersion: 'v1.2.3', secretsIncluded: true,
    }
    expect(parseExportManifest(serializeExportManifest(m))).toEqual({ formatVersion: EXPORT_FORMAT_VERSION, ...m })
  })

  it('reads an export.json written before it said whether secrets are in it', () => {
    const old = { formatVersion: 1, application: { id: 'a', name: 'Shop' }, exportedAt: '2026-11-20T12:00:00.000Z', ottotesterVersion: 'v1' }
    expect(parseExportManifest(JSON.stringify(old)).secretsIncluded).toBeUndefined()
  })

  it('refuses a file that is not one', () => {
    expect(() => parseExportManifest('nope')).toThrow('export.json is not readable.')
    expect(() => parseExportManifest('{"formatVersion":1}')).toThrow('export.json is missing what the export holds.')
  })
})

describe('suites.yaml', () => {
  const workflow = {
    name: 'Checkout', description: 'Buy one thing', isWorkflow: true, onMemberFailure: 'skip-rest' as const, ciProtected: true,
    testCaseIds: ['tc-2', 'tc-1'], workflowMetadata: { 'tc-2': { stepLabel: 'Sign in' }, 'tc-1': { stepLabel: 'Pay' } },
  }

  it('reads back each suite as written: its name, settings, and members in order', () => {
    const plain = { name: 'Smoke', testCaseIds: ['tc-3'], workflowMetadata: {} }
    expect(parseSuites(serializeSuites([workflow, plain]))).toEqual([workflow, plain])
  })

  it('leaves out a field it does not know, and a setting with a value it does not know', () => {
    const newer = [
      'formatVersion: 9',
      'suites:',
      '  - name: Smoke',
      '    testCaseIds: [tc-3]',
      '    onMemberFailure: retry-twice',
      '    colour: blue',
    ].join('\n')
    expect(parseSuites(newer)).toEqual([{ name: 'Smoke', testCaseIds: ['tc-3'], workflowMetadata: {} }])
  })

  it('refuses a file that is not one', () => {
    expect(() => parseSuites('suites: [')).toThrow('suites.yaml is not readable')
    expect(() => parseSuites('formatVersion: 1')).toThrow('suites.yaml has no suites.')
    expect(() => parseSuites(['suites:', '  - name: Smoke'].join('\n'))).toThrow('suites.yaml has a suite with no name or members.')
  })
})

describe('testCaseFilename (legacy basename form)', () => {
  it('uses the slugified name when no `file` is set', () => {
    expect(testCaseFilename({ _id: 'whatever', name: 'My Test' })).toBe('my-test.yaml')
  })

  it('falls back to short id for empty names', () => {
    expect(testCaseFilename({ _id: 'abcdefgh-1234', name: '' })).toBe('abcdefgh.yaml')
  })
})

// `serializeTestScript` and `testScriptFilename` moved to
// `domain/testScripts/canonicalSerializer.ts`; their tests live
// at `domain/testScripts/__tests__/canonicalSerializer.test.ts`.

describe('canonicalRelpath', () => {
  it('honors `TestCase.file`\'s directory structure when present and safe', () => {
    expect(canonicalRelpath(
      { _id: 'x', name: 'transfer', file: 'tests/account-management/transfer.spec.ts' },
      'spec',
    )).toBe('account-management/transfer.spec.ts')
    expect(canonicalRelpath(
      { _id: 'x', name: 'transfer', file: 'tests/account-management/transfer.spec.ts' },
      'yaml',
    )).toBe('account-management/transfer.yaml')
  })

  it('preserves _fixtures/ subdirectory for fixture TestCases', () => {
    // Same shape as a regular test — _fixtures/ is just another category.
    expect(canonicalRelpath(
      { _id: 'x', name: 'login', file: 'tests/_fixtures/login-as-user.spec.ts' },
      'spec',
    )).toBe('_fixtures/login-as-user.spec.ts')
  })

  it('handles `tc.file` already missing the `tests/` prefix', () => {
    expect(canonicalRelpath(
      { _id: 'x', name: 'A', file: 'search/find-by-name.spec.ts' },
      'spec',
    )).toBe('search/find-by-name.spec.ts')
  })

  it('falls back to slug-from-name when `file` is missing', () => {
    expect(canonicalRelpath({ _id: 'abcdefgh', name: 'My Test', file: undefined }, 'spec')).toBe('my-test.spec.ts')
    expect(canonicalRelpath({ _id: 'abcdefgh', name: 'My Test', file: undefined }, 'yaml')).toBe('my-test.yaml')
  })

  it('falls back to short _id when name slug would be empty', () => {
    expect(canonicalRelpath({ _id: 'abcdefgh-1234', name: '', file: undefined }, 'yaml')).toBe('abcdefgh.yaml')
    expect(canonicalRelpath({ _id: 'abcdefgh-1234', name: 'unnamed', file: undefined }, 'yaml')).toBe('abcdefgh.yaml')
  })

  it('rejects an absolute `file` and falls back to safe path', () => {
    // Defense identical to the materializeFixtureSpecs path-traversal
    // guard. Absolute paths cannot escape `_cases/`.
    const result = canonicalRelpath(
      { _id: 'x', name: 'evil', file: '/etc/passwd.spec.ts' },
      'spec',
    )
    expect(result).toBe('evil.spec.ts')
  })

  it('rejects `..` traversal in `file` and falls back to safe path', () => {
    const result = canonicalRelpath(
      { _id: 'x', name: 'evil', file: 'tests/_cases/../../escape.spec.ts' },
      'spec',
    )
    expect(result).toBe('evil.spec.ts')
  })

  it('rejects Windows drive-letter paths and falls back to safe path', () => {
    const result = canonicalRelpath(
      { _id: 'x', name: 'evil', file: 'C:\\evil\\login.spec.ts' },
      'spec',
    )
    expect(result).toBe('evil.spec.ts')
  })

  it('normalizes Windows-style backslashes to POSIX separators', () => {
    // On POSIX hosts, an unnormalized `\` would be a literal filename
    // character — `account-management\transfer.spec.ts` would create
    // ONE file with backslashes in the name, not nested directories.
    const result = canonicalRelpath(
      { _id: 'x', name: 'transfer', file: 'tests\\account-management\\transfer.spec.ts' },
      'spec',
    )
    expect(result).toBe('account-management/transfer.spec.ts')
  })

  it('handles mixed forward/back slashes by normalizing all to POSIX', () => {
    const result = canonicalRelpath(
      { _id: 'x', name: 'transfer', file: 'tests\\account-management/transfer.spec.ts' },
      'spec',
    )
    expect(result).toBe('account-management/transfer.spec.ts')
  })

  it('extension swap is anchored to the END of the path', () => {
    // A pathological `tc.file` with `.spec.ts` mid-string — the swap
    // should only fire on the actual trailing extension. Pre-fix the
    // regex was correctly anchored with `$`, but the explicit
    // `endsWith` form forecloses ambiguity.
    expect(canonicalRelpath(
      { _id: 'x', name: 'evil', file: 'tests/foo.spec.ts.bak' },
      'spec',
    )).toBe('foo.spec.ts.bak.spec.ts') // unchanged path + new ext appended
  })

  it('correctly swaps .spec.ts → .yaml for the sidecar', () => {
    expect(canonicalRelpath(
      { _id: 'x', name: 'transfer', file: 'tests/account-management/transfer.spec.ts' },
      'yaml',
    )).toBe('account-management/transfer.yaml')
  })

  it('correctly swaps .yaml → .spec.ts when tc.file ends in .yaml', () => {
    expect(canonicalRelpath(
      { _id: 'x', name: 'transfer', file: 'tests/account-management/transfer.yaml' },
      'spec',
    )).toBe('account-management/transfer.spec.ts')
  })
})

describe('serializeTestCaseMarkdown', () => {
  it('renders name, description, metadata, and steps with typed assertions like the UI', () => {
    const out = serializeTestCaseMarkdown({
      ...tcDefaults(),
      name: 'Search Stopword in Metadata Fields Only',
      description: 'Catches a regression where field scoping is dropped.',
      workflow: 'Basic Search',
      intent: 'edge-case',
      priority: 'P2',
      categories: ['search', 'ui'],
      mcpSteps: [
        {
          perform: 'Navigate to /basic',
          expect: [
            { kind: 'visible', target: 'the Basic search heading', value: true },
            { kind: 'visible', target: 'the loading spinner', value: false },
          ],
        },
        {
          perform: 'Type the stopword and search',
          expect: [
            { kind: 'value_equals', target: 'the keyword box', value: 'the' },
            { kind: 'value_equals', target: 'the cleared box', value: '' },
            { kind: 'text_contains', target: 'the results header', value: '(the).as.' },
            { kind: 'count_equals', target: 'the result rows', value: 50 },
            { kind: 'url_matches', pattern: '/search?q=' },
            { kind: 'freeform', text: 'The result set is strictly smaller than the unscoped search' },
          ],
        },
        { perform: 'A step with no assertions', expect: [] },
      ],
    })

    expect(out).toContain('# Search Stopword in Metadata Fields Only')
    expect(out).toContain('Catches a regression where field scoping is dropped.')
    expect(out).toContain('- **Workflow:** Basic Search')
    expect(out).toContain('**Intent:** edge-case · **Priority:** P2 · **Categories:** search, ui')
    expect(out).toContain('## Steps')
    expect(out).toContain('### Step 1 — Navigate to /basic')
    expect(out).toContain('**Expected:**')
    // Assertions render with the canonical `renderAssertion` wording — the
    // same one the read-only UI mirrors (plain, not the edit-mode labels).
    expect(out).toContain('- the Basic search heading is visible')
    expect(out).toContain('- the loading spinner is not visible')
    expect(out).toContain('- the keyword box has value "the"')
    expect(out).toContain('- the cleared box has value ""')
    expect(out).toContain('- the results header contains text "(the).as."')
    expect(out).toContain('- the result rows count is 50')
    expect(out).toContain('- URL matches "/search?q="')
    expect(out).toContain('- The result set is strictly smaller than the unscoped search')
    // empty-expect step gets the UI's empty-state copy
    expect(out).toContain('### Step 3 — A step with no assertions')
    expect(out).toContain('_No assertions for this step._')
  })

  it('omits absent metadata and handles a description-less test', () => {
    const out = serializeTestCaseMarkdown({
      ...tcDefaults(),
      name: 'Bare test',
      description: '',
      workflow: '',
      categories: [],
      mcpSteps: [{ perform: 'Do a thing', expect: [] }],
    })
    expect(out).toContain('# Bare test')
    expect(out).not.toContain('**Workflow:**')
    expect(out).not.toContain('**Categories:**')
    expect(out).toContain('**Intent:** happy-path') // still present from defaults
  })
})

