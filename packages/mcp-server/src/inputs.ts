/**
 * The inputs and paths most tool groups share: the workspace and app ids
 * an agent passes, and the API paths built from them.
 *
 * Kept in one place so every group describes a workspace id the same way
 * to the agent, and builds its paths with the same encoding.
 */
import { z } from 'zod'

export const workspaceId = z.string().min(1).describe('The workspace id, from list_workspaces.')
export const appId = z.string().min(1).describe('The app id, from list_apps.')
export const variantId = z.string().min(1).describe('The variant id, from list_variants.')
export const runId = z.string().min(1).describe('The run id, from start_run or list_runs.')

/** The kinds of test OttoTester proposes: the usual path, a refusal, or an
 * unusual case. A proposed test has one; a reference suggests one or more. */
export const TEST_KINDS = ['happy-path', 'negative', 'edge-case'] as const

/** The workspace's part of an API path. */
export const ws = (id: string) => `/api/workspaces/${encodeURIComponent(id)}`

/** An app's part of an API path. */
export const appPath = (workspace: string, app: string) =>
  `${ws(workspace)}/applications/${encodeURIComponent(app)}`
