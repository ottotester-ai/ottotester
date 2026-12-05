/**
 * VersionInfo — render coverage for the build-info panel.
 *
 * The component reads five compile-time constants (__BUILD_*) that
 * Vite's `define` block replaces at build time. The vitest config
 * stubs them with literal values so the module imports cleanly under
 * the test runner; the tests themselves drive specific values through
 * the component's props rather than poking at the constants directly.
 *
 * Each line carries the `build` number and the "Built"
 * timestamp row is gone — `Deployed` is the per-environment "since when," and
 * the SHA + build number already pin the artifact, so a separate
 * built-at row was redundant.
 *
 * The version source is `git describe --tags --dirty`
 * (`v0.4.0`, `v0.4.0-7-g<sha>`) and an expandable change-list
 * section below the version lines holds the auto-generated release notes.
 * The component renders whatever `version` string it's handed, so the
 * version-source change is transparent to it; the change-list cases
 * below exercise the new collapsed-summary / expand / overflow /
 * up-to-date behavior.
 */
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReleaseStatus } from '@/lib/api'

// The release line reads the admin settings route and runs the release
// check through the Scheduled Jobs run-now route. Both are stubbed so the
// build-info `fetch` spies below see only the build-info request.
const { appSettingsGet, runNow } = vi.hoisted(() => ({
  appSettingsGet: vi.fn(),
  runNow: vi.fn(),
}))
vi.mock('@/lib/api', () => ({
  adminAppSettingsAPI: { get: appSettingsGet },
  adminScheduledJobsAPI: { runNow },
}))
// Times show in the reader's profile zone. UTC by default, so the
// expected strings don't depend on the test machine's own zone.
const { userTimezone } = vi.hoisted(() => ({ userTimezone: vi.fn<() => string>(() => 'UTC') }))
vi.mock('@/hooks/useUserTimezone', () => ({ useUserTimezone: () => userTimezone() }))

import { VersionInfo, describeWhen } from '../VersionInfo'
import { DOCS_BASE_URL } from '@/help/HelpPanel'

beforeEach(() => {
  appSettingsGet.mockReset()
  appSettingsGet.mockResolvedValue({})
  runNow.mockReset()
  userTimezone.mockReset()
  userTimezone.mockReturnValue('UTC')
})

type ChangeList = {
  since: string
  groups: { new: string[]; fixed: string[]; other: string[] }
  overflow: number
}

const EMPTY_CHANGES: ChangeList = {
  since: '',
  groups: { new: [], fixed: [], other: [] },
  overflow: 0,
}

/** A server BuildInfo object with a no-op change list — used by the
 * render tests that don't care about the change-list section. */
function serverBuild(over: Partial<{ changes: ChangeList }> = {}) {
  return {
    version: 'v0.4.0-7-gabc1234',
    build: 501,
    commit: 'def5678',
    builtAt: '2026-05-02T15:00:00Z',
    deployedAt: '2026-05-02T16:02:00Z',
    changes: EMPTY_CHANGES,
    ...over,
  }
}

describe('VersionInfo', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders provided frontend + server metadata with build number and deploy timestamp', () => {
    render(
      <VersionInfo
        frontend={{
          version: 'v0.4.0-7-gabc1234',
          build: 501,
          commit: 'abc1234',
          builtAt: '2026-05-02T14:30:00Z',
          deployedAt: '2026-05-02T16:02:00Z',
        }}
        server={serverBuild()}
      />,
    )

    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent(
      /Frontend\s+v0\.4\.0-7-gabc1234.*build 501.*abc1234.*deployed 2026-05-02 16:02 UTC/,
    )
    expect(section).toHaveTextContent(
      /Server\s+v0\.4\.0-7-gabc1234.*build 501.*def5678.*deployed 2026-05-02 16:02 UTC/,
    )
  })

  it("shows the deploy time in the reader's profile zone, named", () => {
    userTimezone.mockReturnValue('America/Los_Angeles')
    render(
      <VersionInfo
        frontend={{ version: 'v0.4.0-7-gabc1234', build: 501, commit: 'abc1234', builtAt: '', deployedAt: '2026-05-02T16:02:00Z' }}
        server={serverBuild()}
      />,
    )
    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent(/Frontend\s.*deployed 2026-05-02 09:02 PDT/)
    expect(section).toHaveTextContent(/Server\s.*deployed 2026-05-02 09:02 PDT/)
  })

  it('does not render a "Built" timestamp row', () => {
    // The built-at row was dropped from the panel; the field still
    // rides along in /api/build-info but is no longer displayed here.
    render(
      <VersionInfo
        frontend={{
          version: 'v0.4.0-7-gabc1234',
          build: 501,
          commit: 'abc1234',
          builtAt: '2026-05-02T14:30:00Z',
          deployedAt: '2026-05-02T16:02:00Z',
        }}
        server={serverBuild()}
      />,
    )

    const section = screen.getByLabelText('Build version')
    expect(section).not.toHaveTextContent(/built/i)
    // The built-at timestamps must not leak into the rendered text.
    expect(section).not.toHaveTextContent('2026-05-02 14:30')
    expect(section).not.toHaveTextContent('2026-05-02 15:00')
  })

  it('renders fallback defaults when server prop is missing and fetch fails', async () => {
    vi.spyOn(globalThis, 'fetch' as any).mockRejectedValueOnce(new Error('network'))

    render(
      <VersionInfo
        frontend={{ version: 'dev', build: 0, commit: 'local', builtAt: '', deployedAt: '' }}
      />,
    )

    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent(/Frontend\s+dev.*build 0.*local/)
    // Server line falls back to the same dev/local sentinels, build 0,
    // and an em-dash for the missing deploy timestamp.
    await waitFor(() => {
      expect(section).toHaveTextContent(/Server\s+dev.*build 0.*local.*deployed.*—/)
    })
  })

  it('fetches /api/build-info and renders the response (including build + deployedAt) when server prop is omitted', async () => {
    vi.spyOn(globalThis, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        version: 'v0.4.0-7-gabc1234',
        build: 742,
        commit: '7b1f742',
        builtAt: '2026-05-02T16:45:00Z',
        deployedAt: '2026-05-08T09:15:00Z',
        changes: EMPTY_CHANGES,
      }),
    } as any)

    render(
      <VersionInfo
        frontend={{
          version: 'v0.4.0-7-gabc1234',
          build: 742,
          commit: 'abc1234',
          builtAt: '2026-05-02T14:30:00Z',
          deployedAt: '',
        }}
      />,
    )

    await waitFor(() => {
      expect(screen.getByLabelText('Build version')).toHaveTextContent(
        /Server\s+v0\.4\.0-7-gabc1234.*build 742.*7b1f742.*deployed 2026-05-08 09:15 UTC/,
      )
    })
  })

  it('mirrors the server-fetched deployedAt onto the frontend line when frontend prop omits it', async () => {
    // Frontend bundle bakes version/build/commit but NOT deployedAt
    // (deploy time is a per-environment fact, sourced from the server).
    // The component should pull deployedAt from the server response and
    // apply it to both lines so they show "deployed at the same moment."
    vi.spyOn(globalThis, 'fetch' as any).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        version: 'v0.4.0-7-gabc1234',
        build: 742,
        commit: '7b1f742',
        builtAt: '2026-05-02T16:45:00Z',
        deployedAt: '2026-05-08T09:15:00Z',
        changes: EMPTY_CHANGES,
      }),
    } as any)

    render(
      <VersionInfo
        // No deployedAt on the frontend prop — simulates production
        // where the bundle doesn't bake it.
        frontend={{
          version: 'v0.4.0-7-gabc1234',
          build: 742,
          commit: 'abc1234',
          builtAt: '2026-05-02T14:30:00Z',
        }}
      />,
    )

    await waitFor(() => {
      expect(screen.getByLabelText('Build version')).toHaveTextContent(
        /Frontend\s+v0\.4\.0-7-gabc1234.*build 742.*abc1234.*deployed 2026-05-08 09:15 UTC/,
      )
    })
  })

  it('renders the bundled frontend constants when no frontend prop is supplied', () => {
    // No frontend prop — component falls back to the compile-time
    // constants, which the test runner stubs (version/commit -> 'test',
    // build number -> '0'; see vitest.config.ts).
    vi.spyOn(globalThis, 'fetch' as any).mockResolvedValue({
      ok: false,
      json: async () => ({}),
    } as any)

    render(<VersionInfo />)
    expect(screen.getByLabelText('Build version')).toHaveTextContent(
      /Frontend\s+test.*build 0.*test/,
    )
  })

  // ── the auto-generated change-list section ─────────

  it('shows a "no changes since" line when the server change list is empty', () => {
    render(
      <VersionInfo
        frontend={{ version: 'v0.4.0', build: 500, commit: 'abc', builtAt: '' }}
        server={serverBuild({ changes: { ...EMPTY_CHANGES, since: 'v0.4.0' } })}
      />,
    )
    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent('No changes since v0.4.0')
    expect(section).not.toHaveTextContent('Up to date')
    // No toggle when there's nothing to expand.
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders a collapsed summary of the change count and the since tag', () => {
    render(
      <VersionInfo
        frontend={{ version: 'v0.4.0-3-gabc', build: 503, commit: 'abc', builtAt: '' }}
        server={serverBuild({
          changes: {
            since: 'v0.4.0',
            groups: {
              new: ['feature one (#1)', 'feature two (#2)'],
              fixed: ['a fix (#3)'],
              other: [],
            },
            overflow: 0,
          },
        })}
      />,
    )
    const toggle = screen.getByRole('button', { name: /3 changes since v0\.4\.0/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    // Collapsed — the individual entries are not in the DOM yet.
    expect(screen.queryByText('feature one (#1)')).not.toBeInTheDocument()
  })

  it('expands to the grouped New / Fixed / Other lists on click', async () => {
    const user = userEvent.setup()
    render(
      <VersionInfo
        frontend={{ version: 'v0.4.0-3-gabc', build: 503, commit: 'abc', builtAt: '' }}
        server={serverBuild({
          changes: {
            since: 'v0.4.0',
            groups: {
              new: ['feature one (#1)'],
              fixed: ['a fix (#3)'],
              other: ['a doc update (#4)'],
            },
            overflow: 0,
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /3 changes since v0\.4\.0/ }))

    expect(screen.getByText('New')).toBeInTheDocument()
    expect(screen.getByText('feature one (#1)')).toBeInTheDocument()
    expect(screen.getByText('Fixed')).toBeInTheDocument()
    expect(screen.getByText('a fix (#3)')).toBeInTheDocument()
    expect(screen.getByText('Other')).toBeInTheDocument()
    expect(screen.getByText('a doc update (#4)')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /3 changes since v0\.4\.0/ }),
    ).toHaveAttribute('aria-expanded', 'true')
  })

  it('omits an empty group when expanded', async () => {
    const user = userEvent.setup()
    render(
      <VersionInfo
        frontend={{ version: 'v0.4.0-1-gabc', build: 501, commit: 'abc', builtAt: '' }}
        server={serverBuild({
          changes: {
            since: 'v0.4.0',
            // Only `new` has entries — Fixed / Other headings must not render.
            groups: { new: ['just a feature (#1)'], fixed: [], other: [] },
            overflow: 0,
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /1 change since v0\.4\.0/ }))
    expect(screen.getByText('New')).toBeInTheDocument()
    expect(screen.queryByText('Fixed')).not.toBeInTheDocument()
    expect(screen.queryByText('Other')).not.toBeInTheDocument()
  })

  it('renders an "and N more" line when the change list overflowed', async () => {
    const user = userEvent.setup()
    render(
      <VersionInfo
        frontend={{ version: 'v0.4.0-30-gabc', build: 530, commit: 'abc', builtAt: '' }}
        server={serverBuild({
          changes: {
            since: 'v0.4.0',
            groups: { new: ['capped feature (#1)'], fixed: [], other: [] },
            overflow: 12,
          },
        })}
      />,
    )
    await user.click(screen.getByRole('button', { name: /1 change since v0\.4\.0/ }))
    expect(screen.getByText('and 12 more')).toBeInTheDocument()
  })
})

// ── The release line and the newer-release box ─────────────────────

const NOW = new Date()

function status(over: Partial<ReleaseStatus> = {}): ReleaseStatus {
  return {
    state: 'current',
    running: 'v1.1.10',
    latest: { version: 'v1.1.10', publishedAt: '2026-10-28T19:00:00Z' },
    checkedAt: NOW.toISOString(),
    succeededAt: NOW.toISOString(),
    error: null,
    jobId: 'releaseCheck',
    ...over,
  }
}

function renderWith(release: ReleaseStatus | null) {
  return render(
    <VersionInfo
      frontend={{ version: 'v1.1.10', build: 5164, commit: 'abc', builtAt: '' }}
      server={serverBuild({ changes: { ...EMPTY_CHANGES, since: 'v1.1.10' } })}
      release={release}
      checkPollMs={0}
    />,
  )
}

function notesLink() {
  return screen.getByRole('link', { name: 'Release notes' })
}

describe('VersionInfo release line', () => {
  const NEWER = status({
    state: 'newer',
    latest: { version: 'v1.1.11', publishedAt: '2026-11-02T10:00:00Z' },
  })

  it('shows a newer release with its date, its notes section and the update command', () => {
    renderWith(NEWER)
    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent("v1.1.11 is out. You're on v1.1.10.")
    expect(section).toHaveTextContent('Last checked just now')
    const box = screen.getByLabelText('Newer release')
    expect(box).toHaveTextContent('OttoTester v1.1.11 is available')
    expect(box).toHaveTextContent('Released November 2, 2026')
    // Always the public docs site, even where the docs address is the
    // install's own copy: that copy has no notes past its own release.
    expect(within(box).getByRole('link', { name: "See what's new in v1.1.11" }).getAttribute('href'))
      .toBe('https://docs.ottotester.ai/release-notes/#v1.1.11')
    // The plain link stays on the docs address, the install's own copy there.
    expect(notesLink().getAttribute('href')).toBe(`${DOCS_BASE_URL}/release-notes/`)
    expect(box).toHaveTextContent('./ottotester update')
    expect(within(box).getByRole('button', { name: /copy the update command/i })).toBeInTheDocument()
    expect(box).toHaveTextContent("If the new version doesn't start, the update puts this one back.")
  })

  it('a newer release still shows when a later check failed, and says so', () => {
    const yesterday = new Date(NOW.getTime() - 86_400_000).toISOString()
    renderWith({ ...NEWER, succeededAt: yesterday, error: "GitHub didn't answer within 10 seconds." })
    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent("v1.1.11 is out. You're on v1.1.10.")
    expect(section).toHaveTextContent(
      `Last successful check: ${describeWhen(yesterday, 'UTC')}. Couldn't check again just now: GitHub didn't answer within 10 seconds.`,
    )
    expect(screen.getByLabelText('Newer release')).toBeInTheDocument()
  })

  it('has a Release notes link to the docs page in every state', () => {
    const states: ReleaseStatus['state'][] = ['newer', 'current', 'never-checked', 'failed', 'off', 'not-set-up', 'dev']
    for (const state of states) {
      const { unmount } = renderWith(state === 'newer' ? NEWER : status({ state }))
      expect(notesLink().getAttribute('href')).toMatch(/\/release-notes\/$/)
      unmount()
    }
  })

  it.each([
    ['current', "You're on the newest release, v1.1.10.", 'Last checked just now', true],
    ['never-checked', 'Not checked for a newer release yet.', 'This install checks once a day.', true],
    ['off', 'Checking for new releases is turned off on this install.', 'set RELEASE_CHECK_ENABLED=true', false],
    ['not-set-up', "This copy of OttoTester doesn't check for new releases.", 'no public release list', false],
    ['dev', "This is a development build, not a release, so it doesn't check for newer releases.", 'Only installs running an exact release', false],
  ] as const)('%s: says so, and shows the button only where it can check', (state, main, when, button) => {
    renderWith(status({ state }))
    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent(main)
    expect(section).toHaveTextContent(when)
    expect(screen.queryByRole('button', { name: /check for updates/i }) !== null).toBe(button)
    expect(screen.queryByLabelText('Newer release')).not.toBeInTheDocument()
  })

  it('says a check could not reach GitHub, with when the last good one ran', () => {
    const yesterday = new Date(NOW.getTime() - 86_400_000).toISOString()
    renderWith(status({ state: 'failed', error: "GitHub didn't answer within 10 seconds.", succeededAt: yesterday }))
    const section = screen.getByLabelText('Build version')
    expect(section).toHaveTextContent(
      "Couldn't check for a newer release. GitHub didn't answer within 10 seconds. Try again later.",
    )
    expect(section).toHaveTextContent(`Last successful check: ${describeWhen(yesterday, 'UTC')}`)
    expect(screen.getByRole('button', { name: /check for updates/i })).toBeInTheDocument()
  })

  it('shows no release line when the server sends none', () => {
    renderWith(null)
    expect(screen.queryByRole('link', { name: 'Release notes' })).not.toBeInTheDocument()
  })

  it('reads the release line from the admin settings route when not given one', async () => {
    appSettingsGet.mockResolvedValue({ release: status() })
    render(
      <VersionInfo
        frontend={{ version: 'v1.1.10', build: 5164, commit: 'abc', builtAt: '' }}
        server={serverBuild()}
      />,
    )
    expect(await screen.findByText("You're on the newest release, v1.1.10.")).toBeInTheDocument()
  })

  it('Check for updates runs the check now, then shows what it found', async () => {
    const user = userEvent.setup()
    const earlier = new Date(NOW.getTime() - 3 * 86_400_000).toISOString()
    runNow.mockResolvedValue({ runId: 'run-1' })
    // First re-read: the check has not recorded yet. Second: it has.
    appSettingsGet
      .mockResolvedValueOnce({ release: status({ checkedAt: earlier, succeededAt: earlier }) })
      .mockResolvedValueOnce({ release: NEWER })
    renderWith(status({ checkedAt: earlier, succeededAt: earlier }))

    await user.click(screen.getByRole('button', { name: /check for updates/i }))
    expect(runNow).toHaveBeenCalledWith('releaseCheck')
    expect(await screen.findByLabelText('Newer release')).toHaveTextContent('OttoTester v1.1.11 is available')
    expect(screen.getByLabelText('Build version')).toHaveTextContent('Last checked just now')
    expect(appSettingsGet).toHaveBeenCalledTimes(2)
  })

  it('says so when the check could not be started', async () => {
    const user = userEvent.setup()
    runNow.mockRejectedValue(new Error('Could not start a run'))
    renderWith(status())
    await user.click(screen.getByRole('button', { name: /check for updates/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't start the check: Could not start a run")
    expect(screen.getByRole('button', { name: /check for updates/i })).toBeEnabled()
  })
})

describe('describeWhen', () => {
  const now = new Date('2026-10-28T15:00:00Z')
  it.each([
    ['2026-10-28T14:59:30Z', 'just now'],
    ['2026-10-28T14:05:00Z', 'today at 14:05 UTC'],
    ['2026-10-27T14:05:00Z', 'yesterday at 14:05 UTC'],
    ['2026-10-25T09:00:00Z', 'on October 25, 2026 at 09:00 UTC'],
  ])('%s reads as %j', (iso, expected) => {
    expect(describeWhen(iso, 'UTC', now)).toBe(expected)
  })

  // 15:00 UTC on Oct 28 is 08:00 on Oct 28 in Los Angeles. An event at
  // 06:30 UTC that morning was 23:30 the evening before there, so a
  // Los Angeles reader sees "yesterday" where a UTC reader sees "today".
  it.each([
    ['2026-10-28T06:30:00Z', 'yesterday at 23:30 PDT'],
    ['2026-10-28T14:05:00Z', 'today at 07:05 PDT'],
    ['2026-10-25T09:00:00Z', 'on October 25, 2026 at 02:00 PDT'],
  ])('in Los Angeles, %s reads as %j', (iso, expected) => {
    expect(describeWhen(iso, 'America/Los_Angeles', now)).toBe(expected)
  })
})
