/**
 * Unit tests for the issueTracking application service.
 *
 * Mocks the domain repo + the provider adapter registry and exercises the
 * service's real logic — the parts the route test can't see because it
 * mocks the service away:
 *   - the descriptor-driven credential **split** (secret vs providerConfig)
 *     and its inverse **assemble**, so a connection persists a complete,
 *     correct shape (the canonical-builder discipline);
 *   - validate-before-persist on connect (no write on a bad credential);
 *   - merge-then-revalidate on update;
 *   - stamp-on-success for revalidate.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const repo = vi.hoisted(() => ({
  findOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  findOneByWorkspaceAndProvider: vi.fn<(...a: unknown[]) => unknown>(),
  create: vi.fn<(...a: unknown[]) => unknown>(),
  updateOneByIdInWorkspace: vi.fn<(...a: unknown[]) => unknown>(),
  stampValidated: vi.fn<(...a: unknown[]) => unknown>(),
  decryptIssueTrackerConnectionSecret: vi.fn<(...a: unknown[]) => string>(),
}))

const adapter = vi.hoisted(() => ({ validateConnection: vi.fn<(...a: unknown[]) => unknown>() }))

// A Jira-shaped descriptor: token is the secret field, baseUrl/email are not.
const DESCRIPTOR = {
  provider: 'jira',
  capabilities: { inboundIssues: true },
  classificationScheme: 'issueType',
  credentialSchema: [
    { key: 'baseUrl', label: 'Base URL' },
    { key: 'email', label: 'Email' },
    { key: 'token', label: 'API token', secret: true },
  ],
  pagination: 'cursor',
}

// A tracker that signs in through an app install: no secret field at all.
const NO_SECRET = {
  provider: 'nosecret',
  capabilities: { inboundIssues: true },
  classificationScheme: 'label',
  credentialSchema: [{ key: 'account', label: 'Account' }],
  pagination: 'cursor',
}
// A tracker that signs in through an app install: no fields at all.
const APP_INSTALL = {
  provider: 'appinstall',
  capabilities: { inboundIssues: true },
  classificationScheme: 'label',
  credentialSchema: [],
  credentialSource: 'workspace-app',
  pagination: 'cursor',
}
// A tracker that offers both: the app install by default, or a typed token.
const BOTH = {
  provider: 'both',
  displayName: 'Both',
  capabilities: { inboundIssues: true },
  classificationScheme: 'label',
  credentialSchema: [{ key: 'token', label: 'Personal token', secret: true }],
  credentialSource: 'workspace-app',
  pagination: 'cursor',
}
const DESCRIPTORS: Record<string, unknown> = { jira: DESCRIPTOR, nosecret: NO_SECRET, appinstall: APP_INSTALL, both: BOTH }
const source = vi.hoisted(() => ({ credentialsFromSource: vi.fn<(...a: unknown[]) => unknown>() }))

const SignInChangedError = vi.hoisted(() => class SignInChangedError extends Error {})

vi.mock('@server/domain/issueTrackers/index.js', () => ({
  SignInChangedError,
  findOneByIdInWorkspace: (...a: unknown[]) => repo.findOneByIdInWorkspace(...a),
  findOneByWorkspaceAndProvider: (...a: unknown[]) => repo.findOneByWorkspaceAndProvider(...a),
  create: (...a: unknown[]) => repo.create(...a),
  updateOneByIdInWorkspace: (...a: unknown[]) => repo.updateOneByIdInWorkspace(...a),
  stampValidated: (...a: unknown[]) => repo.stampValidated(...a),
  decryptIssueTrackerConnectionSecret: (...a: unknown[]) => repo.decryptIssueTrackerConnectionSecret(...a),
  toRedactedView: (d: { _id: string; provider: string }) => ({ id: d._id, provider: d.provider, hasSecret: true }),
}))

// The disconnect check reads which apps use a connection, through the
// applications repository and its models. No test here disconnects.
vi.mock('@server/domain/applications/applicationRepository.js', () => ({
  listAppsUsingIssueConnections: async () => [],
}))

// The sign-in sources reach the CI integration model; none of these trackers
// uses one.
vi.mock('@server/application/issueTracking/credentialSources.js', () => ({
  credentialsFromSource: (...a: unknown[]) => source.credentialsFromSource(...a),
}))

vi.mock('@server/infrastructure/issueTracking/index.js', () => ({
  getProviderDescriptor: (name: string) => DESCRIPTORS[name],
  getInboundProvider: (name: string) => (DESCRIPTORS[name] ? adapter : undefined),
  listInboundProviders: () => Object.values(DESCRIPTORS),
}))

let svc: typeof import('@server/application/issueTracking/index.js')

beforeEach(async () => {
  for (const k of Object.keys(repo) as Array<keyof typeof repo>) repo[k].mockReset()
  adapter.validateConnection.mockReset()
  source.credentialsFromSource.mockReset()
  vi.resetModules()
  svc = await import('@server/application/issueTracking/index.js')
})
afterEach(() => vi.restoreAllMocks())

const CREDS = { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', token: 'secret-token' }

describe('connect', () => {
  it('validates then persists a COMPLETE split shape (secret vs providerConfig)', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.create.mockResolvedValueOnce({ _id: 'c-1', provider: 'jira' })

    const out = await svc.connect('ws-1', 'jira', CREDS)

    expect(out).toMatchObject({ status: 'created', connection: { id: 'c-1', hasSecret: true } })
    // validate ran before create, with the raw submitted credentials
    expect(adapter.validateConnection).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'jira', credentials: CREDS }),
    )
    // create got the token in `secret` and the NON-secret fields in providerConfig
    const arg = repo.create.mock.calls[0][0] as Record<string, unknown>
    expect(arg.secret).toBe('secret-token')
    expect(arg.providerConfig).toEqual({ baseUrl: 'https://x.atlassian.net', email: 'a@b.c' })
    expect(arg.lastValidatedAt).toBeInstanceOf(Date)
    expect(arg.provider).toBe('jira')
  })

  it('does NOT persist when validation fails', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    adapter.validateConnection.mockResolvedValueOnce({ ok: false, reason: 'invalid_credentials', message: 'nope' })

    const out = await svc.connect('ws-1', 'jira', CREDS)

    expect(out).toMatchObject({ status: 'invalid', validation: { reason: 'invalid_credentials' } })
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('returns exists (and does not validate) when one is already connected', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce({ _id: 'c-existing' })
    const out = await svc.connect('ws-1', 'jira', CREDS)
    expect(out).toEqual({ status: 'exists' })
    expect(adapter.validateConnection).not.toHaveBeenCalled()
  })

  it('rejects an unsupported provider', async () => {
    const out = await svc.connect('ws-1', 'bogus', CREDS)
    expect(out).toMatchObject({ status: 'unsupported' })
    expect(repo.findOneByWorkspaceAndProvider).not.toHaveBeenCalled()
  })
})

describe('resolveConnection', () => {
  it('assembles credentials from providerConfig + decrypted secret', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'c-1',
      provider: 'jira',
      providerConfig: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c' },
      secret: 'enc:v1:blob',
    })
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('plain-token')

    const conn = await svc.resolveConnection('c-1', 'ws-1')

    expect(conn).toEqual({
      connectionId: 'c-1',
      provider: 'jira',
      credentials: { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', token: 'plain-token' },
    })
  })

  it('returns null when the connection is missing', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(null)
    expect(await svc.resolveConnection('c-x', 'ws-1')).toBeNull()
  })
})

describe('updateCredentials', () => {
  it('merges the partial over current, revalidates, and persists the merged split', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'c-1',
      provider: 'jira',
      providerConfig: { baseUrl: 'https://old.atlassian.net', email: 'a@b.c' },
      secret: 'enc:v1:blob',
    })
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('old-token')
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.updateOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-1', provider: 'jira' })

    const out = await svc.updateCredentials('c-1', 'ws-1', { token: 'new-token' })

    expect(out).toMatchObject({ status: 'updated', connection: { id: 'c-1' } })
    const patch = repo.updateOneByIdInWorkspace.mock.calls[0][2] as Record<string, unknown>
    expect(patch.secret).toBe('new-token') // rotated
    expect(patch.providerConfig).toEqual({ baseUrl: 'https://old.atlassian.net', email: 'a@b.c' }) // preserved
    expect(patch.lastValidatedAt).toBeInstanceOf(Date)
  })

  it('does not persist when the merged credentials fail validation', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue({
      _id: 'c-1', provider: 'jira', providerConfig: { baseUrl: 'https://x', email: 'a@b.c' }, secret: 'enc',
    })
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('old-token')
    adapter.validateConnection.mockResolvedValueOnce({ ok: false, reason: 'unreachable', message: 'no' })

    const out = await svc.updateCredentials('c-1', 'ws-1', { baseUrl: 'https://bad' })
    expect(out).toMatchObject({ status: 'invalid' })
    expect(repo.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('returns null when the connection is missing', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(null)
    expect(await svc.updateCredentials('c-x', 'ws-1', { token: 't' })).toBeNull()
  })
})

describe('revalidate', () => {
  it('stamps lastValidatedAt on success', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'c-1', provider: 'jira', providerConfig: { baseUrl: 'https://x', email: 'a@b.c' }, secret: 'enc',
    })
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('tok')
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })

    const out = await svc.revalidate('c-1', 'ws-1')
    expect(out).toEqual({ ok: true })
    expect(repo.stampValidated).toHaveBeenCalledWith('c-1', 'ws-1', expect.any(Date))
  })

  it('does not stamp on failure', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({
      _id: 'c-1', provider: 'jira', providerConfig: { baseUrl: 'https://x', email: 'a@b.c' }, secret: 'enc',
    })
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('tok')
    adapter.validateConnection.mockResolvedValueOnce({ ok: false, reason: 'network', message: 'x' })

    const out = await svc.revalidate('c-1', 'ws-1')
    expect(out).toMatchObject({ ok: false, reason: 'network' })
    expect(repo.stampValidated).not.toHaveBeenCalled()
  })

  it('returns null when the connection is missing', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(null)
    expect(await svc.revalidate('c-x', 'ws-1')).toBeNull()
  })
})

describe('a secret only when the tracker lists one', () => {
  it('refuses a Jira connect with no API token, without asking Jira', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    const out = await svc.connect('ws-1', 'jira', { baseUrl: 'https://x.atlassian.net', email: 'a@b.c', token: '  ' })
    expect(out).toMatchObject({ status: 'invalid', validation: { ok: false, reason: 'invalid_credentials', message: 'API token is required.' } })
    expect(adapter.validateConnection).not.toHaveBeenCalled()
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('refuses a Jira update that would leave no API token', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue({ _id: 'c-1', provider: 'jira', secret: 'enc', providerConfig: {} })
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('old-token')
    const out = await svc.updateCredentials('c-1', 'ws-1', { token: '' })
    expect(out).toMatchObject({ status: 'invalid' })
    expect(repo.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('a stored Jira secret that decrypts to nothing still fails loudly', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-1', provider: 'jira', secret: 'enc', providerConfig: {} })
    repo.decryptIssueTrackerConnectionSecret.mockImplementationOnce(() => { throw new Error('empty plaintext') })
    await expect(svc.resolveConnection('c-1', 'ws-1')).rejects.toThrow('empty plaintext')
  })

  it('connects a tracker with no secret field and stores no secret', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.create.mockResolvedValueOnce({ _id: 'c-2', provider: 'nosecret' })
    const out = await svc.connect('ws-1', 'nosecret', { account: 'acme' })
    expect(out).toMatchObject({ status: 'created' })
    const input = repo.create.mock.calls[0][0] as Record<string, unknown>
    expect(input).not.toHaveProperty('secret')
    expect(input.providerConfig).toEqual({ account: 'acme' })
  })

  it('resolves a tracker with no secret field without decrypting anything', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-2', provider: 'nosecret', providerConfig: { account: 'acme' } })
    const conn = await svc.resolveConnection('c-2', 'ws-1')
    expect(conn).toEqual({ connectionId: 'c-2', provider: 'nosecret', credentials: { account: 'acme' } })
    expect(repo.decryptIssueTrackerConnectionSecret).not.toHaveBeenCalled()
  })

  it('updates a tracker with no secret field and writes no secret', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue({ _id: 'c-2', provider: 'nosecret', providerConfig: { account: 'acme' } })
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.updateOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-2', provider: 'nosecret' })
    await svc.updateCredentials('c-2', 'ws-1', { account: 'other' })
    const patch = repo.updateOneByIdInWorkspace.mock.calls[0][2] as Record<string, unknown>
    expect(patch).not.toHaveProperty('secret')
    expect(patch.providerConfig).toEqual({ account: 'other' })
  })
})

describe('a tracker that signs in through its app install', () => {

  it('connects with what the install gives now, and stores only the account name', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    source.credentialsFromSource.mockResolvedValueOnce({ token: 'ghs_x', account: 'acme', issuesPermission: 'read' })
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.create.mockResolvedValueOnce({ _id: 'c-3', provider: 'appinstall' })
    expect(await svc.connect('ws-1', 'appinstall', {})).toMatchObject({ status: 'created' })
    expect(source.credentialsFromSource).toHaveBeenCalledWith('workspace-app', 'ws-1')
    const input = repo.create.mock.calls[0][0] as Record<string, unknown>
    expect(input).not.toHaveProperty('secret')
    expect(input.providerConfig).toEqual({ account: 'acme' })
    expect(JSON.stringify(input)).not.toContain('ghs_x')
  })

  it("refuses to connect with no install, saying what to do", async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    const { SignInUnavailableError } = await import('@server/infrastructure/issueTracking/inbound.js')
    source.credentialsFromSource.mockRejectedValueOnce(new SignInUnavailableError('not_installed'))
    const out = await svc.connect('ws-1', 'appinstall', {})
    expect(out).toMatchObject({ status: 'invalid', validation: { reason: 'not_installed', message: expect.stringMatching(/isn.t installed/) } })
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('asks the install on every use, adding its token to what is stored', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-3', provider: 'appinstall', providerConfig: { account: 'acme' } })
    source.credentialsFromSource.mockResolvedValueOnce({ token: 'ghs_y', issuesPermission: 'read' })
    expect(await svc.resolveConnection('c-3', 'ws-1')).toEqual({
      connectionId: 'c-3', provider: 'appinstall', credentials: { account: 'acme', token: 'ghs_y', issuesPermission: 'read' }, signIn: 'app',
    })
    expect(repo.decryptIssueTrackerConnectionSecret).not.toHaveBeenCalled()
  })

  it('has nothing to update', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue({ _id: 'c-3', provider: 'appinstall', providerConfig: {} })
    expect(await svc.updateCredentials('c-3', 'ws-1', { token: 'x' })).toMatchObject({ status: 'unsupported' })
    expect(source.credentialsFromSource).not.toHaveBeenCalled()
  })

  it('a re-check after the install was removed says so, instead of failing', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-3', provider: 'appinstall', providerConfig: {} })
    const { SignInUnavailableError } = await import('@server/infrastructure/issueTracking/inbound.js')
    source.credentialsFromSource.mockRejectedValueOnce(new SignInUnavailableError('not_installed'))
    expect(await svc.revalidate('c-3', 'ws-1')).toMatchObject({ ok: false, reason: 'not_installed' })
  })
})

describe('a tracker that offers the app install or a typed-in token', () => {
  const TOKEN_ROW = { _id: 'c-4', provider: 'both', signIn: 'token', secret: 'enc', providerConfig: { account: 'mlee' } }

  it('connects with a token: checks it as a token, saves the choice, and keeps the account the tracker named', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    adapter.validateConnection.mockResolvedValueOnce({ ok: true, account: 'mlee' })
    repo.create.mockResolvedValueOnce({ _id: 'c-4', provider: 'both' })
    expect(await svc.connect('ws-1', 'both', { token: 'ghp_x' }, 'token')).toMatchObject({ status: 'created' })
    expect(adapter.validateConnection.mock.calls[0]![0]).toMatchObject({ credentials: { token: 'ghp_x' }, signIn: 'token' })
    expect(repo.create.mock.calls[0]![0]).toEqual({
      workspaceId: 'ws-1', provider: 'both', secret: 'ghp_x', providerConfig: { account: 'mlee' }, signIn: 'token', lastValidatedAt: expect.any(Date),
    })
    expect(source.credentialsFromSource).not.toHaveBeenCalled()
  })

  it('refuses any field the token sign-in does not take, before calling the tracker', async () => {
    const extras: Array<Record<string, string>> = [{ installationId: '9' }, { account: 'someone-else' }, { issuesPermission: 'write' }]
    for (const extra of extras) {
      const out = await svc.connect('ws-1', 'both', { token: 'ghp_x', ...extra }, 'token')
      expect(out).toMatchObject({ status: 'unsupported', message: expect.stringContaining(Object.keys(extra)[0]!) })
    }
    expect(adapter.validateConnection).not.toHaveBeenCalled()
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('refuses typed-in fields on the app-install sign-in', async () => {
    expect(await svc.connect('ws-1', 'both', { token: 'ghp_x' }, 'app')).toMatchObject({ status: 'unsupported' })
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('refuses a way in the tracker does not offer', async () => {
    expect(await svc.connect('ws-1', 'appinstall', { token: 'x' }, 'token')).toMatchObject({ status: 'unsupported' })
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('uses the app install when no sign-in is named, and saves that choice', async () => {
    repo.findOneByWorkspaceAndProvider.mockResolvedValueOnce(null)
    source.credentialsFromSource.mockResolvedValueOnce({ token: 'ghs_x', account: 'acme', issuesPermission: 'read' })
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.create.mockResolvedValueOnce({ _id: 'c-5', provider: 'both' })
    await svc.connect('ws-1', 'both', {})
    expect(repo.create.mock.calls[0]![0]).toMatchObject({ signIn: 'app', providerConfig: { account: 'acme' } })
    expect(repo.create.mock.calls[0]![0]).not.toHaveProperty('secret')
  })

  it('a token connection decrypts its own token and never asks the install', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(TOKEN_ROW)
    repo.decryptIssueTrackerConnectionSecret.mockReturnValueOnce('ghp_x')
    expect(await svc.resolveConnection('c-4', 'ws-1')).toEqual({
      connectionId: 'c-4', provider: 'both', credentials: { account: 'mlee', token: 'ghp_x' }, signIn: 'token',
    })
    expect(source.credentialsFromSource).not.toHaveBeenCalled()
  })

  it('a connection saved before the choice existed signs in through the install', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-6', provider: 'both', providerConfig: { account: 'acme' } })
    source.credentialsFromSource.mockResolvedValueOnce({ token: 'ghs_y', issuesPermission: 'read' })
    expect(await svc.resolveConnection('c-6', 'ws-1')).toMatchObject({ signIn: 'app', credentials: { token: 'ghs_y' } })
    expect(repo.decryptIssueTrackerConnectionSecret).not.toHaveBeenCalled()
  })

  it('a new token replaces the old one; the saved account is not sent back as if typed in', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue(TOKEN_ROW)
    repo.decryptIssueTrackerConnectionSecret.mockReturnValue('ghp_old')
    adapter.validateConnection.mockResolvedValueOnce({ ok: true, account: 'mlee2' })
    repo.updateOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-4', provider: 'both' })
    expect(await svc.updateCredentials('c-4', 'ws-1', { token: 'ghp_new' })).toMatchObject({ status: 'updated' })
    expect(adapter.validateConnection.mock.calls[0]![0]).toMatchObject({ credentials: { token: 'ghp_new' }, signIn: 'token' })
    expect((adapter.validateConnection.mock.calls[0]![0] as { credentials: object }).credentials).not.toHaveProperty('account')
    expect(repo.updateOneByIdInWorkspace.mock.calls[0]![2]).toMatchObject({ secret: 'ghp_new', providerConfig: { account: 'mlee2' } })
  })

  it('a replacement whose sign-in changed while GitHub checked it saves nothing and says so', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValue(TOKEN_ROW)
    repo.decryptIssueTrackerConnectionSecret.mockReturnValue('ghp_old')
    adapter.validateConnection.mockResolvedValueOnce({ ok: true, account: 'mlee' })
    repo.updateOneByIdInWorkspace.mockRejectedValueOnce(new SignInChangedError())
    expect(await svc.updateCredentials('c-4', 'ws-1', { token: 'ghp_new' })).toMatchObject({ status: 'conflict' })
    // The write was made conditional on the sign-in read before the check.
    expect(repo.updateOneByIdInWorkspace.mock.calls[0]![2]).toMatchObject({ onlyIfSignIn: 'token' })
  })

  it('switching to the install checks it, then drops the token and keeps the connection', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(TOKEN_ROW)
    source.credentialsFromSource.mockResolvedValueOnce({ token: 'ghs_x', account: 'acme', issuesPermission: 'read' })
    adapter.validateConnection.mockResolvedValueOnce({ ok: true })
    repo.updateOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-4', provider: 'both' })
    expect(await svc.switchToApp('c-4', 'ws-1')).toMatchObject({ status: 'updated' })
    expect(adapter.validateConnection.mock.calls[0]![0]).toMatchObject({ signIn: 'app' })
    expect(repo.updateOneByIdInWorkspace).toHaveBeenCalledWith('c-4', 'ws-1', {
      signIn: 'app', clearSecret: true, providerConfig: { account: 'acme' }, lastValidatedAt: expect.any(Date), onlyIfSignIn: 'token',
    })
  })

  it('switching with no install says so and changes nothing', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce(TOKEN_ROW)
    const { SignInUnavailableError } = await import('@server/infrastructure/issueTracking/inbound.js')
    source.credentialsFromSource.mockRejectedValueOnce(new SignInUnavailableError('not_installed'))
    expect(await svc.switchToApp('c-4', 'ws-1')).toMatchObject({ status: 'invalid', validation: { reason: 'not_installed' } })
    expect(repo.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })

  it('switching an install connection is a no-op, and a tracker with no install refuses', async () => {
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-6', provider: 'both', signIn: 'app' })
    expect(await svc.switchToApp('c-6', 'ws-1')).toMatchObject({ status: 'updated' })
    repo.findOneByIdInWorkspace.mockResolvedValueOnce({ _id: 'c-1', provider: 'jira' })
    expect(await svc.switchToApp('c-1', 'ws-1')).toMatchObject({ status: 'unsupported' })
    expect(repo.updateOneByIdInWorkspace).not.toHaveBeenCalled()
  })
})

describe('filter-builder lookups pass the selected projects through', () => {
  const JIRA_ROW = { _id: 'c-1', provider: 'jira', providerConfig: { baseUrl: 'https://x', email: 'a@b' }, secret: 'enc' }
  beforeEach(() => {
    repo.findOneByIdInWorkspace.mockResolvedValue(JIRA_ROW)
    repo.decryptIssueTrackerConnectionSecret.mockReturnValue('tok')
  })
  afterEach(() => {
    delete (adapter as Record<string, unknown>).suggestLabels
    delete (adapter as Record<string, unknown>).checkFilterValues
  })

  it('hands the selected projects to the label search', async () => {
    const suggestLabels = vi.fn().mockResolvedValue(['bug'])
    Object.assign(adapter, { suggestLabels })
    expect(await svc.suggestLabels('c-1', 'ws-1', 'b', ['101'])).toEqual(['bug'])
    expect(suggestLabels.mock.calls[0]!.slice(1)).toEqual(['b', ['101']])
  })

  it("marks every name unknown for a tracker that can't check values", async () => {
    expect(await svc.checkFilterValues('c-1', 'ws-1', 'labels', ['a', 'b'], ['101'])).toEqual({ a: 'unknown', b: 'unknown' })
  })

  it("asks a tracker that can check, with the field and projects", async () => {
    const checkFilterValues = vi.fn().mockResolvedValue({ a: 'found' })
    Object.assign(adapter, { checkFilterValues })
    expect(await svc.checkFilterValues('c-1', 'ws-1', 'versions', ['a'], ['101', '102'])).toEqual({ a: 'found' })
    expect(checkFilterValues.mock.calls[0]!.slice(1)).toEqual(['versions', ['a'], ['101', '102']])
  })
})
