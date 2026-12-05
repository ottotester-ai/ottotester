/**
 * Unit tests for `buildManageOnGitHubUrl` (three-tier
 * integrations bug sweep, item 2).
 *
 * The flat `https://github.com/settings/installations/<id>` URL is the
 * USER install shape; org installs require `https://github.com/
 * organizations/<org>/settings/installations/<id>`. The kebab-menu
 * "View on GitHub" link and the repo-list footer "Manage on GitHub"
 * link both hit this helper so org-installed workspaces don't 404.
 */
import { describe, it, expect } from 'vitest'
import { buildManageOnGitHubUrl } from '../GitHubInstall'

describe('buildManageOnGitHubUrl', () => {
  it('routes user installs to the flat `/settings/installations/<id>` URL', () => {
    expect(
      buildManageOnGitHubUrl(12345, {
        login: 'octocat',
        type: 'User',
        avatarUrl: 'https://example.com/a',
      }),
    ).toBe('https://github.com/settings/installations/12345')
  })

  it('routes org installs through `/organizations/<org>/settings/installations/<id>`', () => {
    expect(
      buildManageOnGitHubUrl(67890, {
        login: 'acme',
        type: 'Organization',
        avatarUrl: 'https://example.com/a',
      }),
    ).toBe(
      'https://github.com/organizations/acme/settings/installations/67890',
    )
  })

  it('escapes org logins that contain URL-reserved characters', () => {
    // Realistic org logins are alphanumeric + hyphens, but the helper
    // shouldn't make assumptions — `encodeURIComponent` guards against
    // any future shape change without us noticing.
    expect(
      buildManageOnGitHubUrl(99, {
        login: 'foo bar',
        type: 'Organization',
        avatarUrl: 'https://example.com/a',
      }),
    ).toBe(
      'https://github.com/organizations/foo%20bar/settings/installations/99',
    )
  })

  it('falls back to the user-shape URL when account is null (broken state)', () => {
    // The installation-details fetch can fail (most commonly when the
    // App was uninstalled on GitHub's side before our webhook landed).
    // The kebab "View on GitHub" item is still active in this state
    // and the link should at least RENDER — the user-shape URL works
    // for user installs and 404s for orgs, matching the earlier
    // behavior. The right end-state is to disable the kebab item when
    // account is unknown; out of scope for that bug sweep.
    expect(buildManageOnGitHubUrl(42, null)).toBe(
      'https://github.com/settings/installations/42',
    )
  })
})
