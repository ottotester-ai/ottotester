import { Router, type Response } from 'express'
import multer from 'multer'
import { withZipTurn } from './zipRequestTurn.js'
import { createHash, randomUUID } from 'node:crypto'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { InvalidCursorError } from '@server/infrastructure/issueTracking/inbound.js'
import { requireWorkspacePermission } from '@server/infrastructure/auth/middleware.js'
import { initOnAppCreate, resolveSlug } from '@server/infrastructure/git/appRepo.js'
import {
  createRepoArchive,
  ExportReadError,
  MIN_PASSPHRASE_LENGTH,
  NothingToExportError,
  RepoNotReadyError,
} from '@server/infrastructure/git/repoArchive.js'
import { testCaseFileBase } from '@server/infrastructure/git/canonicalNames.js'
import { auditedAction, AUDIT_ACTIONS, AUDIT_TARGET_TYPES } from '@server/infrastructure/audit/index.js'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ottotesterVersion } from './buildInfo.js'
import { entitlement, PlanError } from '@server/application/entitlement/index.js'
import {
  extractText,
  extractHtml,
  resolveRemoteDocumentType,
  UnsupportedFormatError,
  EmptyExtractionError,
  EncryptedPdfError,
  PdfTooManyPagesError,
  EncryptedSpreadsheetError,
  SpreadsheetTooLargeError,
} from '@server/infrastructure/textExtraction/index.js'
import {
  buildAddressPolicy,
  fetchRemoteDocument,
  validateHopUrl,
  UrlFetchError,
  InvalidUrlError,
  InvalidSiteListError,
  ResponseTooLargeError,
  SsrfBlockedError,
  type AddressPolicy,
} from '@server/infrastructure/urlFetch/index.js'
import { readReferenceDocLinkSettings } from '@server/db/models/AppSettings.js'
import { renderPage } from '@server/infrastructure/urlFetch/renderPage.js'
import { enqueueProposerForReferenceDoc, isReferenceDocBeingRead } from '@server/application/candidateProposer/index.js'
import {
  ExistingTestsRefused,
  addExistingTests,
  previewExistingTests,
} from '@server/application/candidateProposer/existingTests.js'
import { importLimits } from '@server/application/testCopy/importTests.js'
import {
  PROPOSE_PER,
  REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP,
  REFERENCE_DOC_TEXT_TOTAL_CAP,
  type ProposePer,
} from '@server/db/models/Application.js'
import {
  deleteReferenceDocFiles,
  deleteReferenceDocFilesForApplication,
} from '@server/domain/applications/referenceDocFiles.js'
// Single import surface for everything candidate-test-related —
// the domain barrel re-exports the model's types + constants so
// the route layer doesn't have to reach into `db/models/` for
// shape primitives.
import {
  // Repository functions
  findById as findCandidateById,
  listForApplication as listCandidatesForApplication,
  countForApplication as countCandidatesForApplication,
  countCandidatesByReferenceDoc,
  listActiveVectorsForApp,
  createUserCandidate,
  findOrCreateUserCandidate,
  updateCandidate,
  softDelete as softDeleteCandidate,
  hardDelete as hardDeleteCandidate,
  hardDeleteAllForApp as hardDeleteAllCandidatesForApp,
  CandidateInUseError,
  CandidateDuplicateError,
  cascadeApplicationDelete,
  cascadeReferenceDocDelete,
  clearProposedForReferenceDoc,
  clearProposedForApplication,
  archiveProposedForParts,
  // Shape primitives (re-exported from db/models/CandidateTest)
  CANDIDATE_TEST_TAGS,
  type CandidateTestIntent,
  type CandidateTestTag,
  type CandidateTestStep,
} from '@server/domain/candidateTests/index.js'
import {
  testCaseRepo,
  topCoverageMatch,
  resolveSemanticDedupEnabled,
  resolveSemanticDedupThreshold,
} from '@server/domain/testCases/index.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as slackChannelRoutingRules from '@server/domain/slack/routingRules/index.js'
import * as runTemplateRepo from '@server/domain/runTemplates/runTemplateRepository.js'
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import * as triggerRuleRepo from '@server/domain/triggerRules/triggerRuleRepository.js'
import {
  APP_SLACK_EVENT_SUBSCRIPTIONS,
  type AppSlackEventSubscription,
  type IAppGitHubBinding,
  type IAppSlackBinding,
  type IAppIssueSourceBinding,
} from '@server/domain/applications/applicationRepository.js'
import * as issueTrackersRepo from '@server/domain/issueTrackers/index.js'
import * as issueTrackerService from '@server/application/issueTracking/index.js'
import * as issueBinding from '@server/application/issueTracking/binding.js'
import { enqueueIssueIngest } from '@server/application/externalIssueProposer/index.js'
import { TEST_INTENTS, type TestIntent, type TestCasePriority } from '@server/db/models/TestPlan.js'
import { renderAssertion, type IMcpStep } from '@server/db/models/mcpStep.js'
// From its own file, not the barrel: it is pure, so tests that stand in
// for the repository still run the real rule.
import { foldStepsIntoChecks } from '@server/domain/candidateTests/candidateTestSteps.js'
import * as issueIngestOutbox from '@server/domain/candidateTests/externalIssueProposalOutboxRepository.js'
import {
  isGitHubAppConfigured,
  getInstallation,
  type GitHubRepository,
} from '@server/infrastructure/github/index.js'
import {
  listWorkspaceSlackChannels,
  type WorkspaceSlackChannelOption,
} from '@server/application/notifications/workspaceSlackChannels.js'
import {
  getCandidateCoverage,
  type CandidateCoverageLink,
  type CandidateCoverageStatus,
} from '@server/application/testReporting/coverage/candidateCoverage.js'
import { getVariantCoverage } from '@server/application/testReporting/coverage/index.js'

const router = Router({ mergeParams: true })

// ── Reference-doc upload limits ───────────────────────────────────
// Per-file cap enforced by multer at upload time (refuses to even
// buffer the body past this). Per-app aggregate cap on EXTRACTED
// TEXT length, enforced post-extraction (the binary may be larger
// than the resulting text — e.g. a .docx with embedded styling
// extracts to less text than the file is bytes).
const REFERENCE_DOC_FILE_BYTE_CAP = 5 * 1024 * 1024            // 5 MB per upload
// The per-app text and original-file caps (`REFERENCE_DOC_TEXT_TOTAL_CAP`,
// `REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP`) live beside the schema, so every
// path that adds a document applies the same ones.
// The frontend mirrors this constant locally in `Applications.tsx`
// (`REFERENCE_DOC_ORIGINAL_TOTAL_CAP_BYTES`) for UI display; the
// backend value here is the authoritative gate. Update both
// together if the cap ever moves.

/** Multer instance configured for the reference-docs upload route.
 * Memory storage is appropriate at these caps — the buffer flows
 * straight into the extractor, no disk roundtrip needed. */
const referenceDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: REFERENCE_DOC_FILE_BYTE_CAP, files: 1 },
})

/** Sanitize an incoming filename for safe storage + display. Strips
 * path components (a malicious uploader could supply `../etc/passwd`
 * — irrelevant here since we never write to disk, but cleaner to
 * normalize anyway), removes ASCII control chars, and caps length
 * at 200 chars. Preserves Unicode + case — users may name files in
 * their own languages, and lowercasing would be obnoxious. */
function sanitizeFilename(raw: string): string {
  // Strip path components ('/path/to/file.txt' → 'file.txt';
  // 'C:\\foo\\bar.docx' → 'bar.docx'). Windows + POSIX separators
  // both handled.
  const stripped = raw.replace(/.*[\\/]/, '')
  // Strip ASCII control chars (0x00-0x1F, 0x7F). Leaves printable
  // Unicode alone.
  // eslint-disable-next-line no-control-regex
  const controlsStripped = stripped.replace(/[\x00-\x1F\x7F]+/g, '')
  // Cap at 200 chars to bound Mongo doc size + UI rendering width.
  return controlsStripped.slice(0, 200)
}

// ── Reference-doc links ───────────────────────────────────────────
// Per-hop fetch timeout for reading a linked page/file. Env-tunable so
// an operator can loosen it for slow internal doc hosts; the fetch's
// byte cap reuses the existing per-doc 5 MB upload cap (no new knob).
// Parsed defensively: an empty-string or non-numeric env value would
// otherwise coerce to `0` / `NaN` and make every fetch time out
// instantly — fall back to the 10s default unless a positive number is
// supplied.
const REFERENCE_DOC_LINK_FETCH_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.REFERENCE_DOC_LINK_FETCH_TIMEOUT_MS)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10000
})()

/** The browser fallback for pages that draw their text with JavaScript:
 * on unless `REFERENCE_DOC_LINK_RENDER_ENABLED=false`, with one deadline
 * (`REFERENCE_DOC_LINK_RENDER_TIMEOUT_MS`, default 15 s) and one byte
 * budget for the whole page (`MAX_REFERENCE_DOC_LINK_RENDER_MB`, default
 * 20 MB, because script bundles alone often pass the 5 MB per-doc cap).
 * Read per link rather than at load, so a changed setting applies on
 * the next restart without surprises in tests. Bad values fall back to
 * the defaults, like the fetch timeout above. */
function linkRenderSettings(): { enabled: boolean; timeoutMs: number; maxBytes: number } {
  const enabled = process.env.REFERENCE_DOC_LINK_RENDER_ENABLED?.trim().toLowerCase() !== 'false'
  const timeout = Number(process.env.REFERENCE_DOC_LINK_RENDER_TIMEOUT_MS)
  const megabytes = Number(process.env.MAX_REFERENCE_DOC_LINK_RENDER_MB)
  return {
    enabled,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 15_000,
    maxBytes: (Number.isFinite(megabytes) && megabytes > 0 ? megabytes : 20) * 1024 * 1024,
  }
}

/** Normalize a pasted URL to the identity we dedup on:
 * lowercased scheme + host, default port dropped, a single trailing
 * slash removed from the path, fragment dropped, query preserved. This
 * is what we store as `sourceUrl` and compare against — case-
 * insensitive on host, so `HTTPS://Site.com/Spec/` and
 * `https://site.com/Spec` are one link. The path case is preserved
 * (many wikis are path-case-sensitive). Throws nothing — the caller
 * validates fetch-ability separately. */
function normalizeSourceUrl(raw: string): string {
  const u = new URL(raw)
  u.protocol = u.protocol.toLowerCase()
  u.hostname = u.hostname.toLowerCase()
  // Default ports are already normalized away by the WHATWG URL parser
  // (`https://h:443/` and `http://h:80/` serialize without the port), so
  // `:443`/`:80` can't slip a duplicate past the dedup guard; a non-
  // default port (`:8443`) is kept and is part of the identity.
  u.hash = ''
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
    u.pathname = u.pathname.replace(/\/+$/, '')
  }
  return u.toString()
}

/** Display label for a link doc when it isn't an HTML page with a
 * `<title>`. Host + the last meaningful path segment reads
 * better in the list than the full URL — e.g.
 * `sharepoint.com / Billing-Spec.pdf`. Falls back to the host alone. */
function deriveLinkLabel(raw: string): string {
  try {
    const u = new URL(raw)
    const segs = u.pathname.split('/').filter(Boolean)
    const last = segs.length > 0 ? decodeURIComponent(segs[segs.length - 1]!) : ''
    const label = last ? `${u.hostname} / ${last}` : u.hostname
    return label.slice(0, 200)
  } catch {
    return raw.slice(0, 200)
  }
}

/** The one message for a link that was refused or couldn't be read. A
 * refused address must read exactly like any other failure, so nobody
 * can tell from the message which addresses are internal. */
const LINK_REFUSED_MESSAGE =
  'We couldn\'t open that link — it may need a sign-in, or it\'s a kind of page we can\'t read yet.'

/** A web page downloaded fine but has no readable text, even after the
 * browser fallback ran its scripts (or the fallback is turned off, or
 * couldn't finish). Raised only after a server answered, so naming it
 * reveals nothing about which addresses are internal. */
class PageNeedsBrowserError extends Error {
  constructor() {
    super('The page shows its text only in a web browser.')
    this.name = 'PageNeedsBrowserError'
  }
}

/** Map a fetch/extract failure to a plain-language, operator-facing
 * reason. SSRF refusals and generic reach failures collapse to one
 * message so we never hint at internal topology; an oversize fetch
 * gets the size-specific message. Failures that
 * happen only after a server answered — a page with no readable text, a
 * file type we can't read — get their own message, since naming them
 * reveals nothing about the network. Every branch is
 * high-school-readable — no scheme names, no status codes. */
function linkFailureMessage(err: unknown): string {
  if (err instanceof ResponseTooLargeError) {
    return 'That link is too large to save. It has to be under 5 MB.'
  }
  if (err instanceof PageNeedsBrowserError) {
    return 'That page shows its text only in a web browser, and we couldn\'t read it. Save the page as a PDF and upload that instead.'
  }
  if (err instanceof UnsupportedFormatError) {
    return 'We can\'t read that kind of file yet. Upload it as a PDF, Word, Excel, Markdown, text or CSV file instead.'
  }
  // Same reason and fix an upload gets. A link's filename is synthesized
  // ("document.xlsx"), so it is named as "that spreadsheet" instead.
  if (err instanceof EncryptedSpreadsheetError || err instanceof SpreadsheetTooLargeError) {
    return `That spreadsheet ${err.problem}. ${err.fix}`
  }
  // Every other fetch/extract failure — SSRF refusal, 404, sign-in
  // wall, timeout, a redirect to a bad scheme, an unreadable/empty
  // body — collapses to ONE reason so we never hint at internal
  // topology and never confuse the operator about a link that
  // looked fine but redirected somewhere unreadable. (The operator's
  // OWN bad scheme/credentials are caught up front with a specific
  // message, before any fetch.) A saved site list that no longer
  // parses refuses the link the same way, rather than reading it with
  // part of a list missing.
  if (
    err instanceof UrlFetchError ||
    err instanceof EmptyExtractionError ||
    err instanceof InvalidSiteListError
  ) {
    return LINK_REFUSED_MESSAGE
  }
  return 'We couldn\'t open that link. Check the address and try again.'
}

/** The install's rule for which sites a link may reach: the saved
 * "Links OttoTester can read" card, then `.env`, then the built-in
 * default. Read fresh for each link, so a failed settings cache can
 * never drop the Never read list. Throws `InvalidSiteListError` for a
 * stored line that doesn't parse, which the caller treats as a refusal. */
async function linkAddressPolicy(): Promise<AddressPolicy> {
  const settings = await readReferenceDocLinkSettings()
  return buildAddressPolicy({
    internalAddresses: settings.internalAddresses.value,
    alwaysAllow: settings.alwaysAllow,
    neverRead: settings.neverRead,
  })
}

/** Read a downloaded web page. Most pages carry their text in the HTML
 * and are read straight away, with no browser. A page whose text is
 * drawn by its scripts reads as empty; then, unless the fallback is
 * turned off, the page is opened in Chromium under the same address
 * policy and the drawn page is read the same way. Still empty, or a
 * render that can't finish, becomes `PageNeedsBrowserError`. */
async function readHtmlLink(
  url: string,
  html: string,
  policy: AddressPolicy,
): Promise<ReturnType<typeof extractHtml>> {
  try {
    return extractHtml(html, { url })
  } catch (err) {
    if (!(err instanceof EmptyExtractionError)) throw err
  }
  const render = linkRenderSettings()
  if (!render.enabled) throw new PageNeedsBrowserError()
  let drawn: string
  try {
    drawn = await renderPage(url, { policy, timeoutMs: render.timeoutMs, maxBytes: render.maxBytes })
  } catch (err) {
    console.warn(
      `[applications] could not render a reference-doc link: ${err instanceof Error ? err.message : String(err)}`,
    )
    throw new PageNeedsBrowserError()
  }
  try {
    return extractHtml(drawn, { url })
  } catch (err) {
    if (err instanceof EmptyExtractionError) throw new PageNeedsBrowserError()
    throw err
  }
}

/** Fetch a link, resolve its type, and extract text — the shared core
 * of the add-link and Refresh routes. Returns the fields both
 * routes persist. Throws a `UrlFetchError` / extractor error on
 * failure, which the caller maps to a 400 via `linkFailureMessage`. */
async function fetchAndExtractLink(url: string, policy: AddressPolicy): Promise<{
  text: string
  title?: string
  mimeType: string
  extractorVersion: string
  originalSizeBytes: number
}> {
  const fetched = await fetchRemoteDocument(url, {
    maxBytes: REFERENCE_DOC_FILE_BYTE_CAP,
    timeoutMs: REFERENCE_DOC_LINK_FETCH_TIMEOUT_MS,
    policy,
  })
  const resolved = await resolveRemoteDocumentType({
    contentType: fetched.contentType,
    url,
    bytes: fetched.bytes,
  })
  if (resolved.kind === 'unsupported') {
    throw new UnsupportedFormatError(url, fetched.contentType || 'unknown')
  }
  if (resolved.kind === 'html') {
    const html = await readHtmlLink(url, fetched.bytes.toString('utf8'), policy)
    return {
      text: html.text,
      title: html.title,
      mimeType: 'text/html',
      extractorVersion: html.extractorVersion,
      originalSizeBytes: fetched.bytes.length,
    }
  }
  const extracted = await extractText({
    filename: resolved.filename,
    mimeType: resolved.mimeType,
    buffer: fetched.bytes,
  })
  return {
    text: extracted.text,
    mimeType: resolved.mimeType,
    extractorVersion: extracted.extractorVersion,
    originalSizeBytes: fetched.bytes.length,
  }
}

// Get all applications
/** Attach each reference doc's candidate count to a serialized
 * application.
 *
 * The doc rows carry no signal once extraction finishes — the status
 * pill simply disappears — so the UI needs to know how many suggestions
 * each document actually produced. Derived per request from the
 * candidates collection, never stored on the Application: the number
 * changes whenever a candidate is deleted, and a stored copy would be
 * wrong the moment it did.
 *
 * A document that produced nothing is absent from the map and lands as
 * `0`, which the UI renders as "No tests found" — distinct from the
 * field being missing entirely.
 *
 * Also attaches what each document counts as (`effectiveKind`) and who
 * decided it (`kindSource`), resolved by `effectiveDocumentKind` so the
 * screen never re-derives the rule on its own.
 *
 * Shared by both application read routes so the two responses cannot
 * drift; the list route feeds the Applications page, which is where the
 * reference-docs tab actually renders. */
function withReferenceDocDetails(
  appJson: Record<string, unknown>,
  counts: Map<string, number>,
): Record<string, unknown> {
  const docs = appJson.referenceDocs
  if (!Array.isArray(docs)) return appJson
  return {
    ...appJson,
    referenceDocs: docs.map(doc => {
      const row = doc as Record<string, unknown>
      return {
        ...row,
        candidateCount: counts.get(String(row.id)) ?? 0,
        ...referenceDocKindFields(row),
      }
    }),
  }
}

/** What a reference document counts as (`effectiveKind`) and who decided
 * it (`kindSource`), as every reply that carries a document sends them:
 * the app reads, and the upload and link replies. One rule, in
 * `effectiveDocumentKind`, so an add reply and the next read agree. */
function referenceDocKindFields(doc: Record<string, unknown>) {
  const counted = applicationRepo.effectiveDocumentKind(doc)
  return { effectiveKind: counted.kind, kindSource: counted.source }
}

router.get('/', async (req, res) => {
  try {
    const apps = await applicationRepo.listByWorkspace(String(req.workspaceId))
    // Enrich each app with its active candidate-test count so the
    // Applications page's "Candidate tests" tab can render a count
    // badge alongside the existing "Variants" and "Reference docs"
    // tab badges. Active-only matches the CandidatesSection's default
    // status filter — the count therefore answers "how many will the
    // user see by default when they click the tab?" rather than the
    // less-actionable "how many exist including archived". Per-app
    // `countDocuments({applicationId, active: true})` on an indexed
    // path is cheap; running them in parallel adds one synchronous
    // round-trip per app (effectively one wall-clock round-trip for
    // any reasonable workspace size). The repo helper already exists
    // — `countForApplication` was created with a docstring
    // explicitly anticipating this tab badge.
    const counts = await Promise.all(
      apps.map(a => countCandidatesForApplication(a._id)),
    )
    // Per-reference-doc counts. ONE aggregation for the whole
    // page, keyed by (application, doc) — not one per app: this is a
    // hot page-load endpoint and a per-app call would have scaled the
    // round trips with the workspace's application count.
    const docCounts = await countCandidatesByReferenceDoc(apps.map(a => a._id))
    // `.toJSON()` is the same serialization `res.json(apps)` invoked
    // via JSON.stringify; calling it explicitly here lets us spread
    // the plain object and append the count without losing whatever
    // shape transformations Mongoose's toJSON would apply.
    const enriched = apps.map((a, i) => ({
      ...withReferenceDocDetails(a.toJSON(), docCounts.get(a._id) ?? new Map()),
      candidateTestCount: counts[i],
    }))
    res.json(enriched)
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch applications' })
  }
})

// Get single application
router.get('/:id', async (req, res) => {
  try {
    const app = await applicationRepo.findOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
    )
    if (!app) {
      return res.status(404).json({ error: 'Application not found' })
    }
    // Same enrichment as the list endpoint above — keep the single-
    // app response shape consistent so a consumer that swaps between
    // the two endpoints doesn't have to special-case the field's
    // absence. Single count = single round-trip; negligible cost.
    // `.toJSON()` matches what `res.json(app)` would have produced
    // via JSON.stringify; explicit here so we can spread.
    const candidateTestCount = await countCandidatesForApplication(app._id)
    const docCounts = await countCandidatesByReferenceDoc([app._id])
    res.json({
      ...withReferenceDocDetails(app.toJSON(), docCounts.get(app._id) ?? new Map()),
      candidateTestCount,
    })
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch application' })
  }
})

// Create application
router.post('/', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    // ── Plan capacity — application-create seam. ──
    // `requireWorkspaceMember` upstream already resolved and injected
    // `req.org` (the owning org of `req.workspace`); a workspace whose
    // org is missing or deleted never reaches this handler — the
    // upstream gate would have returned 403/410. So we use the
    // resolved orgId directly without a second DB round-trip. Distinct
    // from `admitRun`'s run-admission seam: apps are created
    // independently of runs and consume no agent cost, so this guard
    // tests `maxApplications` only.
    const workspaceId = String(req.workspaceId)
    const orgId = String(req.org!._id)
    try {
      await entitlement().requireCapacity(orgId, { kind: 'application-create' })
    } catch (planErr) {
      if (planErr instanceof PlanError) {
        return res.status(planErr.status).json({
          error: planErr.message,
          code: planErr.code,
          upgradeHint: planErr.upgradeHint,
          detail: planErr.detail,
        })
      }
      throw planErr
    }

    // No app holds a GitHub token of its own any more: failed-test issues
    // sign in through the workspace's GitHub Issues connection.
    if (applicationRepo.firstNonFieldKey(req.body)) {
      return res.status(400).json({ error: applicationRepo.NON_FIELD_KEY_MESSAGE })
    }
    const fields = withoutKey(req.body, 'issueTracking')
    const pickRefusal = await checkFailedTestRepositoryPick(fields, workspaceId)
    if (pickRefusal) return res.status(400).json({ error: pickRefusal })
    const app = await applicationRepo.create({
      ...(fields as Omit<applicationRepo.CreateApplicationInput, 'workspaceId'>),
      workspaceId,
    })
    // Initialize the per-app git repo synchronously.
    // Lazy fallback in checkoutWorktree handles existing apps; this
    // is the eager path for new ones. A repo-init failure must not
    // block app creation — the lazy path will retry on first run.
    try {
      await initOnAppCreate(app)
    } catch (repoErr) {
      console.error(`[applications] initOnAppCreate failed for ${app._id}:`, repoErr)
    }
    res.status(201).json(app)
  } catch (error) {
    res.status(500).json({ error: 'Failed to create application' })
  }
})

/** Check the failed-test repository in an app create or update body, if it
 * has one: a repository the workspace's GitHub Issues connection can see,
 * or empty for none (stored as null). Returns a plain refusal, or null when
 * the body may be saved. */
async function checkFailedTestRepositoryPick(body: Record<string, unknown>, workspaceId: string): Promise<string | null> {
  if (!('failedTestRepositoryId' in body)) return null
  const pick = body.failedTestRepositoryId
  if (pick === null || pick === '') {
    body.failedTestRepositoryId = null
    return null
  }
  if (typeof pick !== 'string') return 'Pick a repository from the list.'
  return issueBinding.checkFailedTestRepository(workspaceId, pick)
}

/** Shallow copy without one key. Used when the allowed-kinds field has
 * to be `$unset` rather than `$set`: the rest of the patch still needs
 * to apply, but the field itself must not appear in `$set` alongside
 * its own `$unset` — Mongo rejects updating the same path twice in one
 * document. */
function withoutKey(body: unknown, key: string): Record<string, unknown> {
  if (typeof body !== 'object' || body === null) return {}
  const { [key]: _dropped, ...rest } = body as Record<string, unknown>
  return rest
}

/** Validate the per-document `proposerIntents` on a PATCH
 * `/:id/reference-docs/:docId`. The choice moved off the
 * application onto each document, so this replaces the old app-level
 * `parseProposerIntents` / `proposerIntentsChanged`.
 *
 *   • `clear`   — `proposerIntents: null`; drop the override so the
 *                 document reverts to the product default (Positive).
 *   • `value`   — a non-empty, de-duplicated array of valid kinds, stored
 *                 verbatim. All three IS a real "every kind" override,
 *                 distinct from the default, so it is NOT collapsed to
 *                 absence the way the old app-level control was.
 *   • `invalid` — the caller gets a plain message; nothing is written.
 *
 * An empty array is refused: a document that suggests nothing has no use
 * (delete it instead). */
type DocIntentsPatch =
  | { kind: 'clear' }
  | { kind: 'value'; value: TestIntent[] }
  | { kind: 'invalid'; error: string }

export function parseReferenceDocIntents(body: unknown): DocIntentsPatch {
  if (typeof body !== 'object' || body === null || !('proposerIntents' in body)) {
    return { kind: 'invalid', error: 'Include the kinds of tests to suggest.' }
  }
  const raw = (body as { proposerIntents: unknown }).proposerIntents
  if (raw === null) return { kind: 'clear' }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { kind: 'invalid', error: 'Pick at least one kind of test to suggest.' }
  }
  const unknown = raw.filter(v => !VALID_INTENTS.has(v as CandidateTestIntent))
  if (unknown.length > 0) {
    return {
      kind: 'invalid',
      error: `Unrecognized kind of test: ${unknown.map(String).join(', ')}.`,
    }
  }
  return { kind: 'value', value: [...new Set(raw as TestIntent[])] }
}

/** Validate what the document counts as on a PATCH
 * `/:id/reference-docs/:docId`. One of the three kinds, or a plain
 * message the user can act on. There is no "clear": once a person has
 * said what a document is, the suggestion no longer decides it. */
export function parseReferenceDocKind(
  raw: unknown,
): { kind: 'value'; value: applicationRepo.DocumentKind } | { kind: 'invalid'; error: string } {
  if (applicationRepo.isDocumentKind(raw)) return { kind: 'value', value: raw }
  return { kind: 'invalid', error: 'Pick Requirements, Defects or Reference.' }
}

// Update application
router.put('/:id', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    // Note: the `templates` array validation block was removed.
    // Generation templates are now first-class RunTemplate documents
    // in the `runtemplates` collection, not embedded on Application.
    // The `templates` field no longer exists on Application at all.
    // The allowed-kinds control moved off the application onto each
    // document — see PATCH /:id/reference-docs/:docId.
    // No app holds a GitHub token of its own any more: failed-test issues
    // sign in through the workspace's GitHub Issues connection.
    if (applicationRepo.firstNonFieldKey(req.body)) {
      return res.status(400).json({ error: applicationRepo.NON_FIELD_KEY_MESSAGE })
    }
    const patch = withoutKey(req.body, 'issueTracking')
    const pickRefusal = await checkFailedTestRepositoryPick(patch, String(req.workspaceId))
    if (pickRefusal) return res.status(400).json({ error: pickRefusal })
    const app = await applicationRepo.updateOneByIdInWorkspace(
      String(req.params.id),
      String(req.workspaceId),
      patch,
    )
    if (!app) {
      return res.status(404).json({ error: 'Application not found' })
    }
    res.json(app)
  } catch (error) {
    // Surface the actual error so callers can diagnose schema/validation
    // failures instead of getting an opaque "Failed to update".
    const msg = error instanceof Error ? error.message : String(error)
    console.error('PUT /applications/%s failed:', req.params.id, error)
    const status = (error as { name?: string })?.name === 'ValidationError' ? 400 : 500
    res.status(status).json({ error: `Failed to update application: ${msg}` })
  }
})

// Delete application
router.delete('/:id', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    const appId = String(req.params.id)
    const app = await applicationRepo.deleteOneByIdInWorkspace(
      appId,
      String(req.workspaceId),
    )
    if (!app) {
      return res.status(404).json({ error: 'Application not found' })
    }
    // Cascade derived state. Candidate tests live in their own
    // collection scoped by applicationId; the app delete above
    // doesn't touch them. Fire after the app delete
    // succeeds (the workspaceId scoping on the candidate collection
    // covers the workspace-cascade case generically — this branch
    // is for app-level deletes within a still-active workspace).
    // Failure here is logged but doesn't roll back the app delete
    // (which is already committed); a stale candidate row pointing
    // at a deleted applicationId is operationally harmless and a
    // future cleanup pass can mop it up.
    try {
      await cascadeApplicationDelete(appId)
    } catch (cascadeErr) {
      console.warn(
        '[applications] candidate cascade failed after deleting application %s:', appId,
        cascadeErr,
      )
    }
    // Slack channel routing rules referencing this app no longer
    // apply once the app is gone — drop them so the matrix UI doesn't
    // surface ghost rows pointing at a deleted application. Same
    // failure-isolation pattern: log + continue rather than rolling
    // back the (already committed) app delete.
    try {
      await slackChannelRoutingRules.cascadeApplicationDelete(appId)
    } catch (cascadeErr) {
      console.warn(
        '[applications] slack routing rule cascade failed after deleting application %s:', appId,
        cascadeErr,
      )
    }
    // The saved files of the app's documents of existing tests. Same
    // posture: logged, never rolling back the app delete.
    try {
      await deleteReferenceDocFilesForApplication(appId)
    } catch (cascadeErr) {
      console.error('[applications] saved-file cascade failed after deleting application %s:', appId, cascadeErr)
    }
    // RunTemplate cascade: hard-delete generation + resume
    // templates bound to this application. Replay templates are variant-
    // bound (not application-bound) and are handled by the variant-delete
    // cascade path; application delete leaves them in place.
    try {
      await runTemplateRepo.cascadeApplicationDelete(appId)
    } catch (cascadeErr) {
      console.warn(
        '[applications] RunTemplate cascade failed after deleting application %s:', appId,
        cascadeErr,
      )
    }
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete application' })
  }
})

// ── Reference Documents ───────────────────────────────────────
//
// Upload extracts text server-side and persists it inline on the
// Application document. The original binary isn't retained — only
// the extracted text feeds the planner prompt. Per-file 5MB cap is
// enforced by multer (rejects oversized uploads before they buffer);
// per-app 500KB aggregate cap on extracted text is enforced after
// extraction (the post-extraction text length is what shows up in
// the planner prompt's token budget).

/** Wraps the multer middleware so its errors (LIMIT_FILE_SIZE,
 * unexpected fields, etc.) are translated to a 400 JSON response
 * INSIDE this route's middleware chain. Without this wrapper, multer
 * errors propagate to Express's default error handler — which has no
 * handler registered for `MulterError` and returns a generic
 * 500/HTML response, defeating the client-facing error contract. */
function uploadWithErrorMapping(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction): void {
  referenceDocUpload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      res.status(400).json({
        error: err.code,
        message: err.code === 'LIMIT_FILE_SIZE'
          ? `File exceeds the ${REFERENCE_DOC_FILE_BYTE_CAP}-byte per-file cap.`
          : err.message,
      })
      return
    }
    if (err) {
      // Non-multer error (shouldn't happen for memoryStorage but
      // defense-in-depth). Surface as 500 with the message.
      res.status(500).json({
        error: 'Upload failed',
        message: err instanceof Error ? err.message : String(err),
      })
      return
    }
    next()
  })
}

router.post(
  '/:id/reference-docs',
  requireWorkspacePermission('applications.write'),
  // multer middleware (wrapped) parses the multipart body and
  // surfaces the file at `req.file`. Field name 'file' matches the
  // convention used by the frontend's FormData append.
  uploadWithErrorMapping,
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const userId = req.user?.id
      if (!userId) {
        // requireWorkspacePermission upstream guarantees a session;
        // this is defense-in-depth in case the middleware chain
        // changes later.
        return res.status(401).json({ error: 'Authentication required' })
      }
      if (!req.file) {
        return res.status(400).json({
          error: 'No file uploaded',
          message: 'Send the file as multipart/form-data with field name "file".',
        })
      }

      // Extract text. The primitive throws structured errors for
      // bad input — map each to a 400 with the surfaced reason so
      // the user knows why their upload failed. We do extraction
      // BEFORE checking app existence because (a) extraction is the
      // expensive step, and we want a tight error response on bad
      // input regardless of whether the app exists, and (b) the
      // atomic push below disambiguates "app not found" from
      // "cap exceeded" in one Mongo round-trip.
      const filename = sanitizeFilename(req.file.originalname)
      const originalSizeBytes = req.file.size
      let extracted
      try {
        extracted = await extractText({
          filename,
          mimeType: req.file.mimetype,
          buffer: req.file.buffer,
        })
      } catch (err) {
        // Structured user-facing errors from the extractor all map to
        // 400 with the error's `code` + `message` surfaced verbatim.
        // `EncryptedPdfError` and `PdfTooManyPagesError`, and
        // their spreadsheet counterparts, join the existing
        // `UnsupportedFormatError` / `EmptyExtractionError` pair in this
        // category — they're each a user-actionable input problem, not
        // an internal failure.
        if (
          err instanceof UnsupportedFormatError ||
          err instanceof EmptyExtractionError ||
          err instanceof EncryptedPdfError ||
          err instanceof PdfTooManyPagesError ||
          err instanceof EncryptedSpreadsheetError ||
          err instanceof SpreadsheetTooLargeError
        ) {
          return res.status(400).json({ error: err.code, message: err.message })
        }
        // Genuine internal failure (mammoth crash on a malformed
        // .docx, pdfjs crash on a malformed .pdf, etc.). Surface as
        // 500 with the underlying message.
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[applications] reference-doc extraction failed for %s:', filename, err)
        return res.status(500).json({ error: 'Extraction failed', message: msg })
      }

      // Build the doc + push atomically. The repo's `pushReferenceDoc`
      // folds the aggregate-text-size cap check into the update's
      // filter via `$expr`, so concurrent uploads cannot both
      // succeed in a way that exceeds the cap (a read-modify-write
      // would let two parallel uploads both pass the precheck against
      // the same pre-state, then both write, breaking the cap).
      const newSizeBytes = Buffer.byteLength(extracted.text, 'utf8')
      const doc = {
        id: randomUUID(),
        filename,
        text: extracted.text,
        mimeType: req.file.mimetype,
        sizeBytes: newSizeBytes,
        originalSizeBytes,
        contentHash: createHash('sha256').update(extracted.text, 'utf8').digest('hex'),
        extractorVersion: extracted.extractorVersion,
        uploadedAt: new Date(),
        uploadedBy: userId,
        // User-uploaded — the only provenance this route emits. A
        // future system-supplied reference docs path (platform-
        // shipped glossaries, etc.) would pass `'system'` from its
        // own enqueue site and the consumers branching on this
        // field would hide delete/edit affordances accordingly.
        source: 'user' as const,
      }
      const result = await applicationRepo.pushReferenceDoc(
        appId,
        workspaceId,
        doc,
        REFERENCE_DOC_TEXT_TOTAL_CAP,
        REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP,
      )
      if (result.kind === 'not-found') {
        return res.status(404).json({ error: 'Application not found' })
      }
      if (result.kind === 'file-cap-exceeded') {
        // User-visible cap (the empty-state hint surfaces "25 MB
        // total per app" + the populated footer shows "X MB of
        // 25 MB"). Error message uses the same MB framing for
        // continuity.
        const existingMB = (result.existingTotalOriginalBytes / (1024 * 1024)).toFixed(1)
        const incomingMB = (originalSizeBytes / (1024 * 1024)).toFixed(1)
        const capMB = (REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP / (1024 * 1024)).toFixed(0)
        return res.status(400).json({
          error: 'Total file-size cap exceeded',
          message:
            `This app already has ${existingMB} MB of uploaded files; the new ` +
            `file would add ${incomingMB} MB, exceeding the ${capMB} MB cap. ` +
            `Remove an existing reference document to make room.`,
        })
      }
      if (result.kind === 'text-cap-exceeded') {
        // Secondary safety cap on extracted-text length (planner
        // token-budget bound). Less user-intuitive than the file
        // cap above; raw-bytes framing preserved here so the user
        // sees the binding constraint accurately.
        return res.status(400).json({
          error: 'Total extracted-text cap exceeded',
          message:
            `This app already has ${result.existingTotalBytes} bytes of extracted text; ` +
            `the new file would add ${newSizeBytes}, exceeding the ` +
            `${REFERENCE_DOC_TEXT_TOTAL_CAP}-byte cap. Remove an existing reference ` +
            `document to make room.`,
        })
      }
      // Return just the new doc's metadata (not the text — the
      // payload could be hundreds of KB). The text is available
      // via GET /applications/:id if the client wants the canonical
      // view.
      // Enqueue the candidate-proposer job for this new ref doc.
      // Fire-and-forget — the enqueue function
      // doesn't throw on failure (logs internally) and the upload
      // response should reflect upload success regardless of
      // proposer status. The proposer's status updates flow through
      // the doc's `extractionStatus` field; the client polls /
      // re-fetches to see it move from `'pending'` → `'extracting'`
      // → `'done'`.
      void enqueueProposerForReferenceDoc({
        workspaceId,
        applicationId: appId,
        referenceDocId: doc.id,
        // Attribute the proposal to the uploading user (same id
        // stamped as `uploadedBy` above) so its LLM spend is per-user.
        triggeredByUserId: userId,
      })

      res.status(201).json({
        id: doc.id,
        filename: doc.filename,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        originalSizeBytes: doc.originalSizeBytes,
        contentHash: doc.contentHash,
        extractorVersion: doc.extractorVersion,
        uploadedAt: doc.uploadedAt,
        uploadedBy: doc.uploadedBy,
        source: doc.source,
        // Initial extraction status surfaced in the response so the
        // UI can render `'pending'` immediately rather than waiting
        // on a re-fetch. The enqueue call above sets this before
        // queueing the outbox row.
        extractionStatus: 'pending' as const,
        ...referenceDocKindFields(doc),
      })
    } catch (error) {
      console.error('POST /applications/%s/reference-docs failed:', req.params.id, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: 'Failed to upload reference document', message: msg })
    }
  },
)

// ── Existing Playwright tests as a source ────────────────────────

/** Take one suite zip in memory, with the zip limits Import Tests uses,
 * refusing a larger one before it is all read. Its own limit rather than
 * the reference-doc upload's 5 MB, which most suites exceed. */
function suiteUpload(req: Parameters<typeof uploadWithErrorMapping>[0], res: Response, next: () => void): void {
  const { maxPackedBytes } = importLimits()
  multer({ storage: multer.memoryStorage(), limits: { fileSize: maxPackedBytes, files: 1 } }).single('file')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: 'tooLarge',
        message: `This zip is larger than ${Math.round(maxPackedBytes / (1024 * 1024))} MB, more than this install takes. Leave out what the tests don't need, such as node_modules, and zip it again.`,
      })
      return
    }
    if (err) {
      res.status(400).json({ error: 'badUpload', message: 'Send the zip as one file.' })
      return
    }
    next()
  })
}

/** A zip request that got no turn in time, in this route's error shape. */
const answerSuiteBusy = (res: Response, message: string) => { res.json({ error: 'busy', message }) }

/** Answer a refused suite in its own plain words. */
function answerExistingTestsRefused(res: Response, err: ExistingTestsRefused): void {
  res.status(err.code === 'notFound' ? 404 : err.code === 'tooLarge' ? 413 : 400).json({ error: err.code, message: err.message })
}

router.post(
  '/:id/reference-docs/existing-tests/preview',
  requireWorkspacePermission('applications.write'),
  withZipTurn(suiteUpload,
  async (req, res) => {
    try {
      const app = await applicationRepo.findOneByIdInWorkspace(String(req.params.id), String(req.workspaceId))
      if (!app) return res.status(404).json({ error: 'notFound', message: 'Application not found' })
      if (!req.file) return res.status(400).json({ error: 'badUpload', message: 'Choose a zip of your Playwright tests.' })
      res.json(await previewExistingTests(new Uint8Array(req.file.buffer)))
    } catch (error) {
      if (error instanceof ExistingTestsRefused) return answerExistingTestsRefused(res, error)
      console.error('POST /applications/%s/reference-docs/existing-tests/preview failed:', req.params.id, error)
      res.status(500).json({ error: 'failed', message: "Couldn't read the zip. Try again." })
    }
  }, answerSuiteBusy),
)

router.post(
  '/:id/reference-docs/existing-tests',
  requireWorkspacePermission('applications.write'),
  withZipTurn(suiteUpload,
  async (req, res) => {
    try {
      const userId = req.user?.id
      if (!userId) return res.status(401).json({ error: 'Authentication required' })
      if (!req.file) return res.status(400).json({ error: 'badUpload', message: 'Choose a zip of your Playwright tests.' })
      const per = String(req.body?.proposePer ?? '')
      if (!(PROPOSE_PER as readonly string[]).includes(per)) {
        return res.status(400).json({ error: 'badChoice', message: 'Choose whether each test or each test file becomes a proposed test.' })
      }
      const { doc } = await addExistingTests({
        workspaceId: String(req.workspaceId),
        applicationId: String(req.params.id),
        userId,
        zip: new Uint8Array(req.file.buffer),
        fileName: sanitizeFilename(req.file.originalname),
        proposePer: per as ProposePer,
      })
      const { text: _text, ...meta } = doc
      res.status(201).json({ ...meta, extractionStatus: 'pending' as const, ...referenceDocKindFields(doc as unknown as Record<string, unknown>) })
    } catch (error) {
      if (error instanceof ExistingTestsRefused) return answerExistingTestsRefused(res, error)
      console.error('POST /applications/%s/reference-docs/existing-tests failed:', req.params.id, error)
      res.status(500).json({ error: 'failed', message: "Couldn't add the tests. Try again." })
    }
  }, answerSuiteBusy),
)

router.delete(
  '/:id/reference-docs/:docId',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const docId = String(req.params.docId)
      const workspaceId = String(req.workspaceId)
      // Check the app and the document belong to this workspace FIRST. The
      // cleanup below changes proposed tests, so it must never run for an
      // app id from someone else's workspace.
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      if (!(app.referenceDocs ?? []).some(d => String(d.id) === docId)) {
        return res.status(404).json({ error: 'Reference document not found' })
      }
      // Clean up the document's proposed tests BEFORE removing it, since
      // the cleanup finds them by the document. Unedited, unused ones are
      // deleted; edited ones, and ones a test was built from, are kept and
      // marked as from a deleted document. See `cascadeReferenceDocDelete`.
      //
      // A failed cleanup stops the delete and keeps the document. Removing
      // it anyway left proposed tests pointing at a document that no longer
      // exists, still counted in coverage, with nothing left to retry from.
      // The cleanup is safe to run again, so the user's retry finishes it.
      try {
        await cascadeReferenceDocDelete(appId, docId, workspaceId)
      } catch (cascadeErr) {
        console.error(
          '[applications] proposed-test cleanup failed for app=%s doc=%s; document kept:', appId, docId,
          cascadeErr,
        )
        return res.status(500).json({ error: "Couldn't delete the document. Try again." })
      }
      // Atomic `$pull` via the repo. Read-modify-write would
      // clobber a concurrent upload by overwriting the whole array.
      const result = await applicationRepo.pullReferenceDoc(appId, workspaceId, docId)
      if (result === 'app-not-found') {
        return res.status(404).json({ error: 'Application not found' })
      }
      if (result === 'doc-not-found') {
        return res.status(404).json({ error: 'Reference document not found' })
      }
      // A document of existing tests keeps its suite's files apart. They
      // go with it; a failure here leaves files nothing reads, which the
      // app's own delete still clears.
      try {
        await deleteReferenceDocFiles(docId)
      } catch (filesErr) {
        console.error('[applications] saved-file cleanup failed for app=%s doc=%s:', appId, docId, filesErr)
      }
      res.status(204).end()
    } catch (error) {
      console.error('DELETE /applications/%s/reference-docs/%s failed:', req.params.id, req.params.docId, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: 'Failed to delete reference document', message: msg })
    }
  },
)

// ── Reference-doc links ───────────────────────────────────────
//
// A second way to add a reference doc: paste a URL. The server reads
// the page (or file) ONCE and saves its extracted text — identical
// downstream to an upload, because the whole feature only ever consumes
// `doc.text`. The fetch is SSRF-hardened (see `infrastructure/urlFetch`)
// since it reaches an operator-supplied address server-side. Persistence,
// caps, and proposer-enqueue are the SAME helpers the upload route uses —
// links are an ingest on-ramp, not a parallel pipeline.

router.post(
  '/:id/reference-docs/link',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const userId = req.user?.id
      if (!userId) return res.status(401).json({ error: 'Authentication required' })

      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : ''
      if (!rawUrl) {
        return res.status(400).json({
          error: 'No link provided',
          message: 'Paste a link to a page or file, then click Add.',
        })
      }

      // Validate scheme / credentials, and the install's address rule
      // for what's known without DNS, up front so an obviously-bad link
      // is refused before any network call or the dup lookup.
      // `validateHopUrl` throws a typed error; the per-hop network
      // guards (DNS-resolved addresses, redirects) live in the fetcher,
      // under the same policy.
      let policy: AddressPolicy
      let normalizedUrl: string
      try {
        policy = await linkAddressPolicy()
        validateHopUrl(rawUrl, policy)
        normalizedUrl = normalizeSourceUrl(rawUrl)
      } catch (err) {
        // A refused address gets the same message as a link that
        // couldn't be read, so this early check never says which
        // addresses are internal either.
        const refused = err instanceof SsrfBlockedError || err instanceof InvalidSiteListError
        return res.status(400).json({
          error: refused ? 'Could not read link' : 'Invalid link',
          message: refused
            ? LINK_REFUSED_MESSAGE
            : err instanceof InvalidUrlError
              ? err.message
              : 'That doesn\'t look like a valid web address.',
        })
      }

      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })

      // One saved copy per link. Refuse a re-add and point at
      // the existing doc's Refresh rather than making a second snapshot.
      const existingDoc = await applicationRepo.findReferenceDocBySourceUrl(appId, normalizedUrl)
      if (existingDoc) {
        return res.status(409).json({
          error: 'Link already saved',
          message: 'That link is already saved here. Use Refresh from link to re-read it.',
          docId: existingDoc.id,
        })
      }

      // Fetch + extract. Any failure (bad scheme, SSRF refusal, 404,
      // sign-in wall, timeout, oversize, unsupported/empty) maps to a
      // plain-language 400 — and NO doc is persisted.
      let extracted
      try {
        extracted = await fetchAndExtractLink(rawUrl, policy)
      } catch (err) {
        return res.status(400).json({
          error: 'Could not read link',
          message: linkFailureMessage(err),
        })
      }

      const now = new Date()
      const text = extracted.text
      const newSizeBytes = Buffer.byteLength(text, 'utf8')
      const doc = {
        id: randomUUID(),
        // Display label: the HTML <title> when we have one, else the
        // host + last path segment.
        filename: sanitizeFilename(extracted.title || deriveLinkLabel(rawUrl)),
        text,
        mimeType: extracted.mimeType,
        sizeBytes: newSizeBytes,
        originalSizeBytes: extracted.originalSizeBytes,
        contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
        extractorVersion: extracted.extractorVersion,
        uploadedAt: now,
        uploadedBy: userId,
        source: 'user' as const,
        // Link provenance.
        origin: 'link' as const,
        // Store the operator's ORIGINAL (normalized) URL, never the
        // post-redirect one (Decision 6).
        sourceUrl: normalizedUrl,
        fetchedAt: now,
      }
      const result = await applicationRepo.pushReferenceDoc(
        appId,
        workspaceId,
        doc,
        REFERENCE_DOC_TEXT_TOTAL_CAP,
        REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP,
      )
      if (result.kind === 'not-found') {
        return res.status(404).json({ error: 'Application not found' })
      }
      if (result.kind === 'file-cap-exceeded') {
        const existingMB = (result.existingTotalOriginalBytes / (1024 * 1024)).toFixed(1)
        const capMB = (REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP / (1024 * 1024)).toFixed(0)
        return res.status(400).json({
          error: 'Total file-size cap exceeded',
          message:
            `This app already has ${existingMB} MB of reference docs; this link would ` +
            `push it past the ${capMB} MB cap. Remove a reference doc to make room.`,
        })
      }
      if (result.kind === 'text-cap-exceeded') {
        return res.status(400).json({
          error: 'Total extracted-text cap exceeded',
          message:
            `This app already has ${result.existingTotalBytes} bytes of extracted text; ` +
            `this link would add ${newSizeBytes}, exceeding the ` +
            `${REFERENCE_DOC_TEXT_TOTAL_CAP}-byte cap. Remove a reference doc to make room.`,
        })
      }

      // Kick off the proposer exactly as the upload route does — a link
      // doc flows into candidate proposal identically.
      void enqueueProposerForReferenceDoc({
        workspaceId,
        applicationId: appId,
        referenceDocId: doc.id,
        triggeredByUserId: userId,
      })

      res.status(201).json({
        id: doc.id,
        filename: doc.filename,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
        originalSizeBytes: doc.originalSizeBytes,
        contentHash: doc.contentHash,
        extractorVersion: doc.extractorVersion,
        uploadedAt: doc.uploadedAt,
        uploadedBy: doc.uploadedBy,
        source: doc.source,
        origin: doc.origin,
        sourceUrl: doc.sourceUrl,
        fetchedAt: doc.fetchedAt,
        extractionStatus: 'pending' as const,
        ...referenceDocKindFields(doc),
      })
    } catch (error) {
      console.error('POST /applications/%s/reference-docs/link failed:', req.params.id, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: 'Failed to add link', message: msg })
    }
  },
)

/** POST — Refresh a link doc from its saved `sourceUrl`.
 * Re-reads the current page/file and replaces the saved snapshot +
 * date, and NOTHING else: it does not enqueue the proposer, spends no
 * AI credits, and never touches a generated test. When the refreshed
 * content differs, `suggestionsStale` is set (drives the "content
 * changed — re-propose" nudge); the operator regenerates via the
 * existing per-doc Re-propose action. A failed re-read leaves the prior
 * snapshot exactly as it was. Link docs only. */
router.post(
  '/:id/reference-docs/:docId/refresh',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const docId = String(req.params.docId)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      const doc = (app.referenceDocs ?? []).find(d => d.id === docId)
      if (!doc) return res.status(404).json({ error: 'Reference document not found' })
      if (doc.origin !== 'link' || !doc.sourceUrl) {
        return res.status(400).json({
          error: 'Not a link',
          message: 'Only reference docs added by link can be refreshed.',
        })
      }

      // Re-fetch from the STORED sourceUrl (the operator's original
      // URL), never a remembered redirect target.
      let extracted
      try {
        extracted = await fetchAndExtractLink(doc.sourceUrl, await linkAddressPolicy())
      } catch (err) {
        // Failed re-read → prior snapshot untouched. Surface a
        // plain reason; the doc keeps its last good text + date.
        return res.status(400).json({
          error: 'Could not refresh link',
          message: linkFailureMessage(err),
        })
      }

      const text = extracted.text
      const result = await applicationRepo.updateReferenceDocContent(
        appId,
        workspaceId,
        docId,
        {
          text,
          sizeBytes: Buffer.byteLength(text, 'utf8'),
          originalSizeBytes: extracted.originalSizeBytes,
          mimeType: extracted.mimeType,
          extractorVersion: extracted.extractorVersion,
          contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
          fetchedAt: new Date(),
        },
        REFERENCE_DOC_TEXT_TOTAL_CAP,
        REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP,
      )
      if (result.kind === 'not-found') {
        return res.status(404).json({ error: 'Reference document not found' })
      }
      if (result.kind === 'file-cap-exceeded' || result.kind === 'text-cap-exceeded') {
        return res.status(400).json({
          error: 'Size cap exceeded',
          message:
            'The refreshed link is larger than the space left in this app. Remove a ' +
            'reference doc to make room, then refresh again.',
        })
      }
      // Deliberately NO proposer enqueue here — Refresh updates the
      // saved copy only. Regeneration stays the explicit Re-propose
      // action so a Refresh never surprises the operator with AI spend.
      res.status(200).json({ suggestionsStale: result.suggestionsStale })
    } catch (error) {
      console.error('POST /applications/%s/reference-docs/%s/refresh failed:', req.params.id, req.params.docId, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: 'Failed to refresh link', message: msg })
    }
  },
)

// ── Candidate tests ──────────────────────────────────────────────
//
// CRUD + re-propose surface for `applicationCandidateTests` —
// consumed by the Candidates tab on the Application detail page.
// All paths are app-scoped under `/applications/:id/...` so the
// `requireWorkspacePermission` gate flows through the existing
// middleware chain.

// Derived from the canonical list beside the type rather than spelled
// again here — a route that accepts a value the schema rejects
// is a 500 waiting to happen.
const VALID_INTENTS: ReadonlySet<CandidateTestIntent> = new Set(
  TEST_INTENTS as readonly CandidateTestIntent[],
)
const VALID_TAGS = new Set<string>(CANDIDATE_TEST_TAGS)
const VALID_PRIORITIES = new Set<TestCasePriority>(['P0', 'P1', 'P2', 'P3'])

/** Shared validators used by POST (create) + PATCH (update). The
 * shape is forgiving on the wire (callers may omit any field for
 * partial updates); type checking is strict per field. Returns a
 * sanitized projection or a 400-ready error. */
function validateCandidateBody(
  input: unknown,
  opts: { requireNameAndDescription: boolean },
): { ok: true; value: {
  name?: string
  description?: string
  intent?: CandidateTestIntent | null
  preconditions?: string[] | null
  steps?: CandidateTestStep[] | null
  tags?: CandidateTestTag[]
  priority?: TestCasePriority | null
  active?: true
} } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Body must be an object' }
  }
  const src = input as Record<string, unknown>
  const out: ReturnType<typeof validateCandidateBody> extends infer T
    ? T extends { ok: true; value: infer V } ? V : never : never = {}

  if (src.name !== undefined) {
    if (typeof src.name !== 'string') return { ok: false, error: 'name must be a string' }
    const trimmed = src.name.trim()
    if (trimmed.length === 0) return { ok: false, error: 'name cannot be empty' }
    if (trimmed.length > 200) return { ok: false, error: 'name exceeds 200 chars' }
    out.name = trimmed
  } else if (opts.requireNameAndDescription) {
    return { ok: false, error: 'name is required' }
  }

  if (src.description !== undefined) {
    if (typeof src.description !== 'string') return { ok: false, error: 'description must be a string' }
    const trimmed = src.description.trim()
    if (trimmed.length === 0) return { ok: false, error: 'description cannot be empty' }
    if (trimmed.length > 1000) return { ok: false, error: 'description exceeds 1000 chars' }
    out.description = trimmed
  } else if (opts.requireNameAndDescription) {
    return { ok: false, error: 'description is required' }
  }

  if (src.intent !== undefined) {
    if (src.intent === null) {
      out.intent = null
    } else if (typeof src.intent !== 'string' || !VALID_INTENTS.has(src.intent as CandidateTestIntent)) {
      return { ok: false, error: `intent must be one of: ${[...VALID_INTENTS].join(', ')}` }
    } else {
      out.intent = src.intent as CandidateTestIntent
    }
  }

  if (src.priority !== undefined) {
    // Nullable: an explicit `null` clears the priority back to "not
    // specified". A present value must be one of the four bands.
    if (src.priority === null) {
      out.priority = null
    } else if (typeof src.priority !== 'string' || !VALID_PRIORITIES.has(src.priority as TestCasePriority)) {
      return { ok: false, error: `priority must be one of: ${[...VALID_PRIORITIES].join(', ')}` }
    } else {
      out.priority = src.priority as TestCasePriority
    }
  }

  if (src.preconditions !== undefined) {
    if (src.preconditions === null) {
      out.preconditions = null
    } else if (!Array.isArray(src.preconditions)) {
      return { ok: false, error: 'preconditions must be an array of strings' }
    } else {
      const arr: string[] = []
      for (const p of src.preconditions) {
        if (typeof p !== 'string') return { ok: false, error: 'preconditions entries must be strings' }
        const trimmed = p.trim()
        if (trimmed) arr.push(trimmed)
      }
      out.preconditions = arr
    }
  }

  if (src.steps !== undefined) {
    if (src.steps === null) {
      out.steps = null
    } else if (!Array.isArray(src.steps)) {
      return { ok: false, error: 'steps must be an array' }
    } else {
      const arr: CandidateTestStep[] = []
      for (const [i, s] of src.steps.entries()) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) {
          return { ok: false, error: `steps[${i}] must be an object` }
        }
        const step = s as Record<string, unknown>
        if (step.perform !== undefined && typeof step.perform !== 'string') {
          return { ok: false, error: `steps[${i}].perform must be a string` }
        }
        if (!Array.isArray(step.expect) || step.expect.length === 0) {
          return { ok: false, error: `steps[${i}].expect must be a non-empty array` }
        }
        const expects: CandidateTestStep['expect'] = []
        for (const [j, e] of step.expect.entries()) {
          if (!e || typeof e !== 'object' || Array.isArray(e)) {
            return { ok: false, error: `steps[${i}].expect[${j}] must be an object` }
          }
          const ex = e as Record<string, unknown>
          if (ex.kind !== 'freeform') {
            return { ok: false, error: `steps[${i}].expect[${j}].kind must be 'freeform'` }
          }
          if (typeof ex.description !== 'string' || !ex.description.trim()) {
            return { ok: false, error: `steps[${i}].expect[${j}].description must be a non-empty string` }
          }
          expects.push({ kind: 'freeform', description: ex.description.trim() })
        }
        const stepOut: CandidateTestStep = { expect: expects }
        if (step.perform) stepOut.perform = (step.perform as string).trim() || undefined
        arr.push(stepOut)
      }
      out.steps = arr
    }
  }

  if (src.tags !== undefined) {
    if (!Array.isArray(src.tags)) return { ok: false, error: 'tags must be an array' }
    const tags: CandidateTestTag[] = []
    for (const t of src.tags) {
      if (typeof t !== 'string' || !VALID_TAGS.has(t)) {
        return { ok: false, error: `tags must be from: ${[...VALID_TAGS].join(', ')}` }
      }
      tags.push(t as CandidateTestTag)
    }
    out.tags = tags
  }

  // Restore only. Archiving is the DELETE route's job, so `false` is
  // refused rather than becoming a second way to archive.
  if (src.active !== undefined) {
    if (src.active !== true) return { ok: false, error: 'active can only be set to true (restore)' }
    out.active = true
  }

  return { ok: true, value: out }
}

/** GET — list candidates for an Application. Defaults to active-
 * only + sorted newest-first; pass `?includeInactive=true` to
 * surface archived rows for the Candidates UI's "Archived"
 * filter. */
router.get('/:id/candidates', async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    // Workspace scope check via the application doc — same
    // pattern the ref-doc routes use. A candidate's app can only
    // be a workspace-scoped Application, so verifying the app
    // belongs to the caller's workspace is sufficient.
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const includeInactive = req.query.includeInactive === 'true'
    const candidates = await listCandidatesForApplication(appId, { includeInactive })
    res.json(candidates)
  } catch (error) {
    console.error('GET /applications/%s/candidates failed:', req.params.id, error)
    res.status(500).json({ error: 'Failed to load tests' })
  }
})

/** Per-(app, variant) status of every active suggestion, for the Proposed
 * tab: the row badges, the Status filter, the summary line and the tab
 * badge. The tab's coverage bar is not here: it reads the one coverage
 * route below, like every other coverage number.
 *
 * The statuses (proposed / planned / scripted / ready), the counts, the
 * linked tests and the uncounted tests all come from `getCandidateCoverage`,
 * the same calculation the coverage route uses. This route only reshapes
 * that result into the maps the tab consumes and adds the pre-run
 * "already covered by" lookup below, which is a picker hint and not part
 * of coverage.
 *
 * One suggestion can have several linked tests, and that is ordinary: a
 * planner re-run can write a variation of the same idea, and the dedup
 * judge already suppresses the ones judged to be the same test. The status
 * reflects the best evidence across all of them, and the detail card lists
 * them all. (An earlier version claimed multiple links over-charge
 * customers; that was wrong and is recorded here so it is not reinstated.) */
router.get('/:id/candidates/scripted-status', async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    const variantId = typeof req.query.variantId === 'string' ? req.query.variantId : ''
    if (!variantId) {
      return res.status(400).json({ error: 'variantId query parameter is required' })
    }
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })

    // Variant-ownership defense. Without this gate a caller could pass a
    // variantId from another application or workspace and get back a
    // legitimate-looking all-proposed response. Verify the variant exists
    // in this workspace AND belongs to this application first.
    const variant = await variantRepo.findOneByIdInWorkspace(variantId, workspaceId)
    if (!variant || variant.applicationId !== appId) {
      return res.status(404).json({ error: 'Variant not found for this application' })
    }

    const coverage = await getCandidateCoverage({ workspaceId, applicationId: appId, variantId })
    const byCandidate: Record<string, CandidateCoverageStatus> = {}
    const linksByCandidate: Record<string, CandidateCoverageLink[]> = {}
    for (const row of coverage.byCandidate) {
      byCandidate[row.candidateTestId] = row.status
      if (row.links.length > 0) linksByCandidate[row.candidateTestId] = row.links
    }

    // Pre-run hint: for each PROPOSED suggestion, the nearest existing test
    // in this variant scoring at or above the duplicate threshold (cosine on
    // the already-stored vectors, no embed call). Shown as the amber
    // "already covered by X" badge in the picker so a run is not started
    // only to be deduplicated. Same threshold the run-time gate uses
    // (`resolveSemanticDedupThreshold`), so the two cannot disagree. Only
    // proposed suggestions are pickable, so the scan skips the rest, and a
    // proposed one has no linked tests to exclude.
    const coverageByCandidate: Record<string, { name: string; score: number }> = {}
    const proposedIds = new Set(
      coverage.byCandidate.filter(r => r.status === 'proposed').map(r => r.candidateTestId),
    )
    if (resolveSemanticDedupEnabled() && proposedIds.size > 0) {
      // Variant ownership was verified above, so the variant scope alone
      // keeps this read inside the app and workspace.
      const existingForCoverage = await testCaseRepo.findForSemanticDedup(variantId)
      const threshold = resolveSemanticDedupThreshold()
      const vectors = await listActiveVectorsForApp(workspaceId, appId)
      for (const cand of vectors) {
        if (!proposedIds.has(cand._id)) continue
        const match = topCoverageMatch({
          vector: cand.vector,
          embeddingModel: cand.embeddingModel,
          embeddingDimensions: cand.embeddingDimensions,
          existingCases: existingForCoverage,
          threshold,
        })
        if (match) coverageByCandidate[cand._id] = match
      }
    }

    res.json({
      variantId,
      byCandidate,
      linksByCandidate,
      coverageByCandidate,
      summary: coverage.summary,
      uncountedTestIds: coverage.uncountedTestIds,
    })
  } catch (error) {
    console.error('GET /applications/%s/candidates/scripted-status failed:', req.params.id, error)
    res.status(500).json({ error: 'Failed to compute scripted status' })
  }
})

/** Every coverage number for one (app, variant): requirement coverage and
 * defect coverage with their gap rows, and the proposed-test totals. The
 * dashboard cards, the gap lists and the Proposed tab's coverage bar all
 * read this, so they cannot disagree. Worked out fresh on every call; see
 * `application/testReporting/coverage/index.ts`.
 *
 * Tenancy: the parent mount enforces workspace membership, and
 * `testCases.read` (every workspace role) gates the read. The variant is
 * checked against the app, so a variant id from another app or workspace
 * gets a 404 rather than empty numbers against this app's total. */
router.get('/:id/coverage', requireWorkspacePermission('testCases.read'), async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    const variantId = typeof req.query.variantId === 'string' ? req.query.variantId : ''
    if (!variantId) return res.status(400).json({ error: 'variantId query parameter is required' })

    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const variant = await variantRepo.findOneByIdInWorkspace(variantId, workspaceId)
    if (!variant || variant.applicationId !== appId) {
      return res.status(404).json({ error: 'Variant not found for this application' })
    }

    return res.json(await getVariantCoverage({ workspaceId, applicationId: appId, variantId }))
  } catch (error) {
    console.error('GET /applications/%s/coverage failed:', req.params.id, error)
    const msg = error instanceof Error ? error.message : String(error)
    return res.status(500).json({ error: 'Failed to work out test coverage', message: msg })
  }
})

/** The passphrase in a download request's body, or null when there is
 * none or it is too short. Read from the body, never the address, so it
 * stays out of server logs and browser history; never logged. */
function passphraseFrom(body: unknown): string | null {
  const value = (body as { passphrase?: unknown } | undefined)?.passphrase
  return typeof value === 'string' && value.length >= MIN_PASSPHRASE_LENGTH ? value : null
}

const PASSPHRASE_REFUSED = `Use a passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters.`

/** A name for a download's file: lowercase words joined by hyphens. */
function downloadName(...parts: string[]): string {
  return parts.map((p) => testCaseFileBase(p)).filter((p) => p && p !== 'unnamed').join('-') || 'export'
}

/** Send a locked zip, resolving once its last byte is sent. It rejects
 * when the zip fails partway or the download is stopped, and tears the
 * socket down, so the client sees a cut-off body rather than a hung
 * request. Each export's audit row waits for it, so the row says whether
 * the whole file was sent, not only that one was started. */
async function sendZip(res: Response, zip: Readable, filename: string): Promise<void> {
  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  await pipeline(zip, res)
}

/** Download the app's mirror git repo: every test file and script
 * with full history, and `export.json`, locked with the passphrase in the
 * body. It has no screen; the API offers it. It holds no fresh Test
 * Data or logins: those come only with Export Tests.
 *
 * Rights: Testers and Admins, the same as Export Tests. `testData.write`
 * and `credentials.readPlaintext`, which Reviewers lack, since history can
 * hold values that were secret later. The parent mount enforces workspace
 * membership.
 *
 * The archive is the git-tracked tree + `.git` (see `createRepoArchive`),
 * so run artifacts under `runs/` / `.worktrees/` never leak. Streamed,
 * never buffered. Every download is audited. */
router.post(
  '/:id/repo.zip',
  requireWorkspacePermission('testData.write'),
  requireWorkspacePermission('credentials.readPlaintext'),
  async (req, res) => {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    const passphrase = passphraseFrom(req.body)
    if (!passphrase) return res.status(400).json({ error: 'Passphrase too short', message: PASSPHRASE_REFUSED })
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })

    const slug = await resolveSlug(app)
    const label = `POST /applications/${appId}/repo.zip`
    // Set once bytes may have gone out: from then on the status can't change.
    let sending = false
    try {
      await auditedAction(
        {
          action: AUDIT_ACTIONS.testCases.exported,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id ? String(req.org._id) : undefined,
          targetType: AUDIT_TARGET_TYPES.application,
          targetId: appId,
          meta: { applicationId: appId, kind: 'application' },
        },
        async () => {
          const zip = await createRepoArchive(app, {
            orgId: String(req.org!._id),
            passphrase,
            manifest: {
              application: { id: appId, name: app.name },
              exportedAt: new Date().toISOString(),
              ottotesterVersion: ottotesterVersion(),
            },
          })
          sending = true
          await sendZip(res, zip, `${slug}-repo.zip`)
        },
      )
    } catch (err) {
      if (sending) {
        console.error('%s zip stream error:', label, err)
        return
      }
      if (err instanceof RepoNotReadyError) {
        return res.status(409).json({
          error: 'Repository not ready',
          message:
            'This application has no test repository to download yet. Add or generate a test first.',
        })
      }
      console.error('%s failed to build archive:', label, err)
      return res.status(500).json({ error: 'Failed to build repository archive' })
    }
  },
)

/** Export Tests: ONE variant's tests, scripts and write-ups at the version
 * saved for this export, its Test Data read now and its logins
 * (`logins.yaml`), secrets included, its suites (`suites.yaml`) and
 * `export.json`, with no git
 * history. Locked with the passphrase in the body. Audited once
 * the whole zip is sent, or as failed when it isn't.
 *
 * Rights: Testers and Admins (`testData.write` and
 * `credentials.readPlaintext`); a Reviewer is refused, as the button they
 * see is grayed out. A variant from another application is a 404; a
 * variant with nothing in the repo yet, or something the export holds that
 * can't be read, is a 409 sent before any byte streams. Every export is
 * audited. */
router.post(
  '/:id/variants/:variantId/tests.zip',
  requireWorkspacePermission('testData.write'),
  requireWorkspacePermission('credentials.readPlaintext'),
  async (req, res) => {
    const appId = String(req.params.id)
    const variantId = String(req.params.variantId)
    const workspaceId = String(req.workspaceId)
    const passphrase = passphraseFrom(req.body)
    if (!passphrase) return res.status(400).json({ error: 'Passphrase too short', message: PASSPHRASE_REFUSED })
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })

    // Variant-ownership check: a variant from another application or
    // workspace must not reach the archive builder.
    const variant = await variantRepo.findOneByIdInWorkspace(variantId, workspaceId).catch(() => null)
    if (!variant || variant.applicationId !== appId) {
      return res.status(404).json({ error: 'Variant not found for this application' })
    }

    const label = `POST /applications/${appId}/variants/${variantId}/tests.zip`
    // Set once bytes may have gone out: from then on the status can't change.
    let sending = false
    try {
      await auditedAction(
        {
          action: AUDIT_ACTIONS.testCases.exported,
          actorUserId: req.user!.id,
          actorOrgId: req.org?._id ? String(req.org._id) : undefined,
          targetType: AUDIT_TARGET_TYPES.variant,
          targetId: variantId,
          meta: { applicationId: appId, variantId, kind: 'variant' },
        },
        async () => {
          const zip = await createRepoArchive(app, {
            variantId,
            orgId: String(req.org!._id),
            passphrase,
            manifest: {
              application: { id: appId, name: app.name },
              variant: { id: variantId, name: variant.name, address: variant.baseUrl },
              exportedAt: new Date().toISOString(),
              ottotesterVersion: ottotesterVersion(),
            },
          })
          sending = true
          await sendZip(res, zip, `${downloadName(app.name, variant.name)}-tests.zip`)
        },
      )
    } catch (err) {
      if (sending) {
        console.error('%s zip stream error:', label, err)
        return
      }
      if (err instanceof RepoNotReadyError || err instanceof NothingToExportError) {
        return res.status(409).json({
          error: 'Nothing to export',
          message: 'This variant has no tests to export yet. Add or generate a test first.',
        })
      }
      if (err instanceof ExportReadError) {
        return res.status(409).json({ error: 'Export not made', message: err.message })
      }
      console.error('%s failed to build archive:', label, err)
      return res.status(500).json({ error: 'Failed to build tests archive' })
    }
  },
)

/** What the add and edit dialog shows when the app already has a
 * proposed test that matches this one. "Matches", not "the same": the
 * check is a fingerprint, which can rarely match different steps.
 * Archived tests count, so it says where to look. */
const DUPLICATE_CANDIDATE_MESSAGE =
  'This app already has a proposed test that matches this one. Change its name, description or steps, or edit the existing test. It may be under Archived.'

/** POST — create a user-authored candidate ("+ Add manually" in
 * the Candidates UI). Sets `source: 'user-created'`,
 * `userEdited: true`, `referenceDocId: null` so the
 * cascade-on-ref-doc-delete rule never affects this row + a
 * future proposer re-emit never overwrites it. */
router.post(
  '/:id/candidates',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      const v = validateCandidateBody(req.body, { requireNameAndDescription: true })
      if (!v.ok) return res.status(400).json({ error: v.error })
      const created = await createUserCandidate({
        workspaceId,
        applicationId: appId,
        name: v.value.name!,
        description: v.value.description!,
        intent: v.value.intent ?? undefined,
        preconditions: v.value.preconditions ?? undefined,
        steps: v.value.steps ?? undefined,
        tags: v.value.tags,
        createdBy: req.user?.id,
      })
      res.status(201).json(created)
    } catch (error) {
      if (error instanceof CandidateDuplicateError) {
        return res.status(409).json({ code: 'duplicate', error: DUPLICATE_CANDIDATE_MESSAGE })
      }
      // The dialog shows this answer, so it never carries the error's own
      // text: that is for the server log.
      console.error('POST /applications/%s/candidates failed:', req.params.id, error)
      res.status(500).json({ error: 'Failed to add the test' })
    }
  },
)

/** Build the suggestion text "Add as a suggestion" saves from a test:
 * its name, description and intent, and each step as a suggestion step
 * with its checks written out by `renderAssertion`, the canonical
 * plain-English form. The same caps the create route enforces apply, so
 * a long test name cannot produce a suggestion that route would refuse.
 *
 * Every suggestion step must carry at least one check, so the steps go
 * through `foldStepsIntoChecks`: an action with no check joins the next
 * step that checks something, and actions after the last check become a
 * final step that checks the steps finish without an error.
 * Exported for the route tests. */
export function suggestionTextFromTest(tc: {
  name: string
  description?: string
  intent?: TestIntent
  mcpSteps?: IMcpStep[]
}): { name: string; description: string; intent?: CandidateTestIntent; steps: CandidateTestStep[] } {
  const name = tc.name.trim().slice(0, 200)
  // A suggestion needs a description; a test may not have one.
  const description = (tc.description?.trim() || name).slice(0, 1000)
  const steps = foldStepsIntoChecks((tc.mcpSteps ?? []).map(step => ({
    perform: step.perform,
    expect: (step.expect ?? []).map(a => ({ kind: 'freeform' as const, description: renderAssertion(a) })),
  })))
  return { name, description, intent: tc.intent, steps }
}

/** POST — "Add as a suggestion": turn a test that counts toward no
 * suggestion into one, so it counts toward coverage.
 *
 * Saves the suggestion through `findOrCreateUserCandidate`, which goes
 * through the canonical `createUserCandidate` builder ("added by the
 * user", so re-proposing never touches it) or reuses the suggestion that
 * already has exactly this text. Then links ONLY this test: other tests
 * that shared the same missing link may not be copies, so they are left
 * alone. A copy in another variant added the same way lands on the same
 * suggestion through the shared text.
 *
 * Refusals (409): a sign-in helper; a test whose suggestion still exists,
 * active or archived; a different suggestion already using this wording.
 * Repeating the request is safe and ends on one suggestion. */
router.post(
  '/:id/candidates/from-test/:testCaseId',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const testCaseId = String(req.params.testCaseId)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })

      const tc = await testCaseRepo.findById(testCaseId)
      if (!tc || tc.applicationId !== appId || tc.workspaceId !== workspaceId) {
        return res.status(404).json({ error: 'Test not found' })
      }
      if (tc.type === 'fixture') {
        return res.status(409).json({
          code: 'sign-in-helper',
          error: "Sign-in helpers set up a session and don't count toward coverage, so they can't become a proposed test.",
        })
      }
      if (tc.candidateTestId) {
        const linked = await findCandidateById(tc.candidateTestId)
        if (linked && linked.applicationId === appId) {
          return res.status(409).json({
            code: 'already-linked',
            error: 'This test is already linked to a proposed test.',
          })
        }
      }

      const text = suggestionTextFromTest(tc)
      const result = await findOrCreateUserCandidate({
        workspaceId,
        applicationId: appId,
        name: text.name,
        description: text.description,
        intent: text.intent,
        steps: text.steps,
        createdBy: req.user?.id,
      })
      if (result.outcome === 'conflict') {
        return res.status(409).json({
          code: 'wording-conflict',
          error: "A different proposed test already uses this wording. Change the test's name or description, then try again.",
        })
      }

      const linkedNow = await testCaseRepo.linkToCandidate(
        testCaseId,
        result.candidate._id,
        tc.candidateTestId || undefined,
      )
      if (!linkedNow) {
        // Someone linked this test elsewhere between the read and the
        // write. A suggestion this request just made would otherwise sit
        // there unlinked and lower everyone's coverage, so take it back.
        // `hardDelete` refuses if another test already links to it (a
        // concurrent add of a copy reused it by its text); then it stays.
        if (result.outcome === 'created') {
          try {
            await hardDeleteCandidate(result.candidate._id)
          } catch (err) {
            if (!(err instanceof CandidateInUseError)) throw err
          }
        }
        return res.status(409).json({
          code: 'already-linked',
          error: 'This test is already linked to a proposed test.',
        })
      }

      const outcome = result.outcome === 'created' ? 'created' : result.archived ? 'archived' : 'existing'
      res.status(result.outcome === 'created' ? 201 : 200).json({
        outcome,
        candidate: {
          _id: result.candidate._id,
          name: result.candidate.name,
          active: result.candidate.active,
        },
      })
    } catch (error) {
      console.error('POST /applications/%s/candidates/from-test/%s failed:', req.params.id, req.params.testCaseId, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: "Couldn't add the proposed test", message: msg })
    }
  },
)

/** PATCH — update a candidate (Candidates UI edit dialog).
 * Any content-field change (name/description/intent/preconditions/
 * steps) flips `userEdited: true` on the persisted row so a
 * future proposer re-emit doesn't clobber the user's edit. Tag-
 * only changes are NOT considered content edits — re-extraction
 * can still re-tag those rows. `active: true` restores an archived
 * suggestion, which brings it and its tests back into coverage. */
router.patch(
  '/:id/candidates/:candidateId',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const candidateId = String(req.params.candidateId)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      // Defense-in-depth: ensure the candidate actually belongs
      // to the same Application the URL claims. A direct
      // `findCandidateById` by id alone would leak cross-app
      // edits through any caller that fabricates the path; the
      // workspace gate + the explicit app-match guard both have
      // to pass.
      const existing = await findCandidateById(candidateId)
      if (!existing || existing.applicationId !== appId) {
        return res.status(404).json({ error: 'Test not found' })
      }
      const v = validateCandidateBody(req.body, { requireNameAndDescription: false })
      if (!v.ok) return res.status(400).json({ error: v.error })
      const updated = await updateCandidate(candidateId, {
        name: v.value.name,
        description: v.value.description,
        intent: v.value.intent,
        preconditions: v.value.preconditions,
        steps: v.value.steps,
        tags: v.value.tags,
        priority: v.value.priority,
        active: v.value.active,
      })
      if (!updated) return res.status(404).json({ error: 'Test not found' })
      res.json(updated)
    } catch (error) {
      if (error instanceof CandidateDuplicateError) {
        return res.status(409).json({ code: 'duplicate', error: DUPLICATE_CANDIDATE_MESSAGE })
      }
      // As the create route: the error's own text is for the server log.
      console.error('PATCH /applications/%s/candidates/%s failed:', req.params.id, req.params.candidateId, error)
      res.status(500).json({ error: 'Failed to save the test' })
    }
  },
)

/** DELETE — soft-delete a candidate (sets `active: false`).
 * Hidden from default list + excluded from retrieval. Archived rows
 * are reachable via `?includeInactive=true` on the list endpoint, and
 * the PATCH route above restores one with `active: true`. Pass
 * `?hard=true` to permanently delete (admin / cleanup paths). A
 * permanent delete of a suggestion that any test was built from
 * answers 409; archiving it is allowed. */
router.delete(
  '/:id/candidates/:candidateId',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const candidateId = String(req.params.candidateId)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      const existing = await findCandidateById(candidateId)
      if (!existing || existing.applicationId !== appId) {
        return res.status(404).json({ error: 'Test not found' })
      }
      const hard = req.query.hard === 'true'
      if (hard) await hardDeleteCandidate(candidateId)
      else await softDeleteCandidate(candidateId)
      res.status(204).end()
    } catch (error) {
      // A permanent delete of a suggestion that tests were built from would
      // leave those tests pointing at nothing. Refused; Archive keeps them.
      if (error instanceof CandidateInUseError) {
        return res.status(409).json({
          code: 'candidate-in-use',
          error: 'Tests were built from this proposed test. Archive it instead, so its tests stay linked to it.',
        })
      }
      console.error('DELETE /applications/%s/candidates/%s failed:', req.params.id, req.params.candidateId, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: 'Failed to delete the test', message: msg })
    }
  },
)

/** DELETE — permanently delete every suggestion of the application
 * ("Delete all proposed tests"), archived ones included. Suggestions a
 * test was built from are kept, as with the single delete, and counted
 * in `kept` so the screen can say so. Answers `{ deleted, kept }`. */
router.delete(
  '/:id/candidates',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      const result = await hardDeleteAllCandidatesForApp(appId)
      res.json(result)
    } catch (error) {
      console.error('DELETE /applications/%s/candidates failed:', req.params.id, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: 'Failed to delete the proposed tests', message: msg })
    }
  },
)

/** POST — re-propose for a single reference doc. Hard-deletes
 * the doc's existing proposed candidates (where userEdited is
 * false) then enqueues the proposer outbox row. User-edited
 * candidates persist through re-propose — the operator's
 * curation is preserved. So do candidates a test was built from:
 * they stay pending, and the proposer job checks whether the
 * document still contains them. Returns 202 with the enqueue result
 * (the actual proposer job runs async via the dispatcher).
 *
 * Body `{ continue: true }` carries on a read that stopped part-way
 * ("Read the rest"): nothing is deleted and the read's progress is kept,
 * so it starts at the first part it has not read. */
router.post(
  '/:id/reference-docs/:docId/re-propose',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const docId = String(req.params.docId)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      const refDocExists = (app.referenceDocs ?? []).some(d => d.id === docId)
      if (!refDocExists) return res.status(404).json({ error: 'Reference document not found' })
      // `continue: true` is "Read the rest": carry on a read that stopped
      // part-way, keeping its progress and the tests it already saved.
      const carryOn = (req.body as { continue?: unknown } | undefined)?.continue === true
      // Starting over while a read runs would delete tests that read then
      // writes its old progress over. Carrying on is harmless: it only
      // queues a read, which is refused as already queued.
      if (!carryOn && await isReferenceDocBeingRead(appId, docId)) {
        return res.status(409).json({ error: 'This document is still being read. Try again when it finishes.' })
      }
      // Otherwise wipe non-user-edited rows first so the proposer's
      // dedup-by-contentHash doesn't no-op the re-extraction, and start
      // from the first part. Rows a test was built from are kept, pending
      // a check by the proposer job.
      const cleared = carryOn
        ? { deleted: 0, kept: 0 }
        : await clearProposedForReferenceDoc(appId, docId)
      if (!carryOn) await applicationRepo.clearReferenceDocReadProgress(appId, docId)
      const enqueue = await enqueueProposerForReferenceDoc({
        workspaceId,
        applicationId: appId,
        referenceDocId: docId,
        // Attribute the re-propose to the user who triggered it.
        triggeredByUserId: req.user?.id,
      })
      res.status(202).json({ deletedExisting: cleared.deleted, keptInUse: cleared.kept, enqueue })
    } catch (error) {
      console.error('POST /applications/%s/reference-docs/%s/re-propose failed:', req.params.id, req.params.docId, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: "Couldn't suggest tests from that document", message: msg })
    }
  },
)

/** POST — a person confirms what a document's read found, for any type.
 * Body: `{ keptPartIds: string[], partsContentHash: string, kind? }`, the
 * parts to keep, the version of the list the person reviewed, and
 * optionally what the document is, picked in the same review. The other
 * parts still in the document are marked unticked and their proposed tests
 * archived; for a Requirements or Defects document the kept parts count
 * toward coverage. Refused (409) while a read of the document is queued or
 * running, or when the list changed since it was shown, so a review never
 * confirms a list the person did not see. */
router.post(
  '/:id/reference-docs/:docId/confirm-parts',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const docId = String(req.params.docId)
      const workspaceId = String(req.workspaceId)
      const body = (req.body ?? {}) as { keptPartIds?: unknown; partsContentHash?: unknown; kind?: unknown }
      const keptPartIds = Array.isArray(body.keptPartIds)
        ? body.keptPartIds.filter((v): v is string => typeof v === 'string')
        : null
      if (!keptPartIds || typeof body.partsContentHash !== 'string' || !body.partsContentHash) {
        return res.status(400).json({ error: 'Send the items to keep and the list you reviewed.' })
      }
      const parsedKind = body.kind === undefined ? null : parseReferenceDocKind(body.kind)
      if (parsedKind?.kind === 'invalid') return res.status(400).json({ error: parsedKind.error })
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      if (!(app.referenceDocs ?? []).some(d => d.id === docId)) {
        return res.status(404).json({ error: 'Reference document not found' })
      }
      if (await isReferenceDocBeingRead(appId, docId)) {
        return res.status(409).json({ error: 'This document is still being read. Review it when the read finishes.' })
      }
      // The type is saved with the list, in one write: Confirm is one
      // action, so a refused confirm changes neither.
      const result = await applicationRepo.confirmReferenceDocParts(
        appId, docId, keptPartIds, body.partsContentHash, parsedKind?.value,
      )
      if (result.kind === 'not-found') return res.status(404).json({ error: 'Reference document not found' })
      if (result.kind === 'text-changed') {
        return res.status(409).json({ error: 'This document changed since you opened the list. Open it again to review.' })
      }
      // After the confirm write: coverage already ignores unticked parts,
      // so an archive that fails here changes no count, and a retry of
      // this request archives the rest.
      const archived = await archiveProposedForParts(appId, docId, result.excludedPartIds)
      res.json({ kept: keptPartIds.length, excluded: result.excludedPartIds.length, archived })
    } catch (error) {
      console.error('POST /applications/%s/reference-docs/%s/confirm-parts failed:', req.params.id, req.params.docId, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: "Couldn't confirm this list", message: msg })
    }
  },
)

/** PATCH — set or clear the kinds of test this ONE document suggests.
 * `proposerIntents: null` clears the override (revert to
 * the product default, Positive); a non-empty array overrides it. When the
 * document has already been read, the change marks it out of date so the
 * existing per-doc nudge invites a re-propose — no auto re-read, no spend
 * until the operator clicks.
 *
 * Also takes `kind`, what the document counts as. That one is saved even
 * when it equals the current suggestion (the click confirms it), and it
 * never queues a read or marks the document out of date. Either field,
 * or both, may be sent; both are checked before anything is written.
 *
 * A document of existing tests refuses the kinds of test, which its read
 * does not use. */
router.patch(
  '/:id/reference-docs/:docId',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const docId = String(req.params.docId)
      const workspaceId = String(req.workspaceId)
      const body: unknown = req.body
      const hasKind = typeof body === 'object' && body !== null && 'kind' in body
      const hasIntents = typeof body === 'object' && body !== null && 'proposerIntents' in body
      if (!hasKind && !hasIntents) {
        return res.status(400).json({
          error: 'Include the kinds of tests to suggest, or what the document counts as.',
        })
      }
      const parsedKind = hasKind ? parseReferenceDocKind((body as { kind: unknown }).kind) : null
      if (parsedKind?.kind === 'invalid') {
        return res.status(400).json({ error: parsedKind.error })
      }
      const parsed = hasIntents ? parseReferenceDocIntents(body) : null
      if (parsed?.kind === 'invalid') {
        return res.status(400).json({ error: parsed.error })
      }
      // The kinds of test first: they are the one field a saved document
      // can refuse, and a refused edit changes neither.
      if (parsed) {
        const result = await applicationRepo.setReferenceDocProposerIntents(
          appId,
          workspaceId,
          docId,
          parsed.kind === 'clear' ? null : parsed.value,
        )
        if (result.kind === 'not-found') {
          return res.status(404).json({ error: 'Reference document not found' })
        }
        if (result.kind === 'existing-tests') {
          return res.status(400).json({
            error: 'Existing tests have no kinds to choose. Each one is proposed as your team wrote it.',
          })
        }
      }
      if (parsedKind) {
        const kindResult = await applicationRepo.setReferenceDocKind(
          appId,
          workspaceId,
          docId,
          parsedKind.value,
        )
        if (kindResult.kind === 'not-found') {
          return res.status(404).json({ error: 'Reference document not found' })
        }
      }
      // Return the refreshed app so the UI re-renders the docs with the
      // new per-doc kinds and any raised stale nudge.
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      return res.json(app)
    } catch (error) {
      console.error('PATCH /applications/%s/reference-docs/%s failed:', req.params.id, req.params.docId, error)
      const msg = error instanceof Error ? error.message : String(error)
      return res.status(500).json({ error: 'Failed to update reference document', message: msg })
    }
  },
)

/** POST — re-propose across every reference doc in the app
 * (section-level "regenerate everything"). Hard-deletes all
 * non-user-edited proposed rows in the app, then enqueues the
 * proposer for every reference doc currently uploaded.
 * User-edited candidates persist; the operator's curation
 * survives the bulk action. */
router.post(
  '/:id/candidates/re-propose-all',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) return res.status(404).json({ error: 'Application not found' })
      const docs = app.referenceDocs ?? []
      // Same rule as the single-document re-read: never start over under a
      // read that is still running.
      for (const d of docs) {
        if (await isReferenceDocBeingRead(appId, d.id)) {
          return res.status(409).json({ error: 'A document is still being read. Try again when every read has finished.' })
        }
      }
      const cleared = await clearProposedForApplication(appId)
      // Every read starts from its first part: the tests a stopped read
      // kept were just deleted, so its progress no longer describes them.
      for (const d of docs) await applicationRepo.clearReferenceDocReadProgress(appId, d.id)
      const enqueueResults: Array<{ docId: string; kind: string }> = []
      for (const d of docs) {
        const r = await enqueueProposerForReferenceDoc({
          workspaceId,
          applicationId: appId,
          referenceDocId: d.id,
          // Attribute each re-proposed doc to the triggering user.
          triggeredByUserId: req.user?.id,
        })
        enqueueResults.push({ docId: d.id, kind: r.kind })
      }
      res.status(202).json({
        deletedExisting: cleared.deleted,
        keptInUse: cleared.kept,
        docsEnqueued: enqueueResults.length,
        results: enqueueResults,
      })
    } catch (error) {
      console.error('POST /applications/%s/candidates/re-propose-all failed:', req.params.id, error)
      const msg = error instanceof Error ? error.message : String(error)
      res.status(500).json({ error: "Couldn't suggest tests", message: msg })
    }
  },
)

// ── Per-app Integrations ──────────────────────────────────────
//
// Each app picks WHICH repo from the workspace's GitHub install it
// maps to + WHICH channel from the workspace's Slack install is its
// default audience. The workspace owns the connection lifecycle (the
// GitHub App installation, the Slack OAuth install); these routes own
// the per-app binding INSIDE that connection.
//
// GET  /:id/integrations
//   Returns the current bindings + the workspace's available repos /
//   channels (the picker source) + the per-variant oversight breakdown
//   ("Variants with trigger rules" / "Variants with channel
//   overrides"). One round-trip means the frontend never has to chain
//   a second fetch through the GitHub install-details / Slack channel-
//   list endpoints itself — they're aggregated here.
//
// PATCH /:id/integrations
//   Partial-update semantics. Body shape:
//     { github?: IAppGitHubBinding, slack?: IAppSlackBinding }
//   Each provider's binding is saved independently so the GitHub form
//   and the Slack form on the frontend can commit on their own without
//   blowing away the other's state. Field-level validation
//   (event-subscription enum, the no-cross-tenant repo check) runs
//   here at the route layer; the schema validator covers the rest.
//
// Required permission: `applications.write` (same gate as the
// existing application edit + reference-doc routes). Connection-level
// install / re-auth / disconnect stays on the workspace settings
// surface — these routes never mutate the underlying CI integration
// or Slack install row.

/** Shape of one repo option the frontend renders in the picker. We
 * intentionally project to the per-app field — `repoIdentifier`
 * (the canonical `"owner/repo"` shape stored on the App + on
 * `TriggerRule.repoIdentifier`) is the source of truth; `owner`,
 * `name`, and `htmlUrl` are convenience fields for the UI's
 * "View on GitHub" link and the avatar-side rendering. */
interface IntegrationsRepoOption {
  repoIdentifier: string
  owner: string
  name: string
  htmlUrl: string
}

/** Shape of one channel option the frontend renders in the picker.
 * Mirrors the projection the workspace Slack route returns to the
 * existing channel-routing UI so the frontend's channel-picker
 * component (used both there and here) consumes one shape.
 *
 * Type alias keeps the JSON wire shape stable while the helper
 * lives in `application/notifications/workspaceSlackChannels.ts`
 * (extracted so the per-variant Notifications route can
 * reuse the same channel-visibility check). */
type IntegrationsChannelOption = WorkspaceSlackChannelOption

/** Per-variant oversight row — the "Variants with trigger rules" /
 * "Variants with channel overrides" lists in the mockup. `count` is
 * the number of rules / overrides on that variant; the frontend
 * renders muted rows for `count === 0` with a "Configure →" CTA. */
interface IntegrationsOversightRow {
  variantId: string
  variantName: string
  count: number
}

/** Map the workspace's GitHub installation's accessible repos into
 * picker options. Returns an empty array on a missing install OR a
 * GitHub API failure — the route handler surfaces the difference via
 * the `connected` + `error` fields on the response so the UI can
 * render the right empty-state copy ("Connect GitHub" vs "GitHub is
 * temporarily unreachable"). */
async function listWorkspaceGitHubRepos(
  workspaceId: string,
): Promise<
  | { connected: false }
  | { connected: true; repos: IntegrationsRepoOption[]; error?: string }
> {
  if (!isGitHubAppConfigured()) {
    // Server-level config missing — surface as not-connected so the UI
    // shows the disabled-picker empty state pointing at workspace
    // settings, matching the customer-facing language ("Connect GitHub
    // on the workspace to bind a repo").
    return { connected: false }
  }
  const integration = await ciIntegrationsRepo.findOneByWorkspaceAndProvider(
    workspaceId,
    'github',
  )
  if (!integration) return { connected: false }
  const installationId = integration.providerConfig?.installationId
  if (typeof installationId !== 'number') {
    // Defensive: a record exists but its providerConfig hasn't landed
    // (mid-install) — treat as connected-but-empty rather than
    // disconnected so the UI doesn't suggest reinstalling.
    return { connected: true, repos: [] }
  }
  try {
    const data = await getInstallation(installationId)
    const repos: IntegrationsRepoOption[] = data.repos.map((r: GitHubRepository) => ({
      repoIdentifier: `${r.owner}/${r.name}`,
      owner: r.owner,
      name: r.name,
      htmlUrl: r.htmlUrl,
    }))
    return { connected: true, repos }
  } catch (err) {
    // GitHub is unreachable / the App was uninstalled / the cache
    // returned stale data. Customer-friendly message; the underlying
    // error stays in the server log.
    console.warn(
      '[applications] listWorkspaceGitHubRepos failed for workspace %s installation %s:', workspaceId, installationId,
      err,
    )
    return {
      connected: true,
      repos: [],
      error: 'Unable to fetch repository list from GitHub. Try again in a moment.',
    }
  }
}

// `listWorkspaceSlackChannels` moved to
// `application/notifications/workspaceSlackChannels.ts` so
// the per-variant Notifications PATCH route can reuse the same
// channel-visibility check. Imported above; the legacy local helper
// was a one-site copy that risked drifting from the new variant
// surface — refactor-for-reuse per CLAUDE.md.

/** Build the per-variant oversight breakdowns. Returns BOTH lists in
 * one helper so the route handler issues one parallel batch of repo
 * reads (variants, trigger rules, slack rules, run templates) rather
 * than two serial passes. Every visible variant of the app appears in
 * both lists (count `0` for variants with no downstream config) so
 * the UI's "muted row + Configure CTA" branch matches the mockup. */
async function buildIntegrationsOversight(
  workspaceId: string,
  applicationId: string,
  app: { github?: IAppGitHubBinding },
): Promise<{
  github: IntegrationsOversightRow[]
  slack: IntegrationsOversightRow[]
}> {
  const variants = await variantRepo.listByWorkspace({
    workspaceId,
    applicationId,
  })
  // Build the variant id → name map first — both oversight lists
  // include every variant whether or not it has downstream rows.
  const byId = new Map<string, string>()
  for (const v of variants) byId.set(v._id, v.name)

  // ── GitHub side: trigger rules → templateId → variantId
  // count per variant, scoped to this app's repoIdentifier (when
  // the app has one selected — otherwise every variant counts is
  // 0 by definition since rules can't fire without a repo binding).
  const githubCounts = new Map<string, number>()
  for (const v of variants) githubCounts.set(v._id, 0)
  const repoIdentifier = app.github?.repoIdentifier
  if (repoIdentifier) {
    const rules = await triggerRuleRepo.listForRepo(
      workspaceId,
      'github',
      repoIdentifier,
    )
    if (rules.length > 0) {
      // Resolve each rule's templateId → variantId via RunTemplate.
      // One Mongo round-trip via `findManyByIds`'s `$in` — earlier
      // versions of this code did `Promise.all(map(findById))` which
      // was an N+1 against the same collection.
      const templateIds = Array.from(new Set(rules.map((r) => r.templateId)))
      const templates = await runTemplateRepo.findManyByIds(templateIds)
      const templateToVariant = new Map<string, string | null>()
      for (const t of templates) {
        templateToVariant.set(t._id, t.variantId ?? null)
      }
      for (const rule of rules) {
        const variantId = templateToVariant.get(rule.templateId)
        if (!variantId) continue
        if (!byId.has(variantId)) continue // rule on a different app's variant
        githubCounts.set(variantId, (githubCounts.get(variantId) ?? 0) + 1)
      }
    }
  }

  // ── Slack side: routing-rule rows for this app, grouped by variant.
  // `listForApplication` is workspace-scoped defense-in-depth so a
  // stale applicationId can't surface another tenant's rows.
  const slackCounts = new Map<string, number>()
  for (const v of variants) slackCounts.set(v._id, 0)
  const slackRules = await slackChannelRoutingRules.listForApplication(
    workspaceId,
    applicationId,
  )
  for (const rule of slackRules) {
    if (!byId.has(rule.variantId)) continue
    slackCounts.set(rule.variantId, (slackCounts.get(rule.variantId) ?? 0) + 1)
  }

  const toRows = (counts: Map<string, number>): IntegrationsOversightRow[] =>
    variants.map((v) => ({
      variantId: v._id,
      variantName: v.name,
      count: counts.get(v._id) ?? 0,
    }))

  return { github: toRows(githubCounts), slack: toRows(slackCounts) }
}

/** The workspace's inbound issue-tracker connections an app can bind to
 * (redacted — never a token). The discovery source for the issueSource
 * card's connection picker, mirroring `listWorkspaceGitHubRepos`. Handles
 * its own errors so a tracker blip doesn't break the GitHub/Slack sides.
 *
 * A failed read sets `error`, the way the GitHub and Slack parts do. Without
 * it the empty list reads as a workspace with nothing connected, and a screen
 * would tell someone to connect a tracker they already have. */
async function listWorkspaceIssueTrackers(
  workspaceId: string,
): Promise<{ connections: ReturnType<typeof issueTrackersRepo.toRedactedView>[]; error?: string }> {
  try {
    const conns = await issueTrackersRepo.listByWorkspace(workspaceId)
    return { connections: conns.map(issueTrackersRepo.toRedactedView) }
  } catch (err) {
    console.error('[applications] listWorkspaceIssueTrackers failed:', err)
    return { connections: [], error: 'Unable to fetch the issue tracker list. Try again in a moment.' }
  }
}

router.get(
  '/:id/integrations',
  // Read gate matches the existing applications-read pattern: any
  // workspace member can view the bindings, only `applications.write`
  // holders can mutate (gated on PATCH below). Reading the bindings
  // is no more sensitive than reading the rest of the App doc.
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!app) {
        return res.status(404).json({ error: 'Application not found' })
      }
      // Parallel-fetch the picker sources + oversight breakdown. Each
      // primitive handles its own errors internally and surfaces
      // `error` on the returned shape — a GitHub blip doesn't break
      // the Slack side or the oversight section.
      const [github, slack, oversight, issueTracker] = await Promise.all([
        listWorkspaceGitHubRepos(workspaceId),
        listWorkspaceSlackChannels(workspaceId),
        buildIntegrationsOversight(workspaceId, appId, { github: app.github }),
        listWorkspaceIssueTrackers(workspaceId),
      ])
      // An issue source whose connection is gone, removed before a
      // disconnect was refused while apps used it. Read from the database,
      // not from the tracker list above, so a list that failed to load
      // never reads as a removed connection. The saved source is kept.
      const issueSourceConnectionRemoved = app.issueSource
        ? !(await issueTrackersRepo.findOneByIdInWorkspace(app.issueSource.connectionId, workspaceId))
        : false
      return res.json({
        bindings: {
          github: app.github ?? null,
          slack: app.slack ?? null,
          issueSource: app.issueSource ?? null,
          issueSourceConnectionRemoved,
        },
        github,
        slack,
        issueTracker,
        oversight,
      })
    } catch (err) {
      console.error('GET /applications/%s/integrations failed:', req.params.id, err)
      const msg = err instanceof Error ? err.message : String(err)
      return res
        .status(500)
        .json({ error: 'Failed to load integrations', message: msg })
    }
  },
)

/** Validate an inbound GitHub binding patch. Returns the normalized
 * value (with empty strings collapsed to `undefined` so the schema
 * doesn't persist literal empty strings) or a 400-style error string.
 * The repo-existence check (does `repoIdentifier` actually appear in
 * the workspace's install?) is performed by the route after this
 * shape check passes — keeping the cross-collection check out of
 * this pure validator simplifies test setup. */
function validateGitHubBinding(
  raw: unknown,
): { ok: true; value: IAppGitHubBinding | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    // Explicit null is the "unbind" sentinel — clears the field.
    return { ok: true, value: null }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'github binding must be an object, null, or omitted' }
  }
  const v = raw as Record<string, unknown>
  const out: IAppGitHubBinding = {}
  if (v.repoIdentifier !== undefined) {
    if (typeof v.repoIdentifier !== 'string') {
      return { ok: false, error: 'github.repoIdentifier must be a string' }
    }
    const trimmed = v.repoIdentifier.trim()
    if (trimmed.length > 0) out.repoIdentifier = trimmed
  }
  // `defaultBranch` and `postCheckRunOnFailureDefault` are retired —
  // both fields were leftover from the push / pull_request
  // trigger era and the per-template Check Run override era. Inbound
  // values for those keys are now silently ignored (rather than 400'd)
  // so any in-flight client that still sends them keeps working — the
  // server just strips them. Strict mode on the Mongoose schema does
  // the same for any legacy persisted values on read.
  return { ok: true, value: out }
}

/** Validate an inbound Slack binding patch. Same shape contract as
 * `validateGitHubBinding`: returns the normalized subdoc or a 400
 * error string. Enum membership for `defaultEventSubscriptions` is
 * checked here in addition to the schema validator so the route can
 * surface a precise message (the schema's enum error names the
 * field but not the offending value). */
function validateSlackBinding(
  raw: unknown,
): { ok: true; value: IAppSlackBinding | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'slack binding must be an object, null, or omitted' }
  }
  const v = raw as Record<string, unknown>
  const out: IAppSlackBinding = {}
  if (v.defaultChannelId !== undefined) {
    if (typeof v.defaultChannelId !== 'string') {
      return { ok: false, error: 'slack.defaultChannelId must be a string' }
    }
    const trimmed = v.defaultChannelId.trim()
    if (trimmed.length > 0) out.defaultChannelId = trimmed
  }
  if (v.defaultEventSubscriptions !== undefined) {
    if (!Array.isArray(v.defaultEventSubscriptions)) {
      return {
        ok: false,
        error: 'slack.defaultEventSubscriptions must be an array',
      }
    }
    const valid: AppSlackEventSubscription[] = []
    const seen = new Set<string>()
    for (const ev of v.defaultEventSubscriptions) {
      if (typeof ev !== 'string') {
        return {
          ok: false,
          error: 'slack.defaultEventSubscriptions entries must be strings',
        }
      }
      if (!(APP_SLACK_EVENT_SUBSCRIPTIONS as readonly string[]).includes(ev)) {
        return {
          ok: false,
          error: `slack.defaultEventSubscriptions contains unknown value "${ev}" — allowed: ${APP_SLACK_EVENT_SUBSCRIPTIONS.join(', ')}`,
        }
      }
      // Dedup defensively so a client that ticks the same checkbox
      // twice doesn't double-write.
      if (seen.has(ev)) continue
      seen.add(ev)
      valid.push(ev as AppSlackEventSubscription)
    }
    out.defaultEventSubscriptions = valid
  }
  return { ok: true, value: out }
}

/** Whether a binding edit leaves its sync scope as it was: the same
 * connection, projects, requirement and defect sorting, and scope filter.
 * Order inside each list doesn't matter. Anything else an admin can change
 * (content fields, the sync switch) doesn't change which issues are read. */
function issueSourceScopeUnchanged(prior: IAppIssueSourceBinding, next: IAppIssueSourceBinding): boolean {
  const sameSet = (a: string[] | undefined, b: string[] | undefined): boolean => {
    const x = new Set(a ?? [])
    const y = new Set(b ?? [])
    return x.size === y.size && [...x].every((v) => y.has(v))
  }
  return prior.connectionId === next.connectionId
    && sameSet(prior.projectKeys, next.projectKeys)
    && sameSet(prior.requirementIssueTypeIds, next.requirementIssueTypeIds)
    && sameSet(prior.defectIssueTypeIds, next.defectIssueTypeIds)
    && (prior.classificationScheme ?? 'issueType') === (next.classificationScheme ?? 'issueType')
    && sameSet(prior.requirementLabelIds, next.requirementLabelIds)
    && sameSet(prior.defectLabelIds, next.defectLabelIds)
    && (prior.scopeFilter ?? '') === (next.scopeFilter ?? '')
}

/** A scope filter as sent: text, trimmed, with an empty one meaning none.
 * Shared by the full binding save and the filter-only save, so both store
 * the same text for the same input. Only the shape is checked here. */
function parseScopeFilter(v: unknown): { ok: true; value: string | undefined } | { ok: false } {
  if (v === undefined || v === null || v === '') return { ok: true, value: undefined }
  if (typeof v !== 'string') return { ok: false }
  const trimmed = v.trim()
  return { ok: true, value: trimmed.length > 0 ? trimmed : undefined }
}

/**
 * The save-time check of a scope filter, shared by the full binding
 * save and the filter-only save so the two can't disagree. Runs the filter
 * against the composed project + sorted-type scope: a malformed or
 * permission-bad filter is refused; a filter matching 0 issues is warned
 * about but saved, since 0 today may be intentional for issues that don't
 * exist yet; a tracker that can't count saves the filter without a count.
 * No filter, nothing to check.
 */
async function checkScopeFilterOnSave(
  scope: Pick<IAppIssueSourceBinding, 'connectionId' | 'projectKeys'> & issueBinding.SortingBinding,
  scopeFilter: string | undefined,
  workspaceId: string,
): Promise<
  | { refusal: { error: string; reason: string } }
  | { refusal?: undefined; filterMatchCount?: number; filterWarning?: string }
> {
  if (!scopeFilter) return {}
  const check = await issueBinding.validateScopeFilter(scope.connectionId, workspaceId, {
    projectKeys: scope.projectKeys,
    // Types or labels, by the binding's scheme, as the screen's count
    // sends them.
    issueTypeIds: issueBinding.mappedClassifierIds(scope),
    scopeFilter,
  })
  if (!check.ok) {
    if (check.reason === 'invalid' || check.reason === 'forbidden') {
      return { refusal: { error: check.message, reason: check.reason } }
    }
    return {}
  }
  return {
    filterMatchCount: check.count,
    ...(check.count === 0 ? { filterWarning: 'This filter matches 0 issues right now.' } : {}),
  }
}

/** Validate an inbound `issueSource` binding patch — SHAPE only. The
 * cross-collection stage-2 checks (connection exists, every project
 * accessible, mapped types present under union semantics, disjoint) run in
 * the route after this via the `application/issueTracking` binding service,
 * mirroring how the GitHub repo-existence check runs after the shape
 * check. Returns the normalized subdoc or a 400 error string; `null` is
 * the unbind sentinel. */
function validateIssueSourceBinding(
  raw: unknown,
): { ok: true; value: IAppIssueSourceBinding | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'issueSource binding must be an object, null, or omitted' }
  }
  const v = raw as Record<string, unknown>

  if (typeof v.connectionId !== 'string' || v.connectionId.trim().length === 0) {
    return { ok: false, error: 'issueSource.connectionId is required' }
  }
  // Sorting by type (Jira) or by label (GitHub, GitLab). Whether the
  // tracker sorts this way is checked against its description in
  // `validateBinding`, once the connection is known.
  if (v.classificationScheme !== 'issueType' && v.classificationScheme !== 'label') {
    return { ok: false, error: 'issueSource.classificationScheme must be "issueType" or "label"' }
  }
  if (!Array.isArray(v.projectKeys) || v.projectKeys.length === 0) {
    return { ok: false, error: 'issueSource.projectKeys must be a non-empty array' }
  }
  const projectKeys: string[] = []
  for (const k of v.projectKeys) {
    if (typeof k !== 'string' || k.trim().length === 0) {
      return { ok: false, error: 'issueSource.projectKeys entries must be non-empty strings' }
    }
    projectKeys.push(k.trim())
  }

  const strArray = (
    key: string,
  ): { ok: true; value: string[] | undefined } | { ok: false; error: string } => {
    const val = v[key]
    if (val === undefined) return { ok: true, value: undefined }
    if (!Array.isArray(val) || !val.every((s) => typeof s === 'string')) {
      return { ok: false, error: `issueSource.${key} must be an array of strings` }
    }
    return { ok: true, value: (val as string[]).map((s) => s.trim()).filter((s) => s.length > 0) }
  }
  const reqIds = strArray('requirementIssueTypeIds')
  if (!reqIds.ok) return reqIds
  const defIds = strArray('defectIssueTypeIds')
  if (!defIds.ok) return defIds
  const reqFields = strArray('requirementContentFields')
  if (!reqFields.ok) return reqFields
  const defFields = strArray('defectContentFields')
  if (!defFields.ok) return defFields
  const reqLabels = strArray('requirementLabelIds')
  if (!reqLabels.ok) return reqLabels
  const defLabels = strArray('defectLabelIds')
  if (!defLabels.ok) return defLabels

  let issueTypeNames: Record<string, string> | undefined
  if (v.issueTypeNames !== undefined) {
    if (
      typeof v.issueTypeNames !== 'object' ||
      v.issueTypeNames === null ||
      Array.isArray(v.issueTypeNames)
    ) {
      return { ok: false, error: 'issueSource.issueTypeNames must be an object' }
    }
    issueTypeNames = {}
    for (const [id, name] of Object.entries(v.issueTypeNames as Record<string, unknown>)) {
      if (typeof name !== 'string') {
        return { ok: false, error: 'issueSource.issueTypeNames values must be strings' }
      }
      issueTypeNames[id] = name
    }
  }

  // Cached id→name for the mapped labels. Discovery's current names replace
  // these on save and after each sync.
  let labelNames: Record<string, string> | undefined
  if (v.labelNames !== undefined) {
    if (typeof v.labelNames !== 'object' || v.labelNames === null || Array.isArray(v.labelNames)) {
      return { ok: false, error: 'issueSource.labelNames must be an object' }
    }
    labelNames = {}
    for (const [id, name] of Object.entries(v.labelNames as Record<string, unknown>)) {
      if (typeof name !== 'string') return { ok: false, error: 'issueSource.labelNames values must be strings' }
      labelNames[id] = name
    }
  }

  // Cached accountId→displayName for people in the filter.
  let userDisplayNames: Record<string, string> | undefined
  if (v.userDisplayNames !== undefined) {
    if (
      typeof v.userDisplayNames !== 'object' ||
      v.userDisplayNames === null ||
      Array.isArray(v.userDisplayNames)
    ) {
      return { ok: false, error: 'issueSource.userDisplayNames must be an object' }
    }
    userDisplayNames = {}
    for (const [id, name] of Object.entries(v.userDisplayNames as Record<string, unknown>)) {
      if (typeof name !== 'string') {
        return { ok: false, error: 'issueSource.userDisplayNames values must be strings' }
      }
      userDisplayNames[id] = name
    }
  }

  // Optional scope filter (raw provider query fragment) + sync toggle.
  // Only the shape is checked here. The text checks depend on the tracker's
  // filter language, so they run in `validateScopeFilter` once the
  // connection, and so the tracker, is known.
  const parsedFilter = parseScopeFilter(v.scopeFilter)
  if (!parsedFilter.ok) return { ok: false, error: 'issueSource.scopeFilter must be text' }
  const scopeFilter = parsedFilter.value
  let syncEnabled: boolean | undefined
  if (v.syncEnabled !== undefined) {
    if (typeof v.syncEnabled !== 'boolean') {
      return { ok: false, error: 'issueSource.syncEnabled must be true or false' }
    }
    syncEnabled = v.syncEnabled
  }

  const out: IAppIssueSourceBinding = {
    connectionId: v.connectionId.trim(),
    projectKeys,
    classificationScheme: v.classificationScheme,
    ...(reqIds.value ? { requirementIssueTypeIds: reqIds.value } : {}),
    ...(defIds.value ? { defectIssueTypeIds: defIds.value } : {}),
    ...(issueTypeNames ? { issueTypeNames } : {}),
    ...(reqLabels.value ? { requirementLabelIds: reqLabels.value } : {}),
    ...(defLabels.value ? { defectLabelIds: defLabels.value } : {}),
    ...(labelNames ? { labelNames } : {}),
    ...(reqFields.value ? { requirementContentFields: reqFields.value } : {}),
    ...(defFields.value ? { defectContentFields: defFields.value } : {}),
    ...(scopeFilter ? { scopeFilter } : {}),
    ...(syncEnabled !== undefined ? { syncEnabled } : {}),
    ...(userDisplayNames ? { userDisplayNames } : {}),
  }
  return { ok: true, value: out }
}

router.patch(
  '/:id/integrations',
  requireWorkspacePermission('applications.write'),
  async (req, res) => {
    try {
      const appId = String(req.params.id)
      const workspaceId = String(req.workspaceId)
      const body = (req.body ?? {}) as { github?: unknown; slack?: unknown; issueSource?: unknown }

      // Validate each provider's patch independently so a malformed
      // GitHub block doesn't kill an otherwise-valid Slack save.
      const githubPatch = 'github' in body ? validateGitHubBinding(body.github) : null
      const slackPatch = 'slack' in body ? validateSlackBinding(body.slack) : null
      const issueSourcePatch = 'issueSource' in body ? validateIssueSourceBinding(body.issueSource) : null
      if (githubPatch && !githubPatch.ok) {
        return res.status(400).json({ error: githubPatch.error })
      }
      if (slackPatch && !slackPatch.ok) {
        return res.status(400).json({ error: slackPatch.error })
      }
      if (issueSourcePatch && !issueSourcePatch.ok) {
        return res.status(400).json({ error: issueSourcePatch.error })
      }
      if (!githubPatch && !slackPatch && !issueSourcePatch) {
        return res
          .status(400)
          .json({ error: 'Request must include a github, slack, or issueSource binding patch' })
      }

      // Cross-collection check: if the patch sets a repoIdentifier,
      // confirm it actually appears in the workspace's GitHub
      // install. Defense in depth — the picker UI only renders
      // available repos, but a stale client could try to PATCH a repo
      // the install lost access to.
      if (
        githubPatch?.ok &&
        githubPatch.value?.repoIdentifier
      ) {
        const githubSource = await listWorkspaceGitHubRepos(workspaceId)
        if (!githubSource.connected) {
          return res.status(400).json({
            error:
              'GitHub is not connected on this workspace. Install the GitHub App in Workspace Settings before binding a repo.',
          })
        }
        if (
          githubSource.repos.length > 0 &&
          !githubSource.repos.some(
            (r) => r.repoIdentifier === githubPatch.value!.repoIdentifier,
          )
        ) {
          return res.status(400).json({
            error: `Repository "${githubPatch.value.repoIdentifier}" is not accessible to the workspace's GitHub installation. Pick a repo the installation can see.`,
          })
        }
        // Note: when `githubSource.repos.length === 0` we let the
        // patch through (e.g. transient GitHub error) — the app's
        // selection is preserved as a hint and the next successful
        // fetch will surface it; the alternative ("reject the save
        // because we couldn't list repos") would penalize the customer
        // for a GitHub outage. Trade-off documented per CLAUDE.md
        // comment-density rule.
      }

      // Same cross-collection check on the Slack side.
      if (slackPatch?.ok && slackPatch.value?.defaultChannelId) {
        const slackSource = await listWorkspaceSlackChannels(workspaceId)
        if (!slackSource.connected) {
          return res.status(400).json({
            error:
              'Slack is not connected on this workspace. Install the Slack app in Workspace Settings before binding a default channel.',
          })
        }
        if (
          slackSource.channels.length > 0 &&
          !slackSource.channels.some(
            (c) => c.id === slackPatch.value!.defaultChannelId,
          )
        ) {
          return res.status(400).json({
            error:
              'The selected channel is not visible to the workspace\'s Slack bot. Pick a channel the bot can see.',
          })
        }
      }

      // Build the partial patch — translate the "explicit null"
      // sentinel into `$unset` so we don't persist `{ github: null }`
      // (which would be a falsy but PRESENT subdoc on the doc — the
      // mongoose toJSON would render `github: null` and the frontend
      // would have to special-case it). Empty-but-defined subdocs
      // (e.g. user cleared every GitHub field) ARE persisted so a
      // future read distinguishes "user explicitly emptied" from
      // "never set."
      //
      // Critical: when an unbind patch arrives (one or both providers
      // sent `null`), we must use the operator form of the update doc
      // (`{$set: {...}, $unset: {...}}`) — Mongo rejects a mixed
      // top-level shape like `{github: {...}, $unset: {slack: ''}}`
      // with "field names cannot start with $". We route through the
      // operator-aware repo helper so this hot path stays correct.
      // Stage-2 issueSource binding validation: the
      // connection exists, every selected project is accessible, mapped
      // types exist under UNION semantics, and requirement/defect are
      // disjoint. Runs through the application/issueTracking binding
      // service — the same seam Slice 2 ingest reuses. Skipped on unbind
      // (null value).
      let filterMatchCount: number | undefined
      let filterWarning: string | undefined
      if (issueSourcePatch?.ok && issueSourcePatch.value) {
        const b = issueSourcePatch.value
        // The tracker's own text checks first: a filter they refuse is turned
        // away before the tracker is asked anything.
        if (b.scopeFilter) {
          const refusal = await issueBinding.checkScopeFilterForConnection(b.connectionId, workspaceId, b.scopeFilter)
          if (refusal) return res.status(400).json({ error: refusal })
        }
        const result = await issueBinding.validateBinding(b.connectionId, workspaceId, {
          projectKeys: b.projectKeys,
          classificationScheme: b.classificationScheme,
          requirementIssueTypeIds: b.requirementIssueTypeIds ?? [],
          defectIssueTypeIds: b.defectIssueTypeIds ?? [],
          requirementLabelIds: b.requirementLabelIds ?? [],
          defectLabelIds: b.defectLabelIds ?? [],
        })
        if (!result.ok) {
          return res.status(400).json({ error: result.message, reason: result.reason })
        }
        // A label binding saves which mapped labels no project has, so the
        // card can warn from the moment of saving, and the labels' current
        // names from discovery.
        if (b.classificationScheme === 'label') {
          b.missingLabelIds = result.missingLabelIds ?? []
          b.labelNames = { ...(b.labelNames ?? {}), ...(result.labelNames ?? {}) }
        }
        // Names for projects whose key is a bare id, from the same discovery
        // read, so the card shows `owner/repo` rather than a number. Set on
        // every save, so a renamed repository's name is current after one.
        // Always the server's: a value sent with the request is dropped.
        if (result.projectNames && Object.keys(result.projectNames).length > 0) {
          b.projectNames = result.projectNames
        } else {
          delete b.projectNames
        }
        // The scope filter against the composed scope, checked as the
        // filter-only save checks it.
        const filterCheck = await checkScopeFilterOnSave(b, b.scopeFilter, workspaceId)
        if (filterCheck.refusal) return res.status(400).json(filterCheck.refusal)
        filterMatchCount = filterCheck.filterMatchCount
        filterWarning = filterCheck.filterWarning
        // Once more, after the tracker calls above: a disconnect checks for
        // apps before it deletes, so one that ran while those calls were out
        // found no app on this connection yet. Saving now would leave the app
        // pointing at nothing.
        if (!(await issueTrackersRepo.findOneByIdInWorkspace(b.connectionId, workspaceId))) {
          return res.status(400).json({ error: 'That issue-tracker connection no longer exists.', reason: 'connection_missing' })
        }
      }

      const setFields: Record<string, unknown> = {}
      const unsetFields: Record<string, unknown> = {}
      const incFields: Record<string, number> = {}
      if (githubPatch?.ok) {
        if (githubPatch.value === null) unsetFields.github = ''
        else setFields.github = githubPatch.value
      }
      if (slackPatch?.ok) {
        if (slackPatch.value === null) unsetFields.slack = ''
        else setFields.slack = slackPatch.value
      }
      if (issueSourcePatch?.ok) {
        // Every save or removal raises the scope version in this same write,
        // so a sync sweep that started before it can't write its position or
        // result over the new scope. Atomic, so two saves at once get
        // different numbers.
        incFields.issueSourceScopeVersion = 1
        if (issueSourcePatch.value === null) unsetFields.issueSource = ''
        else {
          // `lastSyncedAt` and `lastSyncError` are server-managed. The binding
          // is written field by field so neither is copied from this read: a
          // sync that lands between the read and the write keeps its result.
          // The failure line stays until a sync succeeds. The sync position
          // stays only while the scope is the same: a new project, a new
          // sorting or a new filter brings in issues older than the old
          // position, so the next sync reads the whole new scope. Issues
          // already imported at the same revision are skipped by the sync's
          // revision check, not queued again.
          const prior = (await applicationRepo.findOneByIdInWorkspace(appId, workspaceId))?.issueSource
          const sameScope = prior !== undefined && issueSourceScopeUnchanged(prior, issueSourcePatch.value)
          const writes = applicationRepo.issueSourceBindingWrites(issueSourcePatch.value, { resetSyncPosition: !sameScope })
          Object.assign(setFields, writes.setFields)
          Object.assign(unsetFields, writes.unsetFields)
        }
      }

      const updated = await applicationRepo.applyUpdateOperatorsByIdInWorkspace(
        appId,
        workspaceId,
        { setFields, unsetFields, incFields },
      )
      if (!updated) {
        return res.status(404).json({ error: 'Application not found' })
      }
      return res.json({
        bindings: {
          github: updated.github ?? null,
          slack: updated.slack ?? null,
          issueSource: updated.issueSource ?? null,
        },
        ...(filterMatchCount !== undefined ? { filterMatchCount } : {}),
        ...(filterWarning ? { filterWarning } : {}),
      })
    } catch (err) {
      const status = (err as { name?: string })?.name === 'ValidationError' ? 400 : 500
      const msg = err instanceof Error ? err.message : String(err)
      console.error(
        'PATCH /applications/%s/integrations failed:', req.params.id,
        err,
      )
      return res.status(status).json({ error: msg })
    }
  },
)

// ── issueSource discovery + read-only browse ──────────────────────────────
// Setup-time discovery for the binding UI (projects / union issue types /
// content fields) + a project-scoped, read-only issue browser. ALL gated
// on `applications.write` (the binding tier) — discovery reaches into the
// workspace connection whose own management is admin-only (Slice 1a), so a
// plain member must not enumerate its projects/fields through the app
// endpoint. The browser additionally enforces the app's BOUND projects +
// classified types so it can't reach arbitrary issues the workspace
// credential can see.

/** Projects accessible to a connection — the multi-select picker source. */
router.get('/:id/issue-source/projects', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  try {
    const projects = await issueTrackerService.listProjects(connectionId, workspaceId)
    if (projects === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(projects)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/projects failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** The UNION of issue types across the given projects — the type-mapping
 * source (a type present in ANY selected project is offered). */
router.get('/:id/issue-source/issue-types', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  const projectKeys = String(req.query.projectKeys ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  if (projectKeys.length === 0) return res.status(400).json({ error: 'projectKeys query param is required' })
  try {
    const types = await issueBinding.listUnionIssueTypes(connectionId, workspaceId, projectKeys)
    if (types === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(types)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/issue-types failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** Content fields available on the connection — the "which fields to
 * import" picker source (Jira fields are instance-global). */
router.get('/:id/issue-source/fields', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  try {
    // The selected projects decide the list for a tracker whose fields come
    // from its issues (GitHub's body headings); none selected gives the base
    // fields. Comma-separated, like the issue-types route.
    const projectKeys = String(req.query.projectKeys ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const fields = await issueTrackerService.listProjectFields(connectionId, workspaceId, projectKeys)
    if (fields === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(fields)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/fields failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** Fix versions across the selected projects — the scope filter's
 * fix-version value list. Deduped by name. */
router.get('/:id/issue-source/versions', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  const projectKeys = String(req.query.projectKeys ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  if (projectKeys.length === 0) return res.status(400).json({ error: 'projectKeys query param is required' })
  try {
    if ((await lookupProjectKeys(res, connectionId, workspaceId, projectKeys)) === null) return
    const versions = await issueBinding.listUnionVersions(connectionId, workspaceId, projectKeys)
    if (versions === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(versions)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/versions failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** Issue priorities on the connection — the scope filter's priority value
 * list. Instance-global, not project-scoped. */
router.get('/:id/issue-source/priorities', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  try {
    const priorities = await issueTrackerService.listPriorities(connectionId, workspaceId)
    if (priorities === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(priorities)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/priorities failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** The `projectKeys` a filter-builder lookup names (comma-separated), or a
 * reply already sent when one is outside what the connection can see. The
 * selection comes from the request, not the saved binding, so unsaved
 * repository edits count; the visibility check keeps it inside the install. */
async function lookupProjectKeys(
  res: import('express').Response,
  connectionId: string,
  workspaceId: string,
  raw: unknown,
): Promise<string[] | null> {
  const keys = (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean)
  const hidden = await issueBinding.projectsNotVisible(connectionId, workspaceId, keys)
  if (hidden === null) {
    res.status(404).json({ error: 'issue-tracker connection not found' })
    return null
  }
  if (hidden.length > 0) {
    res.status(403).json({ error: `This connection can't see: ${hidden.join(', ')}.` })
    return null
  }
  return keys
}

/** Label suggestions for the labels filter's type-ahead, from
 * the selected projects (`projectKeys`) for a tracker whose labels belong to
 * one. */
router.get('/:id/issue-source/labels', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  const query = String(req.query.query ?? '')
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  try {
    const projectKeys = await lookupProjectKeys(res, connectionId, workspaceId, req.query.projectKeys)
    if (projectKeys === null) return
    const labels = await issueTrackerService.suggestLabels(connectionId, workspaceId, query, projectKeys)
    if (labels === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(labels)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/labels failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** User search for the assignee/reporter filter's people picker.
 * Returns accountId + displayName. */
router.get('/:id/issue-source/users', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const connectionId = String(req.query.connectionId ?? '')
  const query = String(req.query.query ?? '')
  if (!connectionId) return res.status(400).json({ error: 'connectionId query param is required' })
  try {
    const projectKeys = await lookupProjectKeys(res, connectionId, workspaceId, req.query.projectKeys)
    if (projectKeys === null) return
    const users = await issueTrackerService.searchUsers(connectionId, workspaceId, query, projectKeys)
    if (users === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(users)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/users failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** Whether the label or version names in a saved filter still exist in the
 * selected projects, for the builder's "not found" / "couldn't check" marks.
 * Body: `{ connectionId, projectKeys, field: 'labels' | 'versions', names }`.
 * Returns `{ <name>: 'found' | 'missing' | 'unknown' }`. Changes nothing. */
router.post('/:id/issue-source/filter-values', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const body = (req.body ?? {}) as { connectionId?: unknown; projectKeys?: unknown; field?: unknown; names?: unknown }
  const connectionId = typeof body.connectionId === 'string' ? body.connectionId : ''
  if (!connectionId) return res.status(400).json({ error: 'connectionId is required' })
  if (body.field !== 'labels' && body.field !== 'versions') {
    return res.status(400).json({ error: 'field must be "labels" or "versions"' })
  }
  if (!Array.isArray(body.projectKeys) || !body.projectKeys.every((k) => typeof k === 'string')) {
    return res.status(400).json({ error: 'projectKeys must be an array of strings' })
  }
  if (!Array.isArray(body.names) || !body.names.every((n) => typeof n === 'string') || body.names.length > 100) {
    return res.status(400).json({ error: 'names must be an array of at most 100 strings' })
  }
  try {
    const projectKeys = await lookupProjectKeys(res, connectionId, workspaceId, body.projectKeys)
    if (projectKeys === null) return
    const result = await issueTrackerService.checkFilterValues(connectionId, workspaceId, body.field, body.names as string[], projectKeys)
    if (result === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    return res.json(result)
  } catch (err) {
    console.error('POST /applications/%s/issue-source/filter-values failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** Live preview of a candidate scope filter — validates the
 * composed project + type + filter scope and returns the current APPROXIMATE
 * match count, BEFORE save. Reuses the SAME `validateScopeFilter` surface the
 * save route uses (one validation path, not a second). Body:
 * `{ connectionId, projectKeys, issueTypeIds, scopeFilter }`. */
router.post('/:id/issue-source/filter-preview', requireWorkspacePermission('applications.write'), async (req, res) => {
  const workspaceId = String(req.workspaceId)
  const body = (req.body ?? {}) as {
    connectionId?: unknown; projectKeys?: unknown; issueTypeIds?: unknown; scopeFilter?: unknown
  }
  const connectionId = typeof body.connectionId === 'string' ? body.connectionId : ''
  const scopeFilter = typeof body.scopeFilter === 'string' ? body.scopeFilter : ''
  const projectKeys = Array.isArray(body.projectKeys) ? body.projectKeys.filter((k): k is string => typeof k === 'string') : []
  const issueTypeIds = Array.isArray(body.issueTypeIds) ? body.issueTypeIds.filter((k): k is string => typeof k === 'string') : []
  if (!connectionId) return res.status(400).json({ error: 'connectionId is required' })
  if (projectKeys.length === 0) return res.status(400).json({ error: 'projectKeys is required' })
  try {
    // The same text checks the save route runs, before the tracker is asked.
    const refusal = await issueBinding.checkScopeFilterForConnection(connectionId, workspaceId, scopeFilter)
    if (refusal) return res.status(400).json({ error: refusal })
    const check = await issueBinding.validateScopeFilter(connectionId, workspaceId, { projectKeys, issueTypeIds, scopeFilter })
    if (check.ok) return res.json({ count: check.count })
    if (check.reason === 'connection_missing') return res.status(404).json({ error: check.message })
    // Can't count (no count surface, or the tracker's check limit is used
    // up for now): no number, and no error.
    if (check.reason === 'unsupported' || check.reason === 'busy') return res.json({ count: null })
    return res.status(400).json({ error: check.message, reason: check.reason })
  } catch (err) {
    console.error('POST /applications/%s/issue-source/filter-preview failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

/** Save only the app's issue filter. Body: `{ scopeFilter }`, text, where
 * empty text clears the filter. The same checks as the full settings save
 * run first (`checkScopeFilterOnSave`), then only the filter is written
 * (`setIssueSourceScopeFilter`). For a caller that changes the filter
 * alone, such as a coding agent, so it never sends the rest of the
 * settings back over an edit someone made since it read them. The reply
 * is the saved settings, with the match count and the 0-match warning the
 * full save gives. */
router.patch('/:id/issue-source/scope-filter', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    const body = (req.body ?? {}) as { scopeFilter?: unknown }
    if (!('scopeFilter' in body)) {
      return res.status(400).json({ error: 'scopeFilter is required. Send empty text to clear the filter.' })
    }
    const parsed = parseScopeFilter(body.scopeFilter)
    if (!parsed.ok) return res.status(400).json({ error: 'scopeFilter must be text' })
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const binding = app.issueSource
    if (!binding) return res.status(409).json({ error: "This app isn't connected to an issue tracker yet." })
    const connection = await issueTrackersRepo.findOneByIdInWorkspace(binding.connectionId, workspaceId)
    if (!connection) return res.status(409).json({ error: 'The issue tracker connection this app uses no longer exists.' })
    // The settings this filter is checked against. The write only lands
    // while they are still the ones read here.
    const scopeVersion = app.issueSourceScopeVersion ?? 0
    const check = await checkScopeFilterOnSave(binding, parsed.value, workspaceId)
    if (check.refusal) return res.status(400).json(check.refusal)
    const updated = await applicationRepo.setIssueSourceScopeFilter(appId, workspaceId, parsed.value, {
      // The same rule as the full save: a different filter is a new scope.
      resetSyncPosition: (binding.scopeFilter ?? '') !== (parsed.value ?? ''),
      scopeVersion,
    })
    if (!updated?.issueSource) {
      // Nothing was written: the tracker was removed, or its settings were
      // saved while this filter was being checked.
      const now = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
      if (!now?.issueSource) {
        return res.status(409).json({ error: "This app isn't connected to an issue tracker yet." })
      }
      return res.status(409).json({
        error: "The app's issue tracker settings changed while this filter was being checked. Nothing was saved. Try again.",
        reason: 'settings_changed',
      })
    }
    return res.json({
      issueSource: updated.issueSource,
      ...(check.filterMatchCount !== undefined ? { filterMatchCount: check.filterMatchCount } : {}),
      ...(check.filterWarning ? { filterWarning: check.filterWarning } : {}),
    })
  } catch (err) {
    console.error('PATCH /applications/%s/issue-source/scope-filter failed:', req.params.id, err)
    return res.status(500).json({ error: 'failed to save the filter' })
  }
})

/** How many issues the projects and sorted types hold with no filter, for
 * the reason a filtered list came back empty. The same count the filter
 * preview and the save use, run with the filter left out. Undefined when
 * the tracker can't count right now: the reason is still given, without
 * the number, and a failed count never fails the list. */
async function countIssuesWithoutFilter(
  connectionId: string,
  workspaceId: string,
  projectKeys: string[],
  sortedIds: string[],
): Promise<number | undefined> {
  try {
    const check = await issueBinding.validateScopeFilter(connectionId, workspaceId, {
      projectKeys,
      issueTypeIds: sortedIds,
      scopeFilter: '',
    })
    return check.ok ? check.count : undefined
  } catch (err) {
    console.warn('[applications] counting issues without the filter failed:', err)
    return undefined
  }
}

/** Read-only issue browser. ENFORCES the app's bound projects + classified
 * types — the app cannot browse arbitrary issues the workspace
 * credential can see. Optional `projectKey` filter must be within the
 * bound set. Optional `q` is the search box: an issue number or key, or
 * words matched against titles, inside that same scope. Optional
 * `sortedAs` (`requirement` or `defect`) and `state` (`open` or `closed`)
 * are the list's quick filters; like `q`, they only narrow. An empty reply
 * carries `emptyReason` when the page shows why (`emptyPageReason`). Each
 * issue carries `url`, its page on the tracker, when the tracker gave one. */
router.get('/:id/issue-source/issues', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    // The list's quick filters, checked first so a bad value is refused
    // whatever the app's settings are. Neither widens past the settings:
    // Sorted as keeps one side of the shared sorting rule, and Status asks
    // the tracker for open or closed issues on top of everything else.
    const sortedAsParam = req.query.sortedAs
    if (sortedAsParam !== undefined && sortedAsParam !== 'requirement' && sortedAsParam !== 'defect') {
      return res.status(400).json({ error: 'sortedAs must be requirement or defect.' })
    }
    const stateParam = req.query.state
    if (stateParam !== undefined && stateParam !== 'open' && stateParam !== 'closed') {
      return res.status(400).json({ error: 'state must be open or closed.' })
    }
    const sortedAs: 'requirement' | 'defect' | undefined = sortedAsParam
    const state: 'open' | 'closed' | undefined = stateParam
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const binding = app.issueSource
    if (!binding) {
      return res.status(409).json({ error: "This app isn't connected to an issue tracker yet." })
    }
    const boundKeys = binding.projectKeys ?? []
    // Guard against an unscoped query: with no bound projects, the JQL
    // would omit the project clause and return EVERY project the workspace
    // credential can see. A valid binding always has ≥1
    // project (the PATCH validator requires it); this is defense-in-depth.
    if (boundKeys.length === 0) {
      return res.status(409).json({ error: "This app's issue-tracker binding has no projects." })
    }
    let projectKeys = boundKeys
    const filter = req.query.projectKey ? String(req.query.projectKey) : undefined
    if (filter) {
      if (!boundKeys.includes(filter)) {
        return res.status(403).json({ error: `This app isn't bound to project ${filter}.` })
      }
      projectKeys = [filter]
    }
    // Restrict to the app's sorted issues — the browser only
    // surfaces requirements and defects. With NO mapping yet, nothing is
    // sorted, so return an empty page rather than listing every issue in
    // the bound projects. A type tracker narrows the listing to its mapped
    // types; a label tracker lists the projects and sorts afterwards.
    const byLabel = binding.classificationScheme === 'label'
    const scheme = byLabel ? 'label' : 'issueType'
    const mapped = issueBinding.mappedClassifierIds(binding)
    if (mapped.length === 0) {
      return res.json({
        issues: [],
        nextCursor: undefined,
        emptyReason: issueBinding.describeEmptyPage('nothing_sorted', { scheme, hasNextPage: false }),
      })
    }
    // A type tracker narrows its listing to that side's types. A label
    // tracker lists everything and keeps that side after sorting, below.
    // A side with nothing set lists nothing.
    const listedIds = sortedAs ? issueBinding.mappedClassifierIds(binding, sortedAs) : mapped
    if (listedIds.length === 0) return res.json({ issues: [], nextCursor: undefined })
    // A filter saved before the text checks existed may still be bad.
    // Refuse it here with the plain reason rather than calling the tracker.
    const filterRefusal = binding.scopeFilter
      ? await issueBinding.checkScopeFilterForConnection(binding.connectionId, workspaceId, binding.scopeFilter)
      : null
    if (filterRefusal) return res.status(400).json({ error: filterRefusal })
    const cursor = req.query.cursor ? String(req.query.cursor) : undefined
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 100)
    // The search box's text: an issue number or key, or words from a title.
    // Plain text, not a query; each tracker turns it into terms that can
    // only narrow what the projects, types and filter already allow.
    const text = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : ''
    let page: Awaited<ReturnType<typeof issueBinding.listIssues>>
    try {
      page = await issueBinding.listIssues(binding.connectionId, workspaceId, {
        projectKeys,
        issueTypeIds: byLabel ? undefined : listedIds,
        cursor,
        limit,
        // Apply the binding's saved scope filter so the browser shows exactly
        // the set that will import + sync — one filter, all three paths.
        rawFilter: binding.scopeFilter,
        ...(text ? { text } : {}),
        ...(state ? { state } : {}),
      })
    } catch (err) {
      // The tracker asked to wait (GitHub allows 30 searches a minute): say
      // so plainly, so the list can show it and keep the person's picks.
      const busy = await issueBinding.searchBusyMessage(binding.connectionId, workspaceId, err)
      if (busy) return res.status(429).json({ error: busy })
      throw err
    }
    if (page === null) return res.status(404).json({ error: 'issue-tracker connection not found' })
    // Each issue carries how the shared rule sorts it, and issues it sorts
    // nowhere are left off, as a type tracker's listing leaves them off.
    // With Sorted as set, only that side stays, so an issue with both a
    // requirement and a defect label shows only when it is unset. This
    // runs page by page: a page can come back short or empty and still
    // carry the next page's cursor.
    const issues = page.issues
      .map((issue) => ({ ...issue, sortedAs: issueBinding.classifyExternalIssue(issue, binding) }))
      .filter((issue) => issue.sortedAs !== 'none' && (!sortedAs || issue.sortedAs === sortedAs))
    // An empty page says why, as far as this one page can show.
    let emptyReason: issueBinding.EmptyIssueListReason | undefined
    if (issues.length === 0) {
      const code = issueBinding.emptyPageReason({
        scheme,
        sortedCount: mapped.length,
        laterPage: cursor !== undefined,
        searched: text.length > 0,
        filtered: Boolean(binding.scopeFilter),
        readCount: page.issues.length,
        hasNextPage: page.nextCursor !== undefined,
        quickFiltered: Boolean(sortedAs || state),
      })
      if (code) {
        const countWithoutFilter = code === 'filter_matches_none'
          ? await countIssuesWithoutFilter(binding.connectionId, workspaceId, projectKeys, mapped)
          : undefined
        emptyReason = issueBinding.describeEmptyPage(code, {
          scheme,
          hasNextPage: page.nextCursor !== undefined,
          countWithoutFilter,
        })
      }
    }
    return res.json({ ...page, issues, ...(emptyReason ? { emptyReason } : {}) })
  } catch (err) {
    // A page value for other repositories, or a garbled one: refused, not followed.
    if (err instanceof InvalidCursorError) return res.status(400).json({ error: err.message })
    console.error('GET /applications/%s/issue-source/issues failed:', req.params.id, err)
    return res.status(502).json({ error: 'the issue tracker request failed' })
  }
})

// ── Issue import + status ─────────────────────────────────────────────────

interface ImportIssueInput {
  externalId: string
  displayKey: string
  projectId: string
  projectKey: string
  issueType: string
  /** The issue's label ids as browsed; the import replaces them with what
   * it reads. */
  issueLabelIds?: string[]
  /** Finds the issue after a rename, when the tracker gave one. */
  readHandle?: string
  revisionToken: string
  /** Optional summary snapshot — stored on the outbox so the Slice 3
   * coverage gap list can show a zero-candidate story's text. */
  summary?: string
}

/** Import selected issues → enqueue one ingest job per issue and return
 * IMMEDIATELY (per-issue progress reads from the status route below). The
 * connection + provider come from the app binding; each issue's project
 * must be within the app's bound set (an authorization check). Trigger-agnostic: this
 * route and a future sync both call `enqueueIssueIngest`. */
router.post('/:id/issue-source/import', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app) return res.status(404).json({ error: 'Application not found' })
    const binding = app.issueSource
    if (!binding) return res.status(409).json({ error: "This app isn't connected to an issue tracker yet." })

    const raw = ((req.body ?? {}) as { issues?: unknown }).issues
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ error: 'issues must be a non-empty array' })
    }
    // Provider comes from the bound connection, not the request.
    const connection = await issueTrackersRepo.findOneByIdInWorkspace(binding.connectionId, workspaceId)
    if (!connection) return res.status(409).json({ error: 'The bound issue-tracker connection no longer exists.' })

    const boundKeys = new Set(binding.projectKeys ?? [])
    // Enqueue every selected issue in parallel — each enqueue is a small
    // outbox insert, so the import stays fast even for a large selection
    // (serial awaits would make latency scale with N and undermine the
    // "returns immediately" contract). Promise.all preserves order.
    const triggeredByUserId = req.user?.id
    const results = await Promise.all(
      (raw as ImportIssueInput[]).map(async (item) => {
        if (
          !item || typeof item.externalId !== 'string' || typeof item.displayKey !== 'string' ||
          typeof item.projectId !== 'string' || typeof item.projectKey !== 'string' ||
          typeof item.issueType !== 'string' || typeof item.revisionToken !== 'string'
        ) {
          return { externalId: String(item?.externalId ?? '?'), result: 'rejected', reason: 'malformed issue' }
        }
        // Authz: only issues in the app's bound projects can be imported.
        if (!boundKeys.has(item.projectKey)) {
          return { externalId: item.externalId, result: 'rejected', reason: `project ${item.projectKey} is not bound to this app` }
        }
        const outcome = await enqueueIssueIngest({
          workspaceId,
          applicationId: appId,
          provider: connection.provider,
          connectionId: binding.connectionId,
          projectId: item.projectId,
          externalId: item.externalId,
          displayKey: item.displayKey,
          issueType: item.issueType,
          ...(Array.isArray(item.issueLabelIds) && item.issueLabelIds.every((l) => typeof l === 'string')
            ? { issueLabelIds: item.issueLabelIds }
            : {}),
          ...(typeof item.readHandle === 'string' && item.readHandle ? { readHandle: item.readHandle } : {}),
          revisionToken: item.revisionToken,
          summary: typeof item.summary === 'string' ? item.summary : undefined,
          triggeredByUserId,
        })
        return { externalId: item.externalId, result: outcome.kind, ...(outcome.reason ? { reason: outcome.reason } : {}) }
      }),
    )
    return res.status(202).json({ results })
  } catch (err) {
    console.error('POST /applications/%s/issue-source/import failed:', req.params.id, err)
    return res.status(500).json({ error: 'failed to start the import' })
  }
})

/** Per-issue import status (the frontend polls this after firing an
 * import). `externalIds` is a comma-separated list. */
router.get('/:id/issue-source/import-status', requireWorkspacePermission('applications.write'), async (req, res) => {
  try {
    const appId = String(req.params.id)
    const workspaceId = String(req.workspaceId)
    const app = await applicationRepo.findOneByIdInWorkspace(appId, workspaceId)
    if (!app || !app.issueSource) {
      return res.status(404).json({ error: 'Application not found or not connected to an issue tracker' })
    }
    const connection = await issueTrackersRepo.findOneByIdInWorkspace(app.issueSource.connectionId, workspaceId)
    if (!connection) return res.json([])
    const externalIds = String(req.query.externalIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const statuses = await issueIngestOutbox.getLatestStatusForIssues(
      appId, connection.provider, app.issueSource.connectionId, externalIds,
    )
    return res.json(statuses)
  } catch (err) {
    console.error('GET /applications/%s/issue-source/import-status failed:', req.params.id, err)
    return res.status(500).json({ error: 'failed to read import status' })
  }
})

export default router
