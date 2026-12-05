/**
 * syncModelPricing — push `bi.modelPricing` rows into Phoenix as
 * custom generative-model rate cards.
 *
 * Source of truth is `bi.modelPricing` in `ottotester_bi`. Phoenix is
 * the mirror: this script reads each row from Mongo and upserts a
 * matching `GenerativeModel` entry via Phoenix's GraphQL API. Run
 * after editing pricing in Mongo, or on a fresh Phoenix install to
 * bootstrap all rate cards without manual UI clicks.
 *
 * Idempotent — re-running is safe. Existing entries are matched by
 * `namePattern` and updated; new ones are created. Phoenix
 * unreachable is logged and the script exits non-zero, but Mongo is
 * not rolled back (the canonical state is in Mongo regardless).
 *
 * Usage:
 *   pnpm tsx apps/server/src/scripts/syncModelPricing.ts
 *
 * Env requirements:
 *   MONGODB_BI_URI    — defaults to mongodb://localhost:27017/ottotester_bi
 *   PHOENIX_ENDPOINT  — defaults to http://localhost:6006
 *   PHOENIX_API_KEY   — optional Bearer token (production only;
 *                       dev Phoenix runs in no-auth mode)
 */
import 'dotenv/config'
import { connectBiDB, disconnectBiDB } from '@server/db/biConnection.js'
import { getMetricsRepository } from '@server/infrastructure/bi/index.js'
import type { IModelPricing } from '@server/db/biModels/ModelPricing.js'

interface PhoenixModel {
  id: string
  name: string
  namePattern: string
  provider: string | null
}

/** Escape regex metacharacters for Phoenix's `namePattern` (Phoenix
 * matches as regex against `llm.model_name`). Without escaping, the
 * `.` in `claude-3.5-sonnet` matches any character — so a span with
 * `claude-3X5-sonnet` would falsely match. Mirrors the standard
 * "escape user input for regex" pattern. */
function escapeRegexForPhoenix(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Build the dedup key used to match Phoenix entries against Mongo
 * rows. Keying by `(namePattern, provider)` honors the unique
 * compound on `bi.modelPricing` so per-provider rows stay distinct
 * (two rows with the same pattern but different providers get
 * mapped to different Phoenix entries). Provider `null` (any-
 * provider) and Phoenix's missing-provider state both map to the
 * empty string so they collide deterministically. */
function dedupKey(namePattern: string, provider: string | null): string {
  return `${namePattern}|${provider ?? ''}`
}

async function phoenixGraphql<T>(
  endpoint: string,
  apiKey: string | undefined,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
  const res = await fetch(`${endpoint}/graphql`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
  })
  if (!res.ok) {
    throw new Error(`Phoenix GraphQL HTTP ${res.status}: ${await res.text()}`)
  }
  const body = (await res.json()) as { data?: T; errors?: { message: string }[] }
  if (body.errors?.length) {
    throw new Error(`Phoenix GraphQL errors: ${body.errors.map(e => e.message).join('; ')}`)
  }
  if (!body.data) throw new Error('Phoenix GraphQL returned no data')
  return body.data
}

async function listPhoenixModels(endpoint: string, apiKey: string | undefined): Promise<PhoenixModel[]> {
  const data = await phoenixGraphql<{ generativeModels: PhoenixModel[] }>(
    endpoint,
    apiKey,
    '{ generativeModels { id name namePattern provider } }',
    {},
  )
  return data.generativeModels
}

function buildCosts(row: IModelPricing): Array<{ tokenType: string; kind: 'PROMPT' | 'COMPLETION'; costPerMillionTokens: number }> {
  // Phoenix expects dollars per 1M tokens; we store integer cents
  // per 1M. Divide by 100. The conversion is lossless because cents
  // are already integer-precision in Phoenix's float schema.
  return [
    { tokenType: 'input', kind: 'PROMPT', costPerMillionTokens: row.inputCentsPer1M / 100 },
    { tokenType: 'output', kind: 'COMPLETION', costPerMillionTokens: row.outputCentsPer1M / 100 },
  ]
}

async function syncRow(
  endpoint: string,
  apiKey: string | undefined,
  row: IModelPricing,
  existingByKey: Map<string, PhoenixModel>,
): Promise<'created' | 'updated'> {
  const costs = buildCosts(row)
  // Mongo stores the canonical spec verbatim; Phoenix needs it
  // regex-escaped so `.` matches a literal dot. The display name
  // stays unescaped for human readability.
  const phoenixNamePattern = escapeRegexForPhoenix(row.namePattern)
  const existing = existingByKey.get(dedupKey(row.namePattern, row.provider))
  if (existing) {
    await phoenixGraphql(
      endpoint,
      apiKey,
      'mutation U($input: UpdateModelMutationInput!) { updateModel(input: $input) { model { id name } } }',
      {
        input: {
          id: existing.id,
          name: row.namePattern,
          namePattern: phoenixNamePattern,
          provider: row.provider,
          costs,
          startTime: row.effectiveFrom.toISOString(),
        },
      },
    )
    return 'updated'
  }
  await phoenixGraphql(
    endpoint,
    apiKey,
    'mutation C($input: CreateModelMutationInput!) { createModel(input: $input) { model { id name } } }',
    {
      input: {
        name: row.namePattern,
        namePattern: phoenixNamePattern,
        provider: row.provider,
        costs,
        startTime: row.effectiveFrom.toISOString(),
      },
    },
  )
  return 'created'
}

async function main(): Promise<void> {
  const endpoint = (process.env.PHOENIX_ENDPOINT ?? 'http://localhost:6006').replace(/\/+$/, '')
  const apiKey = process.env.PHOENIX_API_KEY?.trim() || undefined

  console.log(`[syncModelPricing] Phoenix: ${endpoint}`)
  console.log(`[syncModelPricing] Mongo (BI): ${process.env.MONGODB_BI_URI ?? '(default)'}`)

  await connectBiDB()
  try {
    const repo = getMetricsRepository()
    const rows = await repo.listModelPricing()
    console.log(`[syncModelPricing] ${rows.length} pricing row(s) in bi.modelPricing`)

    const existingModels = await listPhoenixModels(endpoint, apiKey)
    const existingByKey = new Map<string, PhoenixModel>()
    for (const m of existingModels) {
      // Phoenix stores the regex-escaped pattern, but operators may
      // have created entries from the UI with unescaped values. We
      // try both keyings so existing entries match regardless of
      // which path created them.
      const escapedKey = dedupKey(m.namePattern, m.provider)
      if (!existingByKey.has(escapedKey)) existingByKey.set(escapedKey, m)
      const unescapedKey = dedupKey(
        m.namePattern.replace(/\\([.*+?^${}()|[\]\\])/g, '$1'),
        m.provider,
      )
      if (!existingByKey.has(unescapedKey)) existingByKey.set(unescapedKey, m)
    }

    let created = 0
    let updated = 0
    let failed = 0
    for (const row of rows) {
      try {
        const outcome = await syncRow(endpoint, apiKey, row, existingByKey)
        if (outcome === 'created') created++
        else updated++
      } catch (err) {
        failed++
        console.error(
          `[syncModelPricing] failed for ${row.namePattern} (${row.provider ?? 'any-provider'}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    console.log(
      `[syncModelPricing] done: ${created} created, ${updated} updated, ${failed} failed`,
    )
    if (failed > 0) process.exitCode = 1
  } finally {
    await disconnectBiDB()
  }
}

main().catch(err => {
  console.error('[syncModelPricing] fatal:', err)
  process.exit(1)
})
