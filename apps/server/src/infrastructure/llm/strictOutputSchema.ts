/**
 * The form a structured-output schema takes on its way to the model.
 *
 * **What was wrong.** A Zod schema with an optional field converts to a
 * JSON Schema that leaves that field out of `required`. Several providers
 * refuse that outright: OpenAI's strict mode demands every property be
 * listed as required, and the OpenRouter adapter always sends strict mode
 * with no way to turn it off. So any structured call with an optional
 * field failed with HTTP 400 on every OpenAI model reached through
 * OpenRouter, while Claude models, which tolerate it, worked. The
 * candidate proposer was the visible casualty.
 *
 * **What this does.** Every property is sent as required. One that was
 * optional is sent as "this, or null". When the answer comes back, a null
 * in one of those places is removed before the original Zod schema parses
 * it, so the code reading the result sees exactly what it saw when a model
 * simply left the field out. A model that still leaves it out is accepted
 * too, because the original schema does the parsing.
 *
 * **Why here, and not in each schema.** The gate is the one place every
 * structured call passes through, so a schema written next year is
 * covered without its author knowing this rule exists. Rewriting the JSON
 * Schema rather than the Zod schema keeps defaults and transforms out of
 * it: the conversion below reads the input side, the same way the SDK does,
 * and the original schema still runs every default and transform on parse.
 * A schema that is already strict passes through with its shape unchanged.
 *
 * **Keywords dropped from what is sent.** `minLength`, `maxLength` and
 * `default` sit outside the keyword set OpenAI documents for strict mode,
 * and a provider that refuses one refuses the whole call. Removing them
 * from the wire costs nothing: the Zod parse still enforces every one.
 */
import { jsonSchema, type FlexibleSchema } from 'ai'
import { z } from 'zod'

type JsonNode = Record<string, unknown>
type WireSchema = Parameters<typeof jsonSchema>[0]

const DROPPED_KEYWORDS = new Set(['minLength', 'maxLength', 'default'])

/** Same options the SDK uses when it converts a Zod schema itself, so the
 * only difference from today's request is the strictness below. */
const CONVERSION = { target: 'draft-7', io: 'input', reused: 'inline' } as const

const cache = new WeakMap<z.ZodType, FlexibleSchema<unknown>>()

/**
 * The schema to hand the SDK for a structured call.
 *
 * Anything that is not a Zod schema (an SDK `Schema` a caller built itself)
 * is returned unchanged: its author chose its wire form deliberately.
 */
export function toStrictOutputSchema(schema: unknown): FlexibleSchema<unknown> {
  // The gate types `schema` loosely on purpose (see `LlmCallOptions`): a
  // schema that is not Zod is an AI SDK `Schema` already, passed through
  // for the SDK to validate.
  if (!(schema instanceof z.ZodType)) return schema as FlexibleSchema<unknown>
  const hit = cache.get(schema)
  if (hit) return hit

  const original = z.toJSONSchema(schema, CONVERSION) as JsonNode
  const strict = jsonSchema(toStrict(original) as WireSchema, {
    validate: (value) => {
      const parsed = schema.safeParse(stripAddedNulls(value, original))
      return parsed.success
        ? { success: true, value: parsed.data }
        : { success: false, error: parsed.error }
    },
  })
  cache.set(schema, strict)
  return strict
}

/** Every property required, every optional one nullable, no extra
 * properties, and the keywords strict mode refuses removed. */
function toStrict(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toStrict)
  if (!node || typeof node !== 'object') return node
  const src = node as JsonNode
  const out: JsonNode = {}
  for (const [key, value] of Object.entries(src)) {
    // `properties` is a map of field names, not a schema; it is rebuilt
    // below so a field that happens to be called `default` survives.
    if (key === 'properties' || DROPPED_KEYWORDS.has(key)) continue
    out[key] = toStrict(value)
  }
  if (src.properties && typeof src.properties === 'object') {
    const required = new Set((src.required as string[] | undefined) ?? [])
    const props: JsonNode = {}
    for (const [name, child] of Object.entries(src.properties as JsonNode)) {
      const strictChild = toStrict(child)
      props[name] = required.has(name) ? strictChild : { anyOf: [strictChild, { type: 'null' }] }
    }
    out.properties = props
    out.required = Object.keys(props)
    out.additionalProperties = false
  }
  return out
}

/**
 * Remove a null wherever this module made a field nullable, guided by the
 * schema as it was before the rewrite. A field the original schema already
 * required is left alone, null or not, so a schema that genuinely accepts
 * null keeps it.
 */
function stripAddedNulls(value: unknown, node: JsonNode | undefined): unknown {
  if (!node || value === null || typeof value !== 'object') return value
  const shape = branchFor(node, value)
  if (Array.isArray(value)) {
    const items = shape.items as JsonNode | undefined
    return items && typeof items === 'object' && !Array.isArray(items)
      ? value.map((v) => stripAddedNulls(v, items))
      : value
  }
  const props = shape.properties as Record<string, JsonNode> | undefined
  if (!props) return value
  const required = new Set((shape.required as string[] | undefined) ?? [])
  const out: JsonNode = {}
  for (const [name, v] of Object.entries(value as JsonNode)) {
    if (v === null && name in props && !required.has(name)) continue
    out[name] = stripAddedNulls(v, props[name])
  }
  return out
}

/** For a union, the first branch whose kind (object or array) matches the
 * value. Our schemas only use unions of plain values today; this keeps a
 * future union of objects from silently skipping the null removal. */
function branchFor(node: JsonNode, value: object): JsonNode {
  const anyOf = node.anyOf as JsonNode[] | undefined
  if (!Array.isArray(anyOf)) return node
  const want = Array.isArray(value) ? 'array' : 'object'
  return (
    anyOf.find((b) => b?.type === want || (want === 'object' ? b?.properties : b?.items)) ?? node
  )
}
