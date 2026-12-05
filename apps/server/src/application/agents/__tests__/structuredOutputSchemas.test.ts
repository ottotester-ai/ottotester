/**
 * Every structured-output schema, in the form a provider actually receives.
 *
 * The gate sends each structured-output schema in strict form
 * (`strictOutputSchema.ts`). OpenAI's strict mode refuses a whole call over
 * one optional field, and the proposer shipped one that failed on every
 * OpenAI model while passing every test, because nothing looked at the
 * converted form.
 *
 * Checks:
 *   - each schema `callLlm` is handed as `schema`, converted by the gate,
 *     meets the strict rules at every depth;
 *   - the list below is every such schema, found by reading every
 *     `callLlm` call in the source, so a new one cannot skip this file;
 *   - tool input schemas (the auditor and dedup judges submit through a
 *     forced tool call, not structured output) are NOT converted by the
 *     gate, which is safe only because no adapter sends tools in strict
 *     mode. That is pinned below, so an adapter upgrade that starts doing
 *     it fails here rather than in production;
 *   - the proposer's schema, sent through the real OpenRouter, OpenAI,
 *     Anthropic and Google adapters with the network faked, the way the
 *     gate sends it (`generateText` with `Output.object`), builds a
 *     request carrying the schema, and the faked answer, nulls and all,
 *     reads back as if the fields had been left out;
 *   - every schema in the list, sent the same way through the OpenAI
 *     adapter, goes out strict (its default from AI SDK 7) and a minimal
 *     answer comes back as an object the original schema accepts.
 *
 * The LLM gate module is mocked only to skip its heavy imports; the
 * conversion lives in its own module and runs for real.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { generateText, Output, tool } from 'ai'
import { z } from 'zod'

vi.mock('@server/infrastructure/llm/index.js', () => ({
  callLlm: vi.fn(),
  isPermanentModelError: vi.fn(),
}))

const { toStrictOutputSchema } = await import('@server/infrastructure/llm/strictOutputSchema.js')
const { chatModel } = await import('@server/infrastructure/llm/modelClients.js')
const { ProposerOutputSchema, DocumentPartsOutputSchema, ExistingTestsOutputSchema } = await import('@server/application/candidateProposer/proposeCandidates.js')
const { RefinerOutputSchema } = await import('@server/application/candidateProposer/refineCandidates.js')

/** Keyed by the identifier the source passes to `callLlm` as `schema`. */
const SCHEMAS: Record<string, unknown> = {
  ProposerOutputSchema,
  DocumentPartsOutputSchema,
  ExistingTestsOutputSchema,
  RefinerOutputSchema,
}

const REFUSED_KEYWORDS = ['minLength', 'maxLength', 'default', 'patternProperties', 'propertyNames']

type Json = Record<string, unknown>
/** The schema as the gate sends it. Asserts there IS one, so a conversion
 * that stopped happening fails here instead of every check below passing
 * on nothing. */
const wireOf = (s: unknown): Json => {
  const wire = (toStrictOutputSchema(s) as { jsonSchema?: Json }).jsonSchema
  expect(wire, 'the gate converts this schema').toBeTypeOf('object')
  expect(wire!.properties, 'the converted schema lists its fields').toBeTypeOf('object')
  return wire!
}

/** Every way the node breaks the strict rules, with where. */
function strictProblems(node: unknown, at = '(root)'): string[] {
  if (Array.isArray(node)) return node.flatMap((n, i) => strictProblems(n, `${at}[${i}]`))
  if (!node || typeof node !== 'object') return []
  const n = node as Json
  const out: string[] = []
  for (const k of REFUSED_KEYWORDS) if (k in n) out.push(`${at}: sends "${k}"`)
  if (n.properties) {
    const keys = Object.keys(n.properties as Json)
    const required = new Set((n.required as string[]) ?? [])
    for (const k of keys) if (!required.has(k)) out.push(`${at}.${k}: not required`)
    if (n.additionalProperties !== false) out.push(`${at}: allows extra properties`)
  } else if (n.type === 'object') {
    out.push(`${at}: an object with no listed properties`)
  }
  for (const [k, v] of Object.entries(n)) {
    if (k === 'properties') {
      for (const [p, child] of Object.entries(v as Json)) out.push(...strictProblems(child, `${at}.${p}`))
    } else if (typeof v === 'object') {
      out.push(...strictProblems(v, `${at}/${k}`))
    }
  }
  return out
}

describe('every structured-output schema, as sent', () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    it(`${name} meets the strict rules`, () => {
      expect(strictProblems(wireOf(schema)), name).toEqual([])
    })
  }
})

describe('the list above', () => {
  it('is every schema any `callLlm` call passes as `schema`', async () => {
    // Read with the TypeScript parser, not a pattern, so an inline schema,
    // a shorthand `schema,` or `schema: x.y` cannot slip past. Any form
    // other than a plain name is reported, because this file cannot check
    // a schema it cannot name.
    const src = path.resolve(import.meta.dirname, '../../..')
    const found = new Set<string>()
    const unreadable: string[] = []
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name !== '__tests__' && e.name !== 'node_modules') await walk(full)
          continue
        }
        if (!e.name.endsWith('.ts')) continue
        const text = await readFile(full, 'utf8')
        if (!text.includes('callLlm')) continue
        const file = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true)
        const where = (n: ts.Node) =>
          `${path.relative(src, full)}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`
        const visit = (n: ts.Node): void => {
          if (ts.isCallExpression(n)) {
            const callee = n.expression
            const name = ts.isIdentifier(callee)
              ? callee.text
              : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
            const arg = n.arguments[0]
            if (name === 'callLlm' && arg && ts.isObjectLiteralExpression(arg)) {
              const prop = arg.properties.find(
                (p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === 'schema',
              )
              if (prop && ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.initializer)) {
                found.add(prop.initializer.text)
              } else if (prop) {
                unreadable.push(`${where(prop)}: ${prop.getText()}`)
              }
            }
          }
          ts.forEachChild(n, visit)
        }
        visit(file)
      }
    }
    await walk(src)
    expect(unreadable, 'pass the schema to callLlm by name so it can be checked here').toEqual([])
    expect([...found].sort()).toEqual(Object.keys(SCHEMAS).sort())
  })
})

describe('tool input schemas', () => {
  // The gate converts only structured-output schemas. A tool's input schema
  // goes out as written, optional fields and all, which is safe only while
  // no adapter marks tools strict. If one starts to, the auditor and dedup
  // judges break on that provider the way the proposer did, and the fix is
  // to convert tool schemas in the gate too.
  const probe = tool({
    description: 'submit',
    inputSchema: z.object({ verdict: z.string(), note: z.string().optional() }),
  })

  for (const [supplier, model] of [['openrouter', 'openai/gpt-6-luna'], ['openai', 'gpt-6-luna']] as const) {
    it(`are not sent strict by the ${supplier} adapter`, async () => {
      const net = fakeNetwork()
      await generateText({
        model: chatModel(supplier, model, config),
        tools: { submit: probe },
        prompt: 'judge',
      })
      const tools = net.sent().body.tools as Array<{ function: { strict?: boolean; parameters: Json } }>
      expect(tools).toHaveLength(1)
      expect(tools[0]!.function.strict).not.toBe(true)
      // And it really is the unconverted schema, so the line above is
      // what keeps it accepted.
      expect(tools[0]!.function.parameters.required).toEqual(['verdict'])
    })
  }
})

// ── The real adapters, network faked ─────────────────────────────

/** What the model "answers": every formerly-optional field set to null. */
const ANSWER = {
  candidates: [
    {
      name: 'Search patents by keyword',
      description: 'Catches a search that ignores the keyword.',
      intent: 'happy-path',
      preconditions: null,
      steps: [
        { perform: 'Enter "solar" and press Search', expect: [{ kind: 'freeform', description: 'results list appears' }] },
        { perform: null, expect: [{ kind: 'freeform', description: 'every result mentions solar' }] },
      ],
      tags: ['search'],
      sourceSectionTitle: null,
    },
  ],
  backgroundContext: null,
}

/** What the caller must get: the same as if those fields were left out. */
const EXPECTED = {
  candidates: [
    {
      name: 'Search patents by keyword',
      description: 'Catches a search that ignores the keyword.',
      intent: 'happy-path',
      steps: [
        { perform: 'Enter "solar" and press Search', expect: [{ kind: 'freeform', description: 'results list appears' }] },
        { expect: [{ kind: 'freeform', description: 'every result mentions solar' }] },
      ],
      tags: ['search'],
    },
  ],
  backgroundContext: '',
}

const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
const chatCompletion = (content: string) => ({
  id: 'x', object: 'chat.completion', created: 0, model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage,
})

/** Answers in whatever shape the adapter's request asked for. */
function fakeResponse(url: string, body: Json, answer: unknown = ANSWER): unknown {
  const text = JSON.stringify(answer)
  if (url.includes(':generateContent')) {
    return {
      candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    }
  }
  if (url.endsWith('/messages')) {
    const tool = (body.tools as Array<{ name: string }> | undefined)?.[0]
    return {
      id: 'x', type: 'message', role: 'assistant', model: 'm',
      content: tool
        ? [{ type: 'tool_use', id: 't', name: tool.name, input: answer }]
        : [{ type: 'text', text }],
      stop_reason: tool ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    }
  }
  return chatCompletion(text)
}

function fakeNetwork(answer?: unknown): { sent: () => { url: string; body: Json } } {
  let last: { url: string; body: Json } | undefined
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: string }) => {
    const url = String(input)
    const body = JSON.parse(init?.body ?? '{}') as Json
    last = { url, body }
    return new Response(JSON.stringify(fakeResponse(url, body, answer)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  return { sent: () => last! }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const config = { apiKey: 'test-key', baseURL: 'http://fake.test/v1' }

async function propose(supplier: Parameters<typeof chatModel>[0], model: string) {
  const net = fakeNetwork()
  const result = await generateText({
    model: chatModel(supplier, model, config),
    output: Output.object({ schema: toStrictOutputSchema(ProposerOutputSchema) }),
    prompt: 'propose',
  })
  return { object: result.output, ...net.sent() }
}

/** The proposer step's `perform` field, wherever the adapter put the schema. */
function sentPerform(body: Json): Json {
  const find = (node: unknown): Json | undefined => {
    if (!node || typeof node !== 'object') return undefined
    const props = (node as Json).properties as Json | undefined
    if (props && typeof props === 'object' && 'perform' in props) return props.perform as Json
    for (const v of Object.values(node as Json)) {
      const hit = find(v)
      if (hit) return hit
    }
    return undefined
  }
  const perform = find(body)
  expect(perform, 'the request carries the proposer schema').toBeDefined()
  return perform!
}

describe('the proposer schema through each adapter', () => {
  it('OpenRouter sends it strict, with every field required, and reads nulls back as left out', async () => {
    const { object, body } = await propose('openrouter', 'openai/gpt-6-luna')
    const format = body.response_format as { json_schema: { strict: boolean; schema: Json } }
    expect(format.json_schema.strict).toBe(true)
    expect(strictProblems(format.json_schema.schema)).toEqual([])
    expect(object).toStrictEqual(EXPECTED)
  })

  it('OpenAI builds the request with the schema and reads the answer back the same way', async () => {
    const { object, body } = await propose('openai', 'gpt-6-luna')
    const format = body.response_format as { json_schema: { strict?: boolean; schema: Json } }
    // Strict is the OpenAI adapter's default from AI SDK 7.
    expect(format.json_schema.strict).toBe(true)
    expect(strictProblems(format.json_schema.schema)).toEqual([])
    expect(object).toStrictEqual(EXPECTED)
  })

  it('Anthropic builds the request with the schema and reads the answer back the same way', async () => {
    const { object, body } = await propose('anthropic', 'claude-sonnet-4-5')
    expect(sentPerform(body)).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
    expect(object).toStrictEqual(EXPECTED)
  })

  it('Google takes "or null" as standard JSON Schema and reads the answer back the same way', async () => {
    // The Google adapter from version 4 sends the schema as
    // `responseJsonSchema`, which takes JSON Schema as written, null option
    // included, where the older `responseSchema` needed its own
    // `nullable` flag.
    const { object, url, body } = await propose('google', 'gemini-2.5-flash')
    expect(url).toContain(':generateContent')
    expect((body.generationConfig as Json).responseJsonSchema).toBeDefined()
    expect(sentPerform(body)).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] })
    expect(object).toStrictEqual(EXPECTED)
  })
})

/** A minimal answer a strict schema accepts: null where it allows null, an
 * empty list, an empty string, the first choice, zero or false. */
function minimalAnswer(node: Json): unknown {
  const any = (node.anyOf as Json[] | undefined)
  if (any) return any.some((o) => o.type === 'null') ? null : minimalAnswer(any[0])
  const type = Array.isArray(node.type) ? (node.type.includes('null') ? 'null' : node.type[0]) : node.type
  if (node.enum) return (node.enum as unknown[])[0]
  if (type === 'null') return null
  if (type === 'object') return Object.fromEntries(Object.entries((node.properties as Json) ?? {}).map(([k, v]) => [k, minimalAnswer(v as Json)]))
  if (type === 'array') return []
  if (type === 'string') return ''
  if (type === 'integer' || type === 'number') return 0
  if (type === 'boolean') return false
  return null
}

describe('every structured-output schema through the OpenAI adapter', () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    it(`${name} goes out strict and comes back as an object its own schema accepts`, async () => {
      const net = fakeNetwork(minimalAnswer(wireOf(schema)))
      const result = await generateText({
        model: chatModel('openai', 'gpt-6-luna', config),
        output: Output.object({ schema: toStrictOutputSchema(schema) }),
        prompt: 'go',
      })
      const format = net.sent().body.response_format as { json_schema: { strict?: boolean } }
      expect(format.json_schema.strict).toBe(true)
      expect((schema as z.ZodType).safeParse(result.output).success).toBe(true)
    })
  }
})
