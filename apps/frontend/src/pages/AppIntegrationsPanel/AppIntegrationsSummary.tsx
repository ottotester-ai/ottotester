/**
 * The Integrations section of an app card: one line per card in the Manage
 * panel (Issues, CI integration, Notifications), in the panel's order, and
 * a Manage button that opens that panel.
 *
 * Each line is named for its card's job and says which system it uses in
 * its value. Its badge comes from the same helpers the panel's cards use
 * (`githubStatus`, `slackStatus`), so a card and its line never disagree.
 * Every status is a soft badge: green when set up, gray when not set up or
 * there is nothing to do, amber when the workspace hasn't connected the
 * system. Manage is an outlined button, so it reads as the action it is.
 */
import type { ReactNode } from 'react'
import { Bell, Loader2, Ticket, Workflow } from 'lucide-react'
import { Badge, Button } from '@/components/ui'
import { useTrackerDescriptors, descriptorFor, connectionNameOf } from '@/hooks/useTrackerDescriptors'
import type { AppIntegrationsResponse } from '@/lib/api'
import { useAppIntegrations } from './useAppIntegrations'

export function AppIntegrationsSummary() {
  const { appId, data, loading, loadError, openPanel } = useAppIntegrations()
  // One id per app: with no app selected, several cards share the page.
  const headingId = `app-integrations-heading-${appId}`

  return (
    <section aria-labelledby={headingId}>
      <div className="flex items-center justify-between mb-1.5">
        <h3 id={headingId} className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          Integrations
        </h3>
        <Button variant="outline" size="sm" className="h-7" onPress={openPanel} disabled={!data}>
          Manage
        </Button>
      </div>
      {loading && !data ? (
        <p className="flex items-center text-xs text-muted-foreground py-1">
          <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
          Loading integrations…
        </p>
      ) : !data ? (
        <p className="text-xs text-destructive py-1">Couldn't load integrations: {loadError ?? 'unknown error'}</p>
      ) : (
        <ul className="divide-y divide-border">
          <IssuesLine data={data} />
          <SummaryLine icon={<JobIcon><Workflow className="h-3 w-3" /></JobIcon>} name="CI integration" {...ciIntegrationLine(data)} />
          <SummaryLine icon={<JobIcon><Bell className="h-3 w-3" /></JobIcon>} name="Notifications" {...notificationsLine(data)} />
        </ul>
      )}
    </section>
  )
}

interface LineParts {
  value: ReactNode
  badge?: ReactNode
}

/** A line's job icon, on the same soft tile as its card's. */
function JobIcon({ children }: { children: ReactNode }) {
  return (
    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-primary/10 text-primary" aria-hidden="true">
      {children}
    </span>
  )
}

function SummaryLine({ icon, name, value, badge }: { icon: ReactNode; name: string } & LineParts) {
  return (
    <li className="flex items-center gap-2 py-1.5 text-xs">
      {icon}
      <span className="w-28 shrink-0 font-medium">{name}</span>
      <span className="flex-1 min-w-0 truncate text-muted-foreground">{value}</span>
      {badge}
    </li>
  )
}

const LINKED = <Badge variant="statusOk">● Linked</Badge>
const NOT_LINKED = <Badge variant="statusOff">Not linked</Badge>
const NOT_CONNECTED = <Badge variant="statusWarn">Not connected</Badge>

/** The GitHub (native) option's status: amber when the workspace has no
 * GitHub connection, green once a repository is saved, gray before. Shared
 * with the panel's card. */
export function githubStatus(data: AppIntegrationsResponse): ReactNode {
  if (!data.github.connected) return NOT_CONNECTED
  return data.bindings.github?.repoIdentifier ? LINKED : NOT_LINKED
}

/** The Notifications card's status, worked out the same way from the
 * default channel. A saved channel the channel list doesn't name (the list
 * failed to load, or the channel is gone) still reads as linked. Shared
 * with the panel's card. */
export function slackStatus(data: AppIntegrationsResponse): ReactNode {
  if (!data.slack.connected) return NOT_CONNECTED
  return data.bindings.slack?.defaultChannelId ? LINKED : NOT_LINKED
}

/** The CI integration line: the GitHub (native) repository once one is
 * saved, otherwise the option that needs nothing set up, Any CI. Exported
 * for unit tests. */
export function ciIntegrationLine(data: AppIntegrationsResponse): LineParts {
  const repo = data.github.connected ? data.bindings.github?.repoIdentifier : undefined
  return repo
    ? { value: `GitHub (native) · ${repo}`, badge: LINKED }
    : { value: 'Any CI', badge: <Badge variant="statusOff">Available</Badge> }
}

/** The Notifications line, naming Slack as the card's Connection line does.
 * Exported for unit tests. */
export function notificationsLine(data: AppIntegrationsResponse): LineParts {
  const badge = slackStatus(data)
  if (!data.slack.connected) return { value: 'Slack isn’t connected on this workspace', badge }
  const id = data.bindings.slack?.defaultChannelId
  if (!id) return { value: 'No channel picked', badge }
  const channel = data.slack.channels.find((c) => c.id === id)
  const label = channel ? (channel.isPrivate ? `🔒 ${channel.name}` : `# ${channel.name}`) : 'A channel is picked'
  return { value: `Slack · ${label}`, badge }
}

function IssuesLine({ data }: { data: AppIntegrationsResponse }) {
  const descriptors = useTrackerDescriptors()
  const binding = data.bindings.issueSource
  const connection = binding ? data.issueTracker.connections.find((c) => c.id === binding.connectionId) : undefined
  const descriptor = connection ? descriptorFor(descriptors, connection.provider) : undefined
  return (
    <SummaryLine
      icon={<JobIcon><Ticket className="h-3 w-3" /></JobIcon>}
      name="Issues"
      {...issuesLine(data, descriptor ? connectionNameOf(descriptor) : undefined)}
    />
  )
}

/** The Issues line. When the workspace's tracker list failed to load, the
 * line shows the server's error, as the card does. With a saved link it
 * keeps the link and its Linked badge beside the error. With none, it shows
 * the error and no badge: an empty list then does not mean nothing is
 * connected, so "Not linked" or "Not connected" would send the reader to
 * connect a tracker the workspace may already have. Exported for unit
 * tests. */
export function issuesLine(data: AppIntegrationsResponse, trackerName?: string): LineParts {
  const binding = data.bindings.issueSource
  const error = data.issueTracker.error
  const errorText = error ? <span className="text-amber-700 dark:text-amber-300">{error}</span> : null
  if (binding) {
    const projects = binding.projectKeys.map((k) => binding.projectNames?.[k] ?? k).join(', ')
    const linked = [trackerName, projects].filter(Boolean).join(' · ')
    return {
      value: errorText ? <>{linked} · {errorText}</> : linked,
      badge: LINKED,
    }
  }
  if (errorText) return { value: errorText }
  if (data.issueTracker.connections.length === 0) {
    return { value: 'No issue tracker is connected on this workspace', badge: NOT_CONNECTED }
  }
  return { value: 'Not set up for this app', badge: NOT_LINKED }
}
