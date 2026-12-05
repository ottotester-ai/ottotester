/**
 * Shared per-agent model sub-schemas.
 *
 * Extracted into a leaf module so multiple models — `AppSettings`
 * (global tier), `Plan` (tier defaults), and `OrganizationSettings`
 * (`entitlementOverride.agentModels`) — can reuse the EXACT same
 * Mongoose sub-schema for their per-agent `{ provider, model,
 * temperature }` maps without one model importing another model's
 * runtime exports. `Plan`/`OrganizationSettings` importing the schema
 * *value* directly from `AppSettings` closed a circular import (the
 * schema came back `undefined` at schema-construction time); this leaf
 * imports only `mongoose`, so it can never participate in such a cycle.
 *
 * The `IAgentModelOverride` / `IAgentModelDefaults` interfaces stay in
 * `AppSettings.ts` as their canonical home and are imported here
 * type-only (erased at runtime — no runtime edge back to AppSettings).
 */
import { Schema } from 'mongoose'
import type { IAgentModelOverride, IAgentModelDefaults } from './AppSettings.js'

export const AgentModelOverrideSchema = new Schema<IAgentModelOverride>({
  provider: { type: String },
  model: { type: String },
  temperature: { type: Number },
}, { _id: false })

export const AgentModelDefaultsSchema = new Schema<IAgentModelDefaults>({
  planner: { type: AgentModelOverrideSchema },
  generator: { type: AgentModelOverrideSchema },
  healer: { type: AgentModelOverrideSchema },
  analyzer: { type: AgentModelOverrideSchema },
  auditor: { type: AgentModelOverrideSchema },
  scanner: { type: AgentModelOverrideSchema },
  proposer: { type: AgentModelOverrideSchema },
  refiner: { type: AgentModelOverrideSchema },
  dedupJudge: { type: AgentModelOverrideSchema },
}, { _id: false })
