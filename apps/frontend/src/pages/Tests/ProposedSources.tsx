/**
 * The Sources panel on the Tests › Proposed tab: documents, links, and
 * issues from the app's issue tracker, each added from one button row.
 *
 * Lives in `pages/Tests/` because it is this tab's panel, not a shared
 * component. It wraps `ReferenceDocsSection`, which stays about documents,
 * and adds Import issues through that section's two slots: the button goes
 * in the row, and the open issue list goes right under it.
 *
 * Until issues can be imported, the button is grayed and its tip says which
 * step is missing, with a link to where it is done. The pointer can move
 * from the button onto the tip to click the link, and pressing the button
 * also holds the tip open. The grayed look comes from
 * `aria-disabled`, not `disabled`: a disabled Button takes no pointer or
 * focus, so its tip could never open.
 *
 * Whether the issue list is open is held here and nowhere else.
 * `CandidatesSection` unmounts this panel when Sources closes, so the list
 * starts closed every time Sources opens. Holding it on the Tests page was
 * rejected: the page outlives the panel, so the list could reappear open.
 *
 * Linking a tracker stays on the app's Integrations tab, so there is one
 * place to set it up. Once linked, the open list has the app's issue
 * settings above it, and Change opens the Integrations tab's own issue
 * tracker card in a drawer.
 * There is still one editor for the settings; this panel only opens it.
 */
import { useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { FileArchive, Import } from 'lucide-react'
import { Button, Drawer, DrawerBody, DrawerContent, DrawerHeader, SPLIT_PANEL_CLASS, Tooltip, useSplitDisclosure } from '@/components/ui'
import { ReferenceDocsSection } from '@/components/ReferenceDocsSection'
import {
  AppIssueSourceCard,
  BoundSummary,
  IssueSourceBrowser,
  descriptorOfConnection,
} from '@/pages/AppIssueSourceCard'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'
import { trackerNameList, trackerWords, useTrackerDescriptors } from '@/hooks/useTrackerDescriptors'
import type { AppIssueTrackerConnection } from '@/lib/api'
import type { AppIssueSourceBinding, ReferenceDoc } from '@/types'
import { ADD_EXISTING_TESTS_LABEL, ADD_EXISTING_TESTS_TIP } from '@/lib/existingTests'

/** What the Tests page knows about the app's issue tracker, read from the
 * app's integrations. `connected` means a tracker is connected on the
 * workspace; the app is linked to it only when `binding` has projects. */
export type IssueSourceState =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'noConnection' }
  /** The app's issue source names a connection that was removed. Its saved
   * settings are kept; it imports nothing until another source is picked. */
  | { kind: 'connectionRemoved' }
  | { kind: 'connected'; binding: AppIssueSourceBinding | null; connections: AppIssueTrackerConnection[] }

const LINK_CLASS = 'font-semibold text-primary underline underline-offset-2'

export function ProposedSources({
  appId,
  appName,
  selectedVariantId,
  docs,
  totalOriginalCapBytes,
  onDocumentsChange,
  issueSource,
  onIssueSettingsChange,
  onAddExistingTests,
}: {
  appId: string
  /** For the settings drawer's sub-line. */
  appName: string
  selectedVariantId?: string
  docs: ReferenceDoc[]
  totalOriginalCapBytes: number
  onDocumentsChange: () => void | Promise<void>
  issueSource: IssueSourceState
  /** Called with the saved settings after a save in the settings drawer, so
   * the Tests page, which owns `issueSource`, holds the new ones. */
  onIssueSettingsChange: (binding: AppIssueSourceBinding | null) => void
  /** Opens Add existing tests, the dialog the Tests page holds. Last in the
   * row: a suite is usually added once per app, after the sources added
   * again and again. */
  onAddExistingTests: () => void
}) {
  const wp = useWorkspacePath()
  const [issuesOpen, setIssuesOpen] = useState(false)
  const binding = issueSource.kind === 'connected' ? issueSource.binding : null
  const linked = (binding?.projectKeys.length ?? 0) > 0
  // Import issues sits in a toolbar with other sections' buttons, so it and
  // the issue list are linked through useSplitDisclosure. Unlinked, it is
  // marked disabled and its press only opens the tip.
  const issueList = useSplitDisclosure({
    expanded: linked && issuesOpen,
    onExpandedChange: (open) => {
      if (linked) setIssuesOpen(open)
    },
  })
  const integrationsUrl = wp(`/applications?app=${appId}&tab=integrations`)
  const settingsUrl = wp('/settings?tab=workspace.integrations')

  const openIntegrations = (
    <Link to={integrationsUrl} className={LINK_CLASS}>
      Open Integrations
    </Link>
  )

  // What the Import issues tip says. Null while the integrations load, so
  // the wrong reason never shows. Only the two setup tips carry a link.
  let tip: ReactNode = null
  let tipHasLink = false
  if (linked) {
    tip = 'Pick issues from the tracker this app is linked to. Each one you import becomes a proposed test.'
  } else if (issueSource.kind === 'failed') {
    tip = "We couldn't load this app's integrations. Refresh the page to try again."
  } else if (issueSource.kind === 'noConnection') {
    tip = <ConnectTrackerTip settingsUrl={settingsUrl} />
    tipHasLink = true
  } else if (issueSource.kind === 'connectionRemoved') {
    tipHasLink = true
    tip = <>This app&apos;s issue tracker connection was removed. Pick another source. {openIntegrations}</>
  } else if (issueSource.kind === 'connected') {
    tipHasLink = true
    tip = (
      <>
        To import issues, link this app to your issue tracker in its Integrations section on the Apps page. {openIntegrations}
      </>
    )
  }

  return (
    <ReferenceDocsSection
      appId={appId}
      selectedVariantId={selectedVariantId}
      docs={docs}
      totalOriginalCapBytes={totalOriginalCapBytes}
      onChange={onDocumentsChange}
      embedded
      moreActions={
        <>
        {/* While its tip carries a link, a press opens the tip in a popover
            where the link can be clicked. A tip without one (loading failed,
            or linked, where a press opens the list) behaves as a plain tip. */}
        <Tooltip wrap align="start" holdOnPress={tipHasLink} content={tip}>
          <Button
            ref={issueList.triggerRef}
            // Unlinked, a press opens the tip's popover (the Tooltip around
            // it listens for it), and there is no list to show or name.
            {...(linked ? issueList.triggerProps : {})}
            variant="outline"
            size="sm"
            aria-disabled={linked ? undefined : true}
            // Looks like a disabled Button: faded, and no hover highlight.
            className={linked ? undefined : 'opacity-50 hover:bg-background hover:text-foreground'}
          >
            <Import className="h-3 w-3 mr-1" />
            Import issues
          </Button>
        </Tooltip>
        <Tooltip wrap align="start" content={ADD_EXISTING_TESTS_TIP}>
          <Button variant="outline" size="sm" onClick={onAddExistingTests}>
            <FileArchive className="h-3 w-3 mr-1" />
            {ADD_EXISTING_TESTS_LABEL}
          </Button>
        </Tooltip>
        </>
      }
      belowActions={
        // Always in the page, empty and hidden while closed, so the Import
        // issues button can name it.
        <div ref={issueList.panelRef} {...issueList.panelProps} className={SPLIT_PANEL_CLASS}>
          {linked && issuesOpen && binding && issueSource.kind === 'connected' ? (
            <LinkedIssueList
              appId={appId}
              appName={appName}
              binding={binding}
              connections={issueSource.connections}
              settingsUrl={settingsUrl}
              onSettingsChange={onIssueSettingsChange}
            />
          ) : null}
        </div>
      }
    />
  )
}

/**
 * The open issue list of a linked app, with the app's issue settings above
 * it. Its own component so the tracker's description is only asked for
 * while the list is open.
 *
 * Change opens the drawer on the issue tracker card's form, without the
 * card's own list. A save closes it and starts the list fresh under the new
 * settings: picks are cleared and the project picker goes back to all, so no
 * issue the new settings leave out can still be imported. Cancel, Esc, the
 * close button or a click outside close it with nothing saved; the drawer
 * mounts the card afresh each time, so the form starts from the saved
 * settings.
 */
function LinkedIssueList({
  appId,
  appName,
  binding,
  connections,
  settingsUrl,
  onSettingsChange,
}: {
  appId: string
  appName: string
  binding: AppIssueSourceBinding
  connections: AppIssueTrackerConnection[]
  settingsUrl: string
  onSettingsChange: (binding: AppIssueSourceBinding | null) => void
}) {
  const descriptors = useTrackerDescriptors()
  const [changing, setChanging] = useState(false)
  // Bumped on each save. The list is keyed by it, so it mounts again.
  const [listVersion, setListVersion] = useState(0)
  const connection = connections.find((c) => c.id === binding.connectionId)
  const descriptor = descriptorOfConnection(descriptors, connection)

  return (
    <>
      <section
        aria-labelledby="proposed-issue-settings-heading"
        className="mt-3 rounded-md border border-border bg-muted/30 px-3 py-2.5"
      >
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <h4
            id="proposed-issue-settings-heading"
            className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
          >
            This app's issue settings
          </h4>
          <Button size="sm" variant="outline" onClick={() => setChanging(true)}>
            Change
          </Button>
        </div>
        <BoundSummary binding={binding} connection={connection} descriptor={descriptor} settingsUrl={settingsUrl} />
      </section>

      <IssueSourceBrowser
        key={listVersion}
        appId={appId}
        projectKeys={binding.projectKeys}
        words={trackerWords(descriptor)}
        binding={binding}
        fieldPrefix={descriptor.strictFieldPrefix}
        whyLeftOut="This app's issue settings above leave it out."
        emptyMessage={
          <>
            No issues to import yet. To choose which issues count as requirements or defects, select Change in this
            app's issue settings above.
          </>
        }
      />

      <Drawer open={changing} onOpenChange={setChanging}>
        <DrawerContent ariaLabel="Issue settings for this app">
          <DrawerHeader
            title="Issue settings"
            subtitle={`Which issues ${appName} reads, and how they're sorted. The same settings as on the Apps page.`}
          />
          <DrawerBody>
            <AppIssueSourceCard
              appId={appId}
              initialBinding={binding}
              connections={connections}
              settingsUrl={settingsUrl}
              startEditing
              showIssueList={false}
              onCancel={() => setChanging(false)}
              onBindingChange={(saved) => {
                onSettingsChange(saved)
                setChanging(false)
                setListVersion((v) => v + 1)
              }}
            />
          </DrawerBody>
        </DrawerContent>
      </Drawer>
    </>
  )
}

/** The tip for a workspace with no tracker connected. Its own component so
 * the trackers' names are only asked for when the tip opens. */
function ConnectTrackerTip({ settingsUrl }: { settingsUrl: string }) {
  const trackers = trackerNameList(useTrackerDescriptors())
  return (
    <>
      To import issues, first connect {trackers} in Workspace Settings → Integrations.{' '}
      <Link to={settingsUrl} className={LINK_CLASS}>
        Open Workspace Settings
      </Link>
    </>
  )
}
