/**
 * AppIntegrationsPanel — the side panel the Integrations section's Manage
 * button opens on the Apps page. It holds the app's three cards, each named
 * for its job, with the system it uses shown inside: Issues (an issue
 * tracker), CI integration (two options: GitHub, with no code changes, and
 * any CI, by copying a step), and Notifications (Slack). Workspace Settings
 * stays named by system, because that is where each system is connected,
 * once; this panel says what the app uses those connections for.
 *
 * It used to be the app card's Integrations tab, which also listed every
 * variant under the GitHub, Slack and pipeline cards. A variant is one level
 * below the app, so those lists moved onto the variant rows themselves
 * (`VariantIntegrationLinks`), and each card here says where they went.
 *
 * The data is not loaded here. `useAppIntegrations` owns it for the whole
 * app card, so the one-line summary updates the moment a card here saves.
 * The GitHub and Slack forms write their save's reply back through
 * `update`, and the Issues card reports its save and remove the same way.
 * Each status badge comes from the summary's helpers, so a card and its
 * summary line never disagree.
 *
 * **The repository is picked once.** With GitHub Issues as the tracker, the
 * Issues card and the GitHub option often want the same repository. An
 * empty GitHub picker takes the first Issues repository, on opening or as
 * soon as Issues is saved, and a new Issues link starts on the saved GitHub
 * repository. Each still saves only on its own Save, and neither replaces a
 * saved choice or one picked or cleared by hand.
 *
 * **Disabled-picker empty state.** When the workspace has no GitHub (or
 * Slack) connection, the card says so and points at Workspace Settings →
 * Integrations to install the provider.
 *
 * **Partial-update semantics.** Each Save commits ONLY that provider's
 * setting. The PATCH endpoint accepts a `{ github?, slack? }` partial, so
 * saving GitHub doesn't blow away the Slack state and vice versa. Per-form
 * busy state and per-form error, so a transient GitHub failure doesn't
 * disable the Slack form.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Bell, ExternalLink, Loader2, MessageSquare, Terminal, Workflow } from 'lucide-react'
import {
  Button,
  Label,
  Badge,
  SearchableSelect,
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  Checkbox,
} from '@/components/ui'
import { applicationsAPI, type AppIntegrationsResponse } from '@/lib/api'
import { AppIssueSourceCard } from './AppIssueSourceCard'
import { useAppContext } from '@/hooks/useAppContext'
import { GitHubIcon } from '@/auth/GitHubIcon'
import {
  APP_SLACK_EVENT_SUBSCRIPTIONS,
  type AppGitHubBinding,
  type AppSlackBinding,
  type AppSlackEventSubscription,
} from '@/types'
import { useAppIntegrations } from '@/pages/AppIntegrationsPanel/useAppIntegrations'
import { githubStatus, slackStatus } from '@/pages/AppIntegrationsPanel/AppIntegrationsSummary'
import { JobCard } from '@/pages/AppIntegrationsPanel/JobCard'

/** Customer-facing labels for each Slack event the app default can
 * subscribe to. Plain English on the left of the wire value, so the
 * checkbox list reads naturally to non-engineer operators. */
const SLACK_EVENT_LABELS: Record<
  AppSlackEventSubscription,
  { label: string; help?: string }
> = {
  'run.failed': {
    label: 'On failure',
    help: 'When a run completes with failing tests.',
  },
  'run.completed': {
    label: 'On completion',
    help: 'Every run, including healthy ones. Noisy on stable variants.',
  },
  'run.errored': {
    label: 'On error',
    help: 'When a run crashes before reporting tests (infra failure).',
  },
  'run.cancelled': {
    label: 'On cancellation',
    help: 'When a run is canceled manually or by a queue trip.',
  },
}

/**
 * The repository the GitHub picker starts on when the app has none saved:
 * the first of the Issues card's repositories the workspace's GitHub install
 * can see. Matched by full name, which is a GitHub Issues project's name.
 * Nothing when GitHub isn't connected, a repository is already saved, or no
 * Issues repository is in the install's list. Exported for unit tests.
 */
export function suggestedGitHubRepo(data: AppIntegrationsResponse): string | undefined {
  if (!data.github.connected || data.bindings.github?.repoIdentifier) return undefined
  const issues = data.bindings.issueSource
  if (!issues) return undefined
  const visible = new Set(data.github.repos.map((r) => r.repoIdentifier))
  return issues.projectKeys
    .map((k) => issues.projectNames?.[k])
    .find((name): name is string => Boolean(name && visible.has(name)))
}

/** Renders nothing until the Manage button (or an old link to the
 * Integrations tab) opens it. Mounted fresh on each open, so the card
 * forms start from the saved values every time. */
export function AppIntegrationsPanel() {
  const { panelOpen, closePanel, data } = useAppIntegrations()
  if (!panelOpen || !data) return null
  return (
    <Drawer open onOpenChange={(open) => !open && closePanel()}>
      <DrawerContent ariaLabel="Integrations for this app" data-testid="app-integrations-panel">
        <DrawerHeader title="Integrations" subtitle="Connections this app uses. Each variant's own settings are on its row." />
        <DrawerBody>
          <IntegrationCards data={data} />
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  )
}

function IntegrationCards({ data }: { data: AppIntegrationsResponse }) {
  const { appId, update } = useAppIntegrations()
  const { workspaceId } = useAppContext()
  // One workspace-scoped Integrations settings URL, shared by every
  // "Open Workspace Settings" link in this panel so they can't drift. Built
  // from the active workspace id so the click lands on the right
  // workspace's settings — the GitHub/Slack links were once bare
  // `?tab=...` hrefs that only mutated the Applications page's tab query
  // (caught in review), and the issue-tracker card later hardcoded a
  // relative `../../settings/integrations` that dropped the workspace
  // entirely.
  const workspaceIntegrationsSettingsUrl = `/workspaces/${workspaceId}/settings?tab=workspace.integrations`
  // Per-provider save state — independent so a transient GitHub
  // failure doesn't visually freeze the Slack form.
  const [savingGitHub, setSavingGitHub] = useState(false)
  const [savingSlack, setSavingSlack] = useState(false)
  const [githubSaveError, setGitHubSaveError] = useState<string | null>(null)
  const [slackSaveError, setSlackSaveError] = useState<string | null>(null)
  const [githubSaveOk, setGitHubSaveOk] = useState(false)
  const [slackSaveOk, setSlackSaveOk] = useState(false)

  // Form state starts from the saved settings; the user changes it and
  // clicks Save to commit. Kept apart from `data` so the form doesn't
  // snap back when the data is loaded again. With no saved repository, the
  // GitHub picker starts on the Issues card's, so it is picked once; it is
  // saved only by this form's Save.
  const [githubForm, setGitHubForm] = useState<AppGitHubBinding>(() => {
    const saved = data.bindings.github ?? {}
    const suggested = suggestedGitHubRepo(data)
    return suggested ? { ...saved, repoIdentifier: suggested } : saved
  })
  const [slackForm, setSlackForm] = useState<AppSlackBinding>(() => data.bindings.slack ?? {})

  // The suggestion follows the Issues card while the panel is open, so
  // saving an Issues repository there fills an empty GitHub picker without
  // reopening the panel. It never replaces a saved repository (the
  // suggestion is then empty) or one the admin picked or cleared here.
  const githubPickerTouched = useRef(false)
  const suggestedRepo = suggestedGitHubRepo(data)
  useEffect(() => {
    if (!suggestedRepo || githubPickerTouched.current) return
    setGitHubForm((prev) => (prev.repoIdentifier ? prev : { ...prev, repoIdentifier: suggestedRepo }))
  }, [suggestedRepo])

  // ── Picker option lists (rendered to the SearchableSelect input) ──
  const githubRepoOptions = useMemo(() => {
    if (!data.github.connected) return []
    return data.github.repos.map((r) => ({
      value: r.repoIdentifier,
      label: r.repoIdentifier,
    }))
  }, [data])

  const slackChannelOptions = useMemo(() => {
    if (!data.slack.connected) return []
    return data.slack.channels.map((c) => ({
      value: c.id,
      // Prefix `#` (public) or 🔒 (private) so the operator can tell
      // the channel type at a glance — Slack's own UI uses this
      // convention. `name` already excludes the prefix.
      label: c.isPrivate ? `🔒 ${c.name}` : `# ${c.name}`,
    }))
  }, [data])

  async function saveGitHub() {
    setSavingGitHub(true)
    setGitHubSaveError(null)
    setGitHubSaveOk(false)
    try {
      const res = await applicationsAPI.updateIntegrations(appId, {
        // Send the whole subdoc — partial-field semantics are nice in
        // theory but the form is small enough that whole-subdoc
        // replacement on save is simpler and matches what the user
        // sees ("save this form's values").
        github: githubForm,
      })
      update((prev) => ({
        ...prev,
        bindings: { ...prev.bindings, github: res.bindings.github },
      }))
      setGitHubSaveOk(true)
    } catch (err) {
      setGitHubSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingGitHub(false)
    }
  }

  async function saveSlack() {
    setSavingSlack(true)
    setSlackSaveError(null)
    setSlackSaveOk(false)
    try {
      const res = await applicationsAPI.updateIntegrations(appId, {
        slack: slackForm,
      })
      update((prev) => ({
        ...prev,
        bindings: { ...prev.bindings, slack: res.bindings.slack },
      }))
      setSlackSaveOk(true)
    } catch (err) {
      setSlackSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingSlack(false)
    }
  }

  const githubConnected = data.github.connected
  const slackConnected = data.slack.connected

  return (
    <div className="space-y-4">
      {/* Issues — the app's inbound requirement and
          defect source. Self-contained; consumes the issueSource setting +
          connectable trackers off the same getIntegrations response. A new
          link starts on the GitHub option's saved repository. */}
      <AppIssueSourceCard
        appId={appId}
        initialBinding={data.bindings.issueSource}
        connections={data.issueTracker.connections}
        connectionsError={data.issueTracker.error}
        settingsUrl={workspaceIntegrationsSettingsUrl}
        suggestedProjectName={data.bindings.github?.repoIdentifier}
        onBindingChange={(issueSource) =>
          update((prev) => ({ ...prev, bindings: { ...prev.bindings, issueSource } }))
        }
      />

      {/* CI integration — one job, two options. GitHub (native) reacts to
          the deployments GitHub records, with no code changes; Any CI is a
          step the customer copies into their own pipeline. They were two
          cards, one named for its system and one for its job; they sit
          together so the choice reads as one. */}
      <JobCard
        headingId="ci-integration-heading"
        icon={<Workflow className="h-4 w-4" aria-hidden="true" />}
        title="CI integration"
        job="Hooks OttoTester into how you ship code, so test runs start on their own. Use either option, or both."
      >
        <CiOption
          headingId="ci-option-github-heading"
          mark={<span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded bg-[#1f2328] text-white"><GitHubIcon className="h-[11px] w-[11px]" /></span>}
          name="GitHub (native)"
          detail="no code changes"
          badge={githubStatus(data)}
        >
          {!githubConnected ? (
            <div className="rounded-md border border-dashed bg-muted/40 p-4 text-sm text-muted-foreground">
              <strong className="block text-foreground mb-1">
                GitHub isn’t connected on this workspace yet.
              </strong>
              Connect GitHub on the workspace to pick a repository for this app.{' '}
              <Link
                to={workspaceIntegrationsSettingsUrl}
                className="text-primary inline-flex items-center gap-1 hover:underline"
              >
                Open Workspace Settings <ExternalLink className="h-3 w-3" />
              </Link>
            </div>
          ) : (
            <>
              {/* "can": results go on the commit only when the run's settings
                  say to post them there, which is off by default. */}
              <p className="text-xs text-muted-foreground mb-3">
                Pick the repository. Every deployment GitHub records for it,
                whatever did the deploying, can start a run, as each
                variant’s deployment rules decide. Results can show on the
                commit.
              </p>

              {data.github.connected && data.github.error && (
                <div className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-900 dark:text-amber-200">
                  {data.github.error} You can still keep the current selection.
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="github-repo-picker">Repository</Label>
                <SearchableSelect
                  id="github-repo-picker"
                  value={githubForm.repoIdentifier ?? ''}
                  onChange={(v) => {
                    githubPickerTouched.current = true
                    setGitHubForm((prev) => ({
                      ...prev,
                      repoIdentifier: v === '' ? undefined : v,
                    }))
                  }}
                  options={githubRepoOptions}
                  placeholder={
                    githubRepoOptions.length === 0
                      ? 'No repositories available'
                      : 'Select a repository'
                  }
                  searchPlaceholder="Search repos…"
                  disabled={githubRepoOptions.length === 0}
                  aria-label="GitHub repository"
                />
                <p className="text-[11px] text-muted-foreground">
                  The repository whose deployments start test runs.
                </p>
              </div>

              {/*
               * Two fields that lived here previously were trimmed:
               *   - "Default branch for new rules" text input — was
               *     leftover from the push / pull_request trigger era
               *     and has no role now that deployment_status is the
               *     only TriggerRule event type.
               *   - "Post Check Run on failure (app default)" toggle —
               *     Check Run posting is now a system-on default;
               *     disable-able per Replay template in the template
               *     editor, which already exists today.
               * No replacement UI at this layer — both behaviors moved
               * elsewhere as noted.
               */}

              <div className="mt-4 flex items-center gap-3">
                {/* Save is enabled even when the picker has no options.
                    When the workspace's GitHub repo list failed to load
                    (transient API blip), the customer can still save
                    without picking a new repo — the PATCH route accepts a
                    partial subdoc. Disabling the entire form on a
                    picker-side blip trapped the operator. */}
                <Button
                  onPress={saveGitHub}
                  disabled={savingGitHub}
                  size="sm"
                >
                  {savingGitHub && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                  Save
                </Button>
                {githubSaveError && (
                  <span className="text-xs text-destructive">
                    {githubSaveError}
                  </span>
                )}
                {githubSaveOk && !githubSaveError && (
                  <span className="text-xs text-emerald-600 dark:text-emerald-400">
                    Saved.
                  </span>
                )}
              </div>

              <MovedToVariantRows>
                Deployment rules are set for each variant, from its row under
                Variants. To change which GitHub org backs this workspace, go
                to Workspace Settings → Integrations.
              </MovedToVariantRows>
            </>
          )}
        </CiOption>

        {/* No workspace-connection prerequisite: the snippet signs in with
            an API token the customer makes on the Account Settings page,
            linked from the variant's drawer. So this option is always
            available. */}
        <CiOption
          headingId="ci-option-any-heading"
          mark={<span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded bg-gradient-to-br from-primary to-purple-600 text-white"><Terminal className="h-[11px] w-[11px]" /></span>}
          name="Any CI"
          detail="copy a step"
          badge={<Badge variant="statusOff">Available</Badge>}
          testId="pipeline-integration-card"
        >
          <p className="text-xs text-muted-foreground">
            Copy a step into your pipeline: GitHub Actions, GitLab, CircleCI,
            Jenkins, anything that can call an API. It starts a run and waits
            for the result, so a failing run can stop a release.
          </p>
          <MovedToVariantRows>
            The pipeline step is set up for each variant, from its row under Variants.
          </MovedToVariantRows>
        </CiOption>
      </JobCard>

      {/* Notifications — run results posted to a Slack channel. */}
      <JobCard
        headingId="slack-binding-heading"
        icon={<Bell className="h-4 w-4" aria-hidden="true" />}
        title="Notifications"
        job="Posts run results to a channel. Variants can change it for each event."
        badge={slackStatus(data)}
      >
        <div className="space-y-1 mb-3">
          <span className="text-sm font-medium leading-none">Connection</span>
          <div className="flex items-center gap-2 text-sm">
            <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded bg-[#4a154b] text-white">
              <MessageSquare className="h-[11px] w-[11px]" aria-hidden="true" />
            </span>
            <span className="font-medium">Slack</span>
            {data.slack.connected && data.slack.teamName && (
              <span className="text-muted-foreground">{data.slack.teamName}</span>
            )}
          </div>
        </div>

        {!slackConnected ? (
          <div className="rounded-md border border-dashed bg-muted/40 p-4 text-sm text-muted-foreground">
            <strong className="block text-foreground mb-1">
              Slack isn’t connected on this workspace yet.
            </strong>
            Connect Slack on the workspace to pick a default channel for this
            app.{' '}
            <Link
              to={workspaceIntegrationsSettingsUrl}
              className="text-primary inline-flex items-center gap-1 hover:underline"
            >
              Open Workspace Settings <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        ) : (
          <>
            {data.slack.connected && data.slack.error && (
              <div className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-900 dark:text-amber-200">
                {data.slack.error} You can still keep the current selection.
              </div>
            )}

            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="slack-channel-picker">Default channel</Label>
                <SearchableSelect
                  id="slack-channel-picker"
                  value={slackForm.defaultChannelId ?? ''}
                  onChange={(v) =>
                    setSlackForm((prev) => ({
                      ...prev,
                      defaultChannelId: v === '' ? undefined : v,
                    }))
                  }
                  options={slackChannelOptions}
                  placeholder={
                    slackChannelOptions.length === 0
                      ? 'No channels available'
                      : 'Select a channel'
                  }
                  searchPlaceholder="Search channels…"
                  disabled={slackChannelOptions.length === 0}
                  aria-label="Slack default channel"
                />
                <p className="text-[11px] text-muted-foreground">
                  Where this app’s notifications go by default. Variants can
                  override per event.
                </p>
              </div>

              <div className="space-y-1">
                <span className="text-sm font-medium leading-none">Notify on</span>
                <ul className="space-y-1.5">
                  {APP_SLACK_EVENT_SUBSCRIPTIONS.map((ev) => {
                    const checked = (
                      slackForm.defaultEventSubscriptions ?? []
                    ).includes(ev)
                    const meta = SLACK_EVENT_LABELS[ev]
                    return (
                      <li key={ev} className="flex items-start gap-2">
                        <Checkbox
                          id={`slack-event-${ev}`}
                          labelClassName="mt-0.5 self-start"
                          checked={checked}
                          onCheckedChange={(on) =>
                            setSlackForm((prev) => {
                              const current = prev.defaultEventSubscriptions ?? []
                              const next = on
                                ? Array.from(new Set([...current, ev]))
                                : current.filter((x) => x !== ev)
                              return {
                                ...prev,
                                defaultEventSubscriptions: next,
                              }
                            })
                          }
                        />
                        <div className="space-y-0.5">
                          <Label
                            htmlFor={`slack-event-${ev}`}
                            className="cursor-pointer"
                          >
                            {meta.label}{' '}
                            <code className="text-[10px] text-muted-foreground font-mono">
                              {ev}
                            </code>
                          </Label>
                          {meta.help && (
                            <p className="text-[11px] text-muted-foreground">
                              {meta.help}
                            </p>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
                <p className="text-[11px] text-muted-foreground">
                  Override-able per variant.
                </p>
              </div>
            </div>

            <div className="mt-4 flex items-center gap-3">
              {/* See the GitHub Save above for the rationale — Save
                  stays enabled even when the channel picker has no
                  options so the customer can still adjust the event
                  subscriptions on a transient channel-list blip. */}
              <Button
                onPress={saveSlack}
                disabled={savingSlack}
                size="sm"
              >
                {savingSlack && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                Save
              </Button>
              {slackSaveError && (
                <span className="text-xs text-destructive">{slackSaveError}</span>
              )}
              {slackSaveOk && !slackSaveError && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">
                  Saved.
                </span>
              )}
            </div>

            <MovedToVariantRows>
              Notification overrides are set for each variant, from its row under Variants.
            </MovedToVariantRows>
          </>
        )}
      </JobCard>
    </div>
  )
}

// ── CiOption ────────────────────────────────────────────────────────
//
// One of the CI integration card's two options, with its own system mark,
// name, a few words on what it takes, and its own status.
function CiOption({
  headingId,
  mark,
  name,
  detail,
  badge,
  testId,
  children,
}: {
  headingId: string
  mark: ReactNode
  name: string
  detail: string
  badge: ReactNode
  testId?: string
  children: ReactNode
}) {
  return (
    <section
      aria-labelledby={headingId}
      className="mt-3 rounded-lg border p-3"
      data-testid={testId}
    >
      <header className="flex items-center gap-2 mb-2">
        {mark}
        <h4 id={headingId} className="flex-1 text-sm font-semibold">
          {name} <span className="font-normal text-muted-foreground">· {detail}</span>
        </h4>
        {badge}
      </header>
      {children}
    </section>
  )
}

// ── MovedToVariantRows ──────────────────────────────────────────────
//
// Where a card's per-variant list used to be. The list moved onto the
// variant rows, so the card says where to find it.
function MovedToVariantRows({ children }: { children: ReactNode }) {
  return (
    <p className="mt-4 pt-4 border-t text-xs text-muted-foreground">{children}</p>
  )
}
