/**
 * Make a Test Data Set from a form's JSON Schema.
 *
 * Domain layer and pure: files in, a plan out, nothing saved. It sits
 * beside `csvImport.ts`, the other file importer for a Set. The route
 * reads the plan to show a preview, and the repository saves what it
 * builds (`createTestDataSet` for a new Set, `updateFromFormSchema` for an
 * update).
 *
 * What it reads is standard JSON Schema (draft 2020-12 or draft-07; a file
 * that names no draft is read as 2020-12). Nothing here names one app. A
 * file can be the schema itself, or hold one inside it, such as an API
 * response: the schema is the shallowest object with `properties`,
 * `$schema` or `type: "object"`, and two at that depth make the file
 * ambiguous.
 *
 * A file it can't read in full is refused with the reason, never partly
 * read: a Set missing fields would look complete and isn't. References
 * are followed only inside the uploaded files, so the server never fetches
 * a URL.
 *
 * Column names are the field's path joined with `--`, a list item as
 * `[0]`. Row values live in a map keyed by column name, which can't hold a
 * dot, and labels repeat and change between versions.
 */

import type {
  FormFieldIdPattern,
  ITestDataSetColumn,
  ITestDataSetFormField,
  ITestDataSetRow,
  TestDataSetColumnType,
} from '@server/db/models/TestDataSet.js'
import { realisticValueByName } from './realisticValues.js'

/** Largest file the importer reads. */
export const MAX_FORM_SCHEMA_FILE_BYTES = 2 * 1024 * 1024
/** Largest a form's files may be together: its own file and every file
 * its references use. The Set keeps them all, and a stored Set must stay
 * well under the database's 16 MB limit for one record, with room for its
 * rows. The request size limit alone doesn't hold this: it may change. */
export const MAX_FORM_SCHEMA_SOURCE_BYTES = 4 * 1024 * 1024
/** Deepest nesting of groups and lists a form may have. */
export const MAX_FORM_SCHEMA_DEPTH = 10
/** Most fields one form may have. */
export const MAX_FORM_SCHEMA_FIELDS = 500
/** A backstop on the work one file can cause, so a schema whose
 * references fan out can't stall the server. */
const MAX_NODES_VISITED = 50_000

const LEFT_OUT = 'This file will be left out.'

/** One uploaded file, as text. */
export interface FormSchemaUpload {
  name: string
  text: string
}

/** One part of a field's path: a property name, followed by `[0]` when it
 * is a list whose first item the field sits in. */
export interface FormPathSegment {
  name: string
  listItem?: boolean
}

/** One field a person fills in, as the importer read it. */
export interface FormFieldPlan {
  /** The column name: the path joined with `--`, a list item as `[0]`. */
  column: string
  segments: FormPathSegment[]
  type: TestDataSetColumnType
  label?: string
  required?: 'always' | 'someAnswers'
  requiredWhen?: string
  /** Each answer that makes it required, as alternatives: in words, and
   * as data (each field's column and its value) when the schema names it
   * plainly. A field two branches require has two. */
  requiredWhenAnswers?: FormCondition[]
  maxLength?: number
  minLength?: number
  minimum?: number
  maximum?: number
  allowedValues?: string[]
  format?: string
  /** Cells that always stay blank: a file the test uploads itself, or an
   * id the app assigns (format `uuid`), even when an example gives one. */
  blank?: 'file' | 'appAssignedId'
  /** The schema gives the field no type, so it gets a text column. */
  untyped?: boolean
  default?: string
  /** The field's own first example. */
  example?: string
}

/** A form the importer read in full. */
export interface ReadForm {
  /** The file's position in the upload, which tells apart two files with
   * one name, such as two `json_schema.json`. */
  fileIndex: number
  fileName: string
  /** The schema sat inside a larger file, such as an API response. */
  foundInside: boolean
  formId?: string
  /** The form's name in its file: the schema's `title`, else a name
   * beside it. */
  formName?: string
  version?: string
  /** The Set name the preview starts with: the form's name, else the
   * file's name. */
  suggestedSetName: string
  fields: FormFieldPlan[]
  /** Lists, whose first item alone gets columns, by path. */
  lists: Array<{ column: string; maxItems?: number }>
  /** The schema's whole-form examples, each as column → value. */
  examples: Array<Record<string, string>>
  /** Every uploaded file the schema uses, its own file first. */
  sourceFiles: FormSchemaUpload[]
}

export interface FormSchemaRefusal {
  fileIndex: number
  fileName: string
  /** Plain sentences, ending with what happens to the file. */
  reason: string
}

export interface ReadFormSchemasResult {
  forms: ReadForm[]
  refused: FormSchemaRefusal[]
  /** Files with no form of their own that a form in the batch uses, such
   * as a file of shared definitions. */
  supporting: Array<{ fileIndex: number; fileName: string; usedBy: string[] }>
}

// ── Reading files ─────────────────────────────────────────────────

type Json = unknown
type JsonObject = Record<string, unknown>

function isObject(v: Json): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function looksLikeSchema(v: Json): v is JsonObject {
  return isObject(v) && (isObject(v.properties) || typeof v.$schema === 'string' || v.type === 'object')
}

/** The schema in a parsed file: the file itself, else the shallowest
 * object that looks like one. Its parent object is returned too, for an
 * id, name or version written beside it. Reusable parts under `$defs` or
 * `definitions` are never the form, so a file of shared definitions holds
 * none. */
function findSchema(doc: Json): { schema: JsonObject; parent?: JsonObject } | 'none' | 'ambiguous' {
  if (looksLikeSchema(doc)) return { schema: doc }
  let level: Array<{ value: Json; parent?: JsonObject }> = [{ value: doc }]
  for (let depth = 0; depth < 20 && level.length > 0; depth++) {
    const next: Array<{ value: Json; parent?: JsonObject }> = []
    for (const { value } of level) {
      const children = Array.isArray(value)
        ? value
        : isObject(value)
          ? Object.entries(value).filter(([k]) => k !== '$defs' && k !== 'definitions').map(([, v]) => v)
          : []
      for (const child of children) next.push({ value: child, parent: isObject(value) ? value : undefined })
    }
    const found = next.filter((n) => looksLikeSchema(n.value))
    if (found.length > 1) return 'ambiguous'
    if (found.length === 1) return { schema: found[0].value as JsonObject, parent: found[0].parent }
    level = next
  }
  return 'none'
}

function scalarText(v: Json): string | undefined {
  if (typeof v === 'string' && v.trim() !== '') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return undefined
}

/** The first of `keys` on `obj` that holds text or a number. */
function firstText(obj: JsonObject | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const k of keys) {
    const t = scalarText(obj[k])
    if (t !== undefined) return t
  }
  return undefined
}

interface ParsedFile {
  index: number
  name: string
  text: string
  doc: Json
  schema?: JsonObject
  parent?: JsonObject
  problem?: 'notJson' | 'tooBig' | 'none' | 'ambiguous'
}

function parseFile(file: FormSchemaUpload, index: number): ParsedFile {
  const base: ParsedFile = { index, name: file.name, text: file.text, doc: undefined }
  if (Buffer.byteLength(file.text, 'utf8') > MAX_FORM_SCHEMA_FILE_BYTES) return { ...base, problem: 'tooBig' }
  let doc: Json
  try {
    doc = JSON.parse(file.text)
  } catch {
    return { ...base, problem: 'notJson' }
  }
  const found = findSchema(doc)
  if (found === 'none' || found === 'ambiguous') return { ...base, doc, problem: found }
  return { ...base, doc, schema: found.schema, parent: found.parent }
}

function baseName(ref: string): string {
  const noQuery = ref.split(/[?#]/)[0]
  const parts = noQuery.split(/[\\/]/)
  return parts[parts.length - 1]
}

// ── Resolving references and merging ──────────────────────────────

/** Where a schema node lives: its file, and the object a `#` pointer in
 * it is read against. */
interface Ctx {
  file: ParsedFile
  root: Json
}

interface Located {
  node: Json
  ctx: Ctx
  /** The references followed to reach this node, to catch a loop. */
  stack: string[]
  /** The node sits in an `if`/`then`/`else` branch, so what it requires
   * holds only for some answers, and its rules add to a field's own rather
   * than replace them. `when` names the answer, when the `if` says it
   * plainly. Children inherit it. */
  conditional?: FormCondition
}

/** One answer as data: each field, by its column, and the value it must
 * have, all together. */
export type FormAnswer = Array<{ path: string; value: string }>

/** One answer that makes a field required for some answers: in words, and
 * as data when the schema names it plainly. */
export interface FormCondition {
  when?: string
  answer?: FormAnswer
}

/** Alternatives, each once. */
function distinct(list: readonly FormCondition[]): FormCondition[] {
  const seen = new Set<string>()
  return list.filter((c) => {
    const key = JSON.stringify(c)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** A schema node with its references followed and its `allOf` merged. */
interface Resolved {
  keywords: JsonObject
  properties: Map<string, Located[]>
  required: Set<string>
  /** Fields required only after certain answers: a branch's `required`,
   * with the answer in words when known. */
  someRequired: Map<string, FormCondition[]>
  conditionals: Array<{ if?: Located; then?: Located; else?: Located }>
  items?: Located
  choices?: Located[]
  /** Kinds named by `type`, `null` left out. */
  kinds?: string[]
  /** Read from a conditional branch. */
  conditional?: boolean
}

function emptyResolved(): Resolved {
  return { keywords: {}, properties: new Map(), required: new Set(), someRequired: new Map(), conditionals: [] }
}

/** Limits where the smaller wins when two rules both hold, and where the
 * larger wins. */
const UPPER_LIMITS = new Set(['maxLength', 'maxItems', 'maximum', 'exclusiveMaximum', 'maxProperties'])
const LOWER_LIMITS = new Set(['minLength', 'minItems', 'minimum', 'exclusiveMinimum', 'minProperties'])
/** Set on a field's keywords when two of its rules can't both hold. */
const UNMEETABLE = '__unmeetable'

/**
 * Merge keyword `b` into `a` where both must hold (`allOf`, a `$ref` with
 * words beside it): the tighter limit, the values both lists allow, and
 * for words such as a title or a default, `b`'s. With `fill`, as for a
 * conditional branch, `b` only fills keywords `a` doesn't have. Two rules
 * no value can meet mark the field, which refuses the file.
 */
function mergeKeywords(a: JsonObject, b: JsonObject, fill: boolean): void {
  for (const [k, v] of Object.entries(b)) {
    if (!(k in a)) {
      a[k] = v
      continue
    }
    if (fill) continue
    const cur = a[k]
    if (UPPER_LIMITS.has(k) && typeof cur === 'number' && typeof v === 'number') a[k] = Math.min(cur, v)
    else if (LOWER_LIMITS.has(k) && typeof cur === 'number' && typeof v === 'number') a[k] = Math.max(cur, v)
    else if (k === 'enum' && Array.isArray(cur) && Array.isArray(v)) {
      const both = cur.filter((x) => v.some((y) => JSON.stringify(y) === JSON.stringify(x)))
      if (both.length === 0) a[UNMEETABLE] = true
      a[k] = both
    } else if ((k === 'const' || k === 'format') && JSON.stringify(cur) !== JSON.stringify(v)) {
      a[UNMEETABLE] = true
    } else if (k === 'readOnly') {
      a[k] = cur === true || v === true
    } else {
      a[k] = v
    }
  }
}

class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

/** The plain word for a kind of value, for a refusal. */
function kindWord(kind: string): string {
  switch (kind) {
    case 'string': return 'text'
    case 'number': case 'integer': return 'a number'
    case 'boolean': return 'a yes/no answer'
    case 'object': return 'a group of fields'
    case 'array': return 'a list'
    default: return kind
  }
}

function sameKind(kind: string): string {
  return kind === 'integer' ? 'number' : kind
}

class Reader {
  private visited = 0
  /** Files this form's schema used, by index. */
  readonly used = new Set<number>()

  constructor(private readonly files: ParsedFile[]) {}

  private findFile(ref: string): ParsedFile | 'none' | 'many' {
    const target = ref.split('#')[0]
    const byId = this.files.filter((f) => isObject(f.doc) && typeof (f.doc as JsonObject).$id === 'string'
      && ((f.doc as JsonObject).$id as string).split('#')[0] === target)
    if (byId.length === 1) return byId[0]
    const name = baseName(target)
    const byName = this.files.filter((f) => f.name === name)
    if (byName.length === 1) return byName[0]
    return byName.length > 1 || byId.length > 1 ? 'many' : 'none'
  }

  /** Follow one `$ref`. */
  private deref(ref: string, at: Located): Located {
    let ctx = at.ctx
    let pointer = ref
    if (!ref.startsWith('#')) {
      const file = this.findFile(ref)
      if (file === 'none' || file === 'many' || file.problem === 'notJson' || file.problem === 'tooBig') {
        throw new Refused(`The reference ${ref} points to nothing in this file or the other files added. ${LEFT_OUT}`)
      }
      this.used.add(file.index)
      ctx = { file, root: file.schema ?? file.doc }
      pointer = ref.includes('#') ? ref.slice(ref.indexOf('#')) : '#'
    }
    const key = `${ctx.file.index}${pointer}`
    if (at.stack.includes(key)) {
      throw new Refused(`The reference ${ref} leads back to itself. ${LEFT_OUT}`)
    }
    const read = (root: Json): Json => {
      if (pointer === '#' || pointer === '') return root
      if (!pointer.startsWith('#/')) return undefined
      let cur: Json = root
      for (const raw of pointer.slice(2).split('/')) {
        const part = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~')
        if (Array.isArray(cur)) cur = cur[Number(part)]
        else if (isObject(cur)) cur = cur[part]
        else return undefined
      }
      return cur
    }
    let node = read(ctx.root)
    if (node === undefined && ctx.root !== ctx.file.doc) node = read(ctx.file.doc)
    if (node === undefined) {
      throw new Refused(`The reference ${ref} points to nothing in this file or the other files added. ${LEFT_OUT}`)
    }
    return { node, ctx, stack: [...at.stack, key], ...(at.conditional ? { conditional: at.conditional } : {}) }
  }

  resolve(at: Located): Resolved {
    if (++this.visited > MAX_NODES_VISITED) {
      throw new Refused(`It has more than ${MAX_FORM_SCHEMA_FIELDS} fields. ${LEFT_OUT}`)
    }
    const out = emptyResolved()
    if (at.conditional) out.conditional = true
    const node = at.node
    if (node === true || node === undefined) return out
    if (!isObject(node)) return out
    if (typeof node.$ref === 'string') this.mergeInto(out, this.resolve(this.deref(node.$ref, at)))
    if (Array.isArray(node.allOf)) {
      for (const part of node.allOf) this.mergeInto(out, this.resolve({ ...at, node: part }))
    }
    const own = emptyResolved()
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' || k === 'allOf' || k === '$defs' || k === 'definitions') continue
      if (k === 'properties' && isObject(v)) {
        for (const [name, child] of Object.entries(v)) own.properties.set(name, [{ ...at, node: child }])
      } else if (k === 'required' && Array.isArray(v)) {
        // A branch's requirement holds only for the answers that open it.
        for (const r of v) {
          if (typeof r !== 'string') continue
          if (at.conditional) own.someRequired.set(r, distinct([...(own.someRequired.get(r) ?? []), at.conditional]))
          else own.required.add(r)
        }
      } else if (k === 'if' || k === 'then' || k === 'else') {
        // Collected below as one conditional.
      } else if (k === 'items') {
        own.items = { ...at, node: Array.isArray(v) ? v[0] : v }
      } else if ((k === 'oneOf' || k === 'anyOf') && Array.isArray(v)) {
        own.choices = v.map((part) => ({ ...at, node: part }))
      } else if (k === 'type') {
        own.kinds = typeKinds(v)
      } else {
        own.keywords[k] = v
      }
    }
    if (node.if !== undefined || node.then !== undefined || node.else !== undefined) {
      own.conditionals.push({
        ...(node.if !== undefined ? { if: { ...at, node: node.if } } : {}),
        ...(node.then !== undefined ? { then: { ...at, node: node.then } } : {}),
        ...(node.else !== undefined ? { else: { ...at, node: node.else } } : {}),
      })
    }
    this.mergeInto(out, own)
    return out
  }

  /** Merge `b` into `a`. Both must hold, so limits tighten
   * (`mergeKeywords`) and two different kinds of value refuse the file.
   * A conditional branch's rules only fill gaps in a field's own: they
   * hold for some answers, not all. */
  private mergeInto(a: Resolved, b: Resolved): void {
    const fill = b.conditional === true && !a.conditional
    mergeKeywords(a.keywords, b.keywords, fill)
    for (const [name, locs] of b.properties) a.properties.set(name, [...(a.properties.get(name) ?? []), ...locs])
    for (const r of b.required) a.required.add(r)
    for (const [r, list] of b.someRequired) a.someRequired.set(r, distinct([...(a.someRequired.get(r) ?? []), ...list]))
    a.conditionals.push(...b.conditionals)
    if (b.items && !(fill && a.items)) a.items = b.items
    if (b.choices && !(fill && a.choices)) a.choices = b.choices
    if (b.kinds && !(fill && a.kinds)) {
      if (a.kinds && a.kinds.length === 1 && b.kinds.length === 1 && sameKind(a.kinds[0]) !== sameKind(b.kinds[0])) {
        a.kinds = [a.kinds[0], b.kinds[0]]
      } else {
        a.kinds = b.kinds
      }
    }
  }

  /** A property's schema: every definition of it merged, as `allOf`
   * would, a branch's definitions adding to the field's own. */
  resolveAll(locs: Located[]): Resolved {
    const out = emptyResolved()
    // The field's own definitions first, so a branch only fills gaps.
    const ordered = [...locs.filter((l) => !l.conditional), ...locs.filter((l) => l.conditional)]
    for (const loc of ordered) this.mergeInto(out, this.resolve(loc))
    out.conditional = locs.length > 0 && locs.every((l) => l.conditional)
    return out
  }
}

function typeKinds(v: Json): string[] | undefined {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : []
  const kinds = list.filter((t): t is string => typeof t === 'string' && t !== 'null')
  return kinds.length > 0 ? kinds : undefined
}

function kindOfValue(v: Json): string | undefined {
  if (typeof v === 'string') return 'string'
  if (typeof v === 'number') return 'number'
  if (typeof v === 'boolean') return 'boolean'
  return undefined
}

function valueText(v: Json): string | undefined {
  if (v === null || v === undefined) return undefined
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

// ── Walking the fields ────────────────────────────────────────────

interface WalkState {
  form: { fields: FormFieldPlan[]; lists: Array<{ column: string; maxItems?: number }> }
  reader: Reader
}

/** How sure a field's group is to be filled in: `always` for the form
 * itself and an always-required group, else `some`. */
type Presence = 'always' | 'some'

export function columnNameOf(segments: FormPathSegment[]): string {
  return segments.map((s) => (s.listItem ? `${s.name}[0]` : s.name)).join('--')
}

function describeField(segments: FormPathSegment[], column: string): string {
  if (segments.length === 1) return segments[0].name === column ? 'a field named that' : `the field ${segments[0].name}`
  const last = segments[segments.length - 1]
  return `${last.listItem ? `${last.name}[0]` : last.name} inside ${columnNameOf(segments.slice(0, -1))}`
}

function labelOf(r: Resolved): string | undefined {
  return typeof r.keywords.title === 'string' && r.keywords.title.trim() ? r.keywords.title.trim() : undefined
}

/** One value a condition names plainly: `const`, or an `enum` of one. */
function oneValue(r: Resolved): Json {
  if (r.keywords.const !== undefined) return r.keywords.const
  return Array.isArray(r.keywords.enum) && r.keywords.enum.length === 1 ? r.keywords.enum[0] : undefined
}

function isScalar(v: Json): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

/**
 * What an `if` makes required, when it names one answer plainly: in words
 * ("when Application Type is Revision"), and, for a `then` branch, as data
 * (each field's column and its value), which a Create Tests run plans a
 * test for. A list that must `contain` one value reads as its first item
 * having that value. Any other condition gives nothing: an `else` gives
 * words only, since no single answer opens it.
 */
function conditionOf(
  cond: Located,
  reader: Reader,
  siblings: Map<string, Located[]>,
  branch: 'then' | 'else',
  segments: FormPathSegment[],
): FormCondition {
  let r: Resolved
  try {
    r = reader.resolve(cond)
  } catch {
    return {}
  }
  if (r.properties.size === 0) return {}
  const words: string[] = []
  const answer: FormAnswer = []
  for (const [name, locs] of r.properties) {
    const p = reader.resolveAll(locs)
    let value = oneValue(p)
    let listItem = false
    if (value === undefined && isObject(p.keywords.contains)) {
      value = oneValue(reader.resolve({ ...locs[0], node: p.keywords.contains }))
      listItem = true
    }
    if (!isScalar(value)) return {}
    let label = name
    const sibling = siblings.get(name)
    if (sibling) {
      try {
        label = labelOf(reader.resolveAll(sibling)) ?? name
      } catch {
        // Keep the name.
      }
    }
    const verb = listItem ? (branch === 'then' ? 'includes' : "doesn't include") : branch === 'then' ? 'is' : "isn't"
    words.push(`${label} ${verb} ${String(value)}`)
    answer.push({ path: columnNameOf([...segments, { name, ...(listItem ? { listItem: true } : {}) }]), value: String(value) })
  }
  return { when: `when ${words.join(' and ')}`, ...(branch === 'then' ? { answer } : {}) }
}

/** Both conditions at once: a field required inside a group that an
 * answer opens, by an answer of its own. As data only when both are. */
function bothConditions(outer: readonly FormCondition[], inner: readonly FormCondition[]): FormCondition[] {
  if (outer.length === 0) return [...inner]
  if (inner.length === 0) return [...outer]
  return distinct(outer.flatMap((o) => inner.map((i) => ({
    ...(o.when && i.when ? { when: `${o.when} and ${i.when.replace(/^when /, '')}` } : {}),
    ...(o.answer && i.answer ? { answer: [...o.answer, ...i.answer] } : {}),
  }))))
}

/** A field's alternatives in words, joined: "when A is x or when B is y".
 * Undefined when none has words. */
function conditionWords(conditions: readonly FormCondition[] | undefined): string | undefined {
  const words = (conditions ?? []).map((c) => c.when).filter((w): w is string => !!w)
  return words.length > 0 ? words.join(' or ') : undefined
}

/**
 * Walk an object's fields. `inherited` is the condition that makes the
 * object itself required, when an answer does: a field the object
 * requires is then required for that same answer, so the condition is
 * carried down to it rather than lost one level in.
 */
function walkObject(
  r: Resolved,
  segments: FormPathSegment[],
  presence: Presence,
  depth: number,
  state: WalkState,
  inherited: readonly FormCondition[] = [],
): void {
  if (depth > MAX_FORM_SCHEMA_DEPTH) {
    throw new Refused(`It nests more than ${MAX_FORM_SCHEMA_DEPTH} levels deep. ${LEFT_OUT}`)
  }
  const properties = new Map(r.properties)
  // Fields an `if`/`then` makes required, with the answer that does: this
  // object's own branches, and those reached through a branch of a group
  // above it.
  const conditional = new Map(r.someRequired)
  for (const c of r.conditionals) {
    for (const branch of ['then', 'else'] as const) {
      const loc = c[branch]
      if (!loc) continue
      const why = c.if ? conditionOf(c.if, state.reader, properties, branch, segments) : {}
      // Read as a branch: what it requires holds for some answers only, and
      // its fields, nested ones included, carry that with them.
      const b = state.reader.resolve({ ...loc, conditional: why })
      for (const [name, locs] of b.properties) {
        // A field only some answers show is still a field, and a group the
        // form already has gains the branch's fields inside it.
        properties.set(name, [...(properties.get(name) ?? []), ...locs])
      }
      // Every branch's answer is kept: a field two branches require has
      // two alternatives, and each gets its own extra test.
      for (const [name, opens] of b.someRequired) {
        conditional.set(name, distinct([...(conditional.get(name) ?? []), ...opens]))
      }
    }
  }
  for (const [name, locs] of properties) {
    const always = r.required.has(name) && presence === 'always'
    const some = !always && (r.required.has(name) || conditional.has(name))
    const why = always
      ? []
      : bothConditions(r.required.has(name) ? inherited : [], conditional.get(name) ?? [])
    walkField(state.reader.resolveAll(locs), [...segments, { name }], {
      required: always ? 'always' : some ? 'someAnswers' : undefined,
      ...(why.length > 0 ? { conditions: why } : {}),
    }, depth + 1, state)
  }
}

function walkField(
  r: Resolved,
  segments: FormPathSegment[],
  req: { required?: 'always' | 'someAnswers'; conditions?: FormCondition[] },
  depth: number,
  state: WalkState,
): void {
  if (r.keywords.readOnly === true) return
  if (depth > MAX_FORM_SCHEMA_DEPTH) {
    throw new Refused(`It nests more than ${MAX_FORM_SCHEMA_DEPTH} levels deep. ${LEFT_OUT}`)
  }
  const column = columnNameOf(segments)
  if (r.keywords[UNMEETABLE]) {
    throw new Refused(`The field ${column} has rules that no value can meet together. ${LEFT_OUT}`)
  }
  let kinds = r.kinds?.map(sameKind)
  let allowedValues: string[] | undefined

  if (r.choices) {
    const parts = r.choices.map((c) => state.reader.resolve(c))
    const constParts = parts.every((p) => p.keywords.const !== undefined)
    const partKinds = [...new Set(parts.map((p) => (p.kinds ? sameKind(p.kinds[0]) : kindOfValue(p.keywords.const) ?? (p.properties.size > 0 ? 'object' : undefined))).filter((k): k is string => !!k))]
    if (partKinds.length > 1) {
      throw new Refused(`The field ${column} can be ${partKinds.map(kindWord).join(' or ')}. OttoTester can't tell which column type to give it, so this file will be left out.`)
    }
    if (partKinds[0] === 'object' && parts.filter((p) => p.properties.size > 0).length > 1) {
      throw new Refused(`The field ${column} can take different groups of fields. OttoTester can't tell which columns to give it, so this file will be left out.`)
    }
    if (constParts) allowedValues = parts.map((p) => valueText(p.keywords.const)!)
    if (!kinds && partKinds.length === 1) kinds = partKinds
    if (parts.length === 1 && !constParts) {
      // One choice is the same as the field itself.
      const only = parts[0]
      r = { ...r, keywords: { ...only.keywords, ...r.keywords }, properties: only.properties.size ? only.properties : r.properties }
    }
  }

  if (kinds && kinds.length > 1) {
    throw new Refused(`The field ${column} can be ${kinds.map(kindWord).join(' or ')}. OttoTester can't tell which column type to give it, so this file will be left out.`)
  }
  let kind = kinds?.[0]
  if (!kind && r.properties.size > 0) kind = 'object'
  if (!kind && r.items) kind = 'array'
  if (!kind && Array.isArray(r.keywords.enum)) {
    const enumKinds = [...new Set(r.keywords.enum.map(kindOfValue).filter((k): k is string => !!k))]
    if (enumKinds.length > 1) {
      throw new Refused(`The field ${column} can be ${enumKinds.map(kindWord).join(' or ')}. OttoTester can't tell which column type to give it, so this file will be left out.`)
    }
    kind = enumKinds[0]
  }
  if (!kind && r.keywords.const !== undefined) kind = kindOfValue(r.keywords.const)

  if (kind === 'object') {
    if (r.properties.size > 0 || r.conditionals.length > 0) {
      walkObject(r, segments, req.required === 'always' ? 'always' : 'some', depth, state,
        req.required === 'someAnswers' ? (req.conditions ?? []) : [])
      return
    }
    // A group with no fields named: a person still types something, so it
    // gets a text column, listed with the untyped fields.
    kind = undefined
  }
  if (kind === 'array') {
    const minItems = typeof r.keywords.minItems === 'number' ? r.keywords.minItems : 0
    const maxItems = typeof r.keywords.maxItems === 'number' ? r.keywords.maxItems : undefined
    state.form.lists.push({ column, ...(maxItems !== undefined ? { maxItems } : {}) })
    const itemSegments = [...segments.slice(0, -1), { ...segments[segments.length - 1], listItem: true }]
    const item = r.items ? state.reader.resolve(r.items) : emptyResolved()
    const itemRequired = req.required === 'always' && minItems >= 1 ? 'always' : req.required ? 'someAnswers' : undefined
    // The list's title names its first item when the item has none.
    const withLabel: Resolved = item.keywords.title === undefined && r.keywords.title !== undefined
      ? { ...item, keywords: { ...item.keywords, title: r.keywords.title } }
      : item
    walkField(withLabel, itemSegments, {
      required: itemRequired,
      ...(req.conditions ? { conditions: req.conditions } : {}),
    }, depth + 1, state)
    return
  }

  const k = r.keywords
  if (Array.isArray(k.enum)) allowedValues = k.enum.map(valueText).filter((v): v is string => v !== undefined)
  else if (k.const !== undefined && !allowedValues) allowedValues = [valueText(k.const)!]
  const format = typeof k.format === 'string' ? k.format : undefined
  let type: TestDataSetColumnType = 'string'
  let blank: FormFieldPlan['blank']
  if (kind === 'number') type = 'number'
  else if (kind === 'boolean') type = 'boolean'
  else if (kind === 'string') {
    if (format === 'date') type = 'date'
    else if (format === 'data-url' || typeof k.contentMediaType === 'string') {
      type = 'file'
      blank = 'file'
    } else if (format === 'uuid') blank = 'appAssignedId'
  }
  const field: FormFieldPlan = {
    column,
    segments,
    type,
    ...(labelOf(r) ? { label: labelOf(r) } : {}),
    ...(req.required ? { required: req.required } : {}),
    ...(req.required === 'someAnswers' && conditionWords(req.conditions) ? { requiredWhen: conditionWords(req.conditions) } : {}),
    ...(req.required === 'someAnswers' && req.conditions?.length ? { requiredWhenAnswers: req.conditions } : {}),
    ...(typeof k.maxLength === 'number' ? { maxLength: k.maxLength } : {}),
    ...(typeof k.minLength === 'number' ? { minLength: k.minLength } : {}),
    ...(typeof k.minimum === 'number' ? { minimum: k.minimum } : {}),
    ...(typeof k.maximum === 'number' ? { maximum: k.maximum } : {}),
    ...(allowedValues && allowedValues.length > 0 ? { allowedValues } : {}),
    ...(format ? { format } : {}),
    ...(blank ? { blank } : {}),
    ...(!kind ? { untyped: true } : {}),
    ...(valueText(k.default) !== undefined && !isObject(k.default) ? { default: valueText(k.default) } : {}),
    ...(Array.isArray(k.examples) && valueText(k.examples[0]) !== undefined ? { example: valueText(k.examples[0]) } : {}),
  }
  state.form.fields.push(field)
  if (state.form.fields.length > MAX_FORM_SCHEMA_FIELDS) {
    throw new Refused(`It has more than ${MAX_FORM_SCHEMA_FIELDS} fields. ${LEFT_OUT}`)
  }
}

/** The value at a field's path in one whole-form example. */
function valueAt(example: Json, segments: FormPathSegment[]): Json {
  let cur: Json = example
  for (const s of segments) {
    if (!isObject(cur)) return undefined
    cur = cur[s.name]
    if (s.listItem) cur = Array.isArray(cur) ? cur[0] : undefined
  }
  return cur
}

/** Refuse names a column can't hold, and two fields that would share a
 * column. */
function checkNames(fields: FormFieldPlan[]): void {
  const bad = fields.filter((f) => f.segments.some((s) => s.name.includes('.') || s.name.startsWith('$'))).map((f) => f.column)
  if (bad.length > 0) {
    throw new Refused(`These fields have names a column can't hold, because of a dot or a leading $: ${bad.join(', ')}. ${LEFT_OUT}`)
  }
  const seen = new Map<string, FormFieldPlan>()
  for (const f of fields) {
    const other = seen.get(f.column)
    if (other) {
      throw new Refused(`Two fields would get the same column name, ${f.column}: ${describeField(other.segments, f.column)}, and ${describeField(f.segments, f.column)}. ${LEFT_OUT}`)
    }
    seen.set(f.column, f)
  }
}

function refusalFor(problem: NonNullable<ParsedFile['problem']>): string {
  switch (problem) {
    case 'notJson': return `It isn't a JSON file. ${LEFT_OUT}`
    case 'tooBig': return `It is over 2 MB. ${LEFT_OUT}`
    case 'ambiguous': return `It holds more than one form schema at the same level, so OttoTester can't tell which one is the form. ${LEFT_OUT}`
    case 'none': return `It holds no form schema with fields. ${LEFT_OUT}`
  }
}

function withoutExtension(name: string): string {
  return name.replace(/\.json$/i, '') || name
}

/**
 * Read a batch of uploaded files. Each file that holds a form becomes a
 * `ReadForm`, read in full, or a refusal with the reason. A file with no
 * form of its own that a form uses is a supporting file. The other files
 * still read when one is refused.
 */
export function readFormSchemas(uploads: FormSchemaUpload[]): ReadFormSchemasResult {
  const files = uploads.map(parseFile)
  const forms: ReadForm[] = []
  const refused: FormSchemaRefusal[] = []
  const usedBy = new Map<number, string[]>()
  const noForm: ParsedFile[] = []

  for (const file of files) {
    if (file.problem || !file.schema) {
      if (file.problem === 'none') noForm.push(file)
      else refused.push({ fileIndex: file.index, fileName: file.name, reason: refusalFor(file.problem ?? 'none') })
      continue
    }
    const reader = new Reader(files)
    const state: WalkState = { form: { fields: [], lists: [] }, reader }
    try {
      const root = reader.resolve({ node: file.schema, ctx: { file, root: file.schema }, stack: [] })
      walkObject(root, [], 'always', 0, state)
      checkNames(state.form.fields)
    } catch (err) {
      if (!(err instanceof Refused)) throw err
      refused.push({ fileIndex: file.index, fileName: file.name, reason: err.reason })
      continue
    }
    if (state.form.fields.length === 0) {
      noForm.push(file)
      continue
    }
    const usedIndexes = [file.index, ...[...reader.used].filter((i) => i !== file.index)]
    const sourceBytes = usedIndexes.reduce((n, i) => n + Buffer.byteLength(files[i].text, 'utf8'), 0)
    if (sourceBytes > MAX_FORM_SCHEMA_SOURCE_BYTES) {
      refused.push({
        fileIndex: file.index,
        fileName: file.name,
        reason: `It and the files it uses come to over 4 MB together. ${LEFT_OUT}`,
      })
      continue
    }
    const formName = scalarText(file.schema.title) ?? firstText(file.parent, ['name', 'formName', 'form_name', 'title'])
    const examples = Array.isArray(file.schema.examples)
      ? file.schema.examples.filter(isObject).map((ex) => {
        const row: Record<string, string> = {}
        for (const f of state.form.fields) {
          const v = valueText(valueAt(ex, f.segments))
          if (v !== undefined) row[f.column] = v
        }
        return row
      })
      : []
    const form: ReadForm = {
      fileIndex: file.index,
      fileName: file.name,
      foundInside: file.parent !== undefined || file.schema !== file.doc,
      ...(scalarText(file.schema.$id) ?? firstText(file.parent, ['id', 'formId', 'form_id'])
        ? { formId: scalarText(file.schema.$id) ?? firstText(file.parent, ['id', 'formId', 'form_id']) }
        : {}),
      ...(formName ? { formName } : {}),
      ...(firstText(file.parent, ['version', 'formVersion', 'form_version'])
        ? { version: firstText(file.parent, ['version', 'formVersion', 'form_version']) }
        : {}),
      suggestedSetName: formName ?? withoutExtension(file.name),
      fields: state.form.fields,
      lists: state.form.lists,
      examples,
      sourceFiles: [
        { name: file.name, text: file.text },
        ...[...reader.used].filter((i) => i !== file.index).map((i) => ({ name: files[i].name, text: files[i].text })),
      ],
    }
    forms.push(form)
    for (const i of reader.used) {
      if (i !== file.index) usedBy.set(i, [...(usedBy.get(i) ?? []), form.suggestedSetName])
    }
  }

  const supporting: ReadFormSchemasResult['supporting'] = []
  for (const file of noForm) {
    const users = usedBy.get(file.index)
    if (users) supporting.push({ fileIndex: file.index, fileName: file.name, usedBy: users })
    else refused.push({ fileIndex: file.index, fileName: file.name, reason: refusalFor('none') })
  }
  refused.sort((a, b) => a.fileIndex - b.fileIndex)
  return { forms, refused, supporting }
}

// ── Building a Set ────────────────────────────────────────────────

/** A field's id on the page, by the form's naming choice. Undefined for
 * `none`. */
export function pageIdFor(segments: FormPathSegment[], pattern: FormFieldIdPattern): string | undefined {
  const flat = segments.flatMap((s) => (s.listItem ? [s.name, '0'] : [s.name]))
  switch (pattern) {
    case 'doubleDash': return columnNameOf(segments)
    case 'rootUnderscore': return `root_${flat.join('_')}`
    case 'dot': return flat.join('.')
    case 'lastPart': return segments[segments.length - 1].name
    case 'none': return undefined
  }
}

/** A value OttoTester makes up for an always-required field the examples
 * leave empty: an allowed value from its list, a date for a date field,
 * text within its length limits. Marked Please confirm. */
export function madeUpValue(field: FormFieldPlan): string {
  if (field.allowedValues && field.allowedValues.length > 0) return field.allowedValues[0]
  const name = field.segments[field.segments.length - 1].name
  switch (field.type) {
    case 'boolean':
      return 'true'
    case 'number': {
      if (field.minimum !== undefined) return String(field.minimum)
      if (field.maximum !== undefined && field.maximum < 1) return String(field.maximum)
      return '1'
    }
    case 'date':
      return /birth|dob/i.test(name) ? '1990-04-12' : '2026-06-01'
    default: {
      let value: string
      if (field.format === 'email') value = 'jane.doe@example.com'
      else if (field.format === 'uri' || field.format === 'url') value = 'https://example.com'
      else if (field.format === 'date-time') value = '2026-06-01T09:00:00Z'
      else value = realisticValueByName(name) ?? field.label ?? name
      if (field.minLength !== undefined && value.length < field.minLength) value = value.padEnd(field.minLength, 'x')
      if (field.maxLength !== undefined && value.length > field.maxLength) value = value.slice(0, field.maxLength)
      return value
    }
  }
}

/** A field's form details for its column, by the form's naming choice. */
export function formFieldOf(field: FormFieldPlan, pattern: FormFieldIdPattern): ITestDataSetFormField {
  const pageId = pageIdFor(field.segments, pattern)
  return {
    path: field.column,
    ...(pageId ? { pageId } : {}),
    ...(field.label ? { label: field.label } : {}),
    ...(field.required ? { required: field.required } : {}),
    ...(field.requiredWhen ? { requiredWhen: field.requiredWhen } : {}),
    ...(field.requiredWhenAnswers ? { requiredWhenAnswers: field.requiredWhenAnswers } : {}),
    ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
    ...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
    ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
    ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
    ...(field.allowedValues ? { allowedValues: field.allowedValues } : {}),
    ...(field.format ? { format: field.format } : {}),
  }
}

/** One cell's value for a field: the example's, else the field's
 * default, else its own example, else a made-up value when it is always
 * required. Blank for a file or an id the app assigns. */
function cellFor(
  field: FormFieldPlan,
  example: Record<string, string> | undefined,
  rowValues: Readonly<Record<string, string>> = {},
): { value?: string; madeUp?: true } {
  if (field.blank) return {}
  const given = example?.[field.column] ?? field.default ?? field.example
  if (given !== undefined && given !== '') return { value: given }
  if (field.required === 'always' || field.requiredWhenAnswers?.some((c) => rowGives(c.answer, rowValues))) {
    return { value: madeUpValue(field), madeUp: true }
  }
  return {}
}

/** Whether a row's values give an answer: each of its fields holds its
 * value. A field that answer opens is then required in that row, as if
 * always required, so the row stays fillable. */
export function rowGives(answer: FormAnswer | undefined, rowValues: Readonly<Record<string, string>>): boolean {
  return !!answer && answer.length > 0 && answer.every((a) => rowValues[a.path] === a.value)
}

/** One row's cells: every field but those an answer opens first, so the
 * row's own answers are known, then the opened fields, which are required
 * when the row gives their answer. */
function rowCells(
  fields: readonly FormFieldPlan[],
  example: Record<string, string> | undefined,
  onCell: (field: FormFieldPlan, cell: { value?: string; madeUp?: true }) => void,
): Record<string, string> {
  const values: Record<string, string> = {}
  const opened = fields.filter((f) => f.requiredWhenAnswers?.some((c) => c.answer?.length))
  for (const pass of [fields.filter((f) => !opened.includes(f)), opened]) {
    for (const f of pass) {
      const cell = cellFor(f, example, values)
      if (cell.value !== undefined) values[f.column] = cell.value
      onCell(f, cell)
    }
  }
  return values
}

export type FormColumn = Omit<ITestDataSetColumn, 'system' | 'id'>

/** A new Set's columns and rows from a form: one column per field, one
 * row per whole-form example (one row when it has none). A column with a
 * made-up value is marked Please confirm. */
export function buildFormSet(form: ReadForm, pattern: FormFieldIdPattern): {
  columns: FormColumn[]
  rows: Array<Pick<ITestDataSetRow, 'values'>>
  madeUpCount: number
} {
  const examples: Array<Record<string, string> | undefined> = form.examples.length > 0 ? form.examples : [undefined]
  const counts = new Map<string, number>()
  const rows = examples.map((ex) => ({
    values: rowCells(form.fields, ex, (f, cell) => {
      if (cell.madeUp) counts.set(f.column, (counts.get(f.column) ?? 0) + 1)
    }),
  }))
  const columns = form.fields.map((f): FormColumn => {
    const madeUp = counts.get(f.column) ?? 0
    return {
      name: f.column,
      type: f.type,
      sensitive: false,
      ...(madeUp > 0 ? { needsReview: true } : {}),
      formField: { ...formFieldOf(f, pattern), ...(madeUp > 0 ? { madeUpCount: madeUp } : {}) },
    }
  })
  let madeUpCount = 0
  for (const n of counts.values()) madeUpCount += n
  return { columns, rows, madeUpCount }
}

/** How many always-required fields a form has that its Set fills in. A
 * file or an id the app assigns stays blank, so the preview leaves it out
 * of the count it explains made-up values with. */
export function alwaysRequiredCount(form: ReadForm): number {
  return form.fields.filter((f) => f.required === 'always' && !f.blank).length
}

// ── Updating a Set ────────────────────────────────────────────────

/** Whether a stored value fits a column type. Empty always fits. */
export function valueFitsType(type: TestDataSetColumnType, value: string | undefined): boolean {
  const v = (value ?? '').trim()
  if (v === '') return true
  switch (type) {
    case 'number': return Number.isFinite(Number(v))
    case 'boolean': return ['true', 'false', '1', '0'].includes(v.toLowerCase())
    case 'date': return !Number.isNaN(new Date(v).getTime())
    case 'file': return false
    default: return true
  }
}

export interface FormUpdateChanges {
  newFields: Array<{ column: string; required?: 'always' | 'someAnswers'; filled: 'madeUp' | 'example' | 'blank' }>
  /** Columns of fields no longer in the form, by their current names. */
  goneFields: string[]
  changedRules: Array<{ column: string; changes: string[] }>
}

export type FormUpdatePlan =
  | {
    ok: true
    columns: ITestDataSetColumn[]
    rows: ITestDataSetRow[]
    changes: FormUpdateChanges
  }
  | { ok: false; problem: 'typeChanged'; column: string; newType: TestDataSetColumnType }
  | { ok: false; problem: 'nameTaken'; column: string; path: string }

function typeWords(type: TestDataSetColumnType): string {
  switch (type) {
    case 'number': return 'a number'
    case 'boolean': return 'yes/no'
    case 'date': return 'a date'
    case 'file': return 'a file'
    default: return 'text'
  }
}

/** A plain line for each rule that changed on a field. */
function ruleChanges(before: ITestDataSetFormField, after: ITestDataSetFormField): string[] {
  const out: string[] = []
  if (before.maxLength !== after.maxLength) {
    if (after.maxLength === undefined) out.push(`Now has no length limit, was ${before.maxLength}.`)
    else if (before.maxLength === undefined) out.push(`Now up to ${after.maxLength} characters, had no limit.`)
    else out.push(`Now up to ${after.maxLength} characters, was ${before.maxLength}.`)
  }
  if (before.required !== after.required) {
    if (after.required === 'always') out.push('Now required.')
    else if (after.required === 'someAnswers') out.push('Now required for some answers.')
    else out.push('No longer required.')
  }
  if (JSON.stringify(before.allowedValues ?? []) !== JSON.stringify(after.allowedValues ?? [])) {
    out.push(after.allowedValues?.length ? `Now one of ${after.allowedValues.length} allowed values.` : 'No longer limited to a list of values.')
  }
  if ((before.format ?? '') !== (after.format ?? '')) {
    out.push(after.format ? `Its format is now ${after.format}.` : 'No longer has a format.')
  }
  if ((before.label ?? '') !== (after.label ?? '') && after.label) {
    out.push(`Its label is now "${after.label}".`)
  }
  return out
}

/**
 * Plan an update of a Set made from a form, to a newer version of that
 * form. Pure. New fields become columns, filled as a new Set's are; a gone
 * field's column stays, marked "Not in the form"; changed rules are
 * refreshed; every stored value is kept. Columns are matched by their
 * field's path, so one the tester renamed still finds its field.
 *
 * Refuses when a field's type changed and a stored value no longer fits,
 * and when a new field's column name is already taken.
 */
export function planFormSchemaUpdate(
  set: { columns: ITestDataSetColumn[]; rows: ITestDataSetRow[] },
  form: ReadForm,
  pattern: FormFieldIdPattern,
  newId: () => string,
): FormUpdatePlan {
  const byPath = new Map(set.columns.filter((c) => c.formField).map((c) => [c.formField!.path, c]))
  const plannedPaths = new Set(form.fields.map((f) => f.column))
  const changes: FormUpdateChanges = { newFields: [], goneFields: [], changedRules: [] }

  const columns: ITestDataSetColumn[] = []
  for (const col of set.columns) {
    if (!col.formField) {
      columns.push(col)
      continue
    }
    if (!plannedPaths.has(col.formField.path)) {
      if (!col.formField.notInForm) changes.goneFields.push(col.name)
      columns.push({ ...col, formField: { ...col.formField, notInForm: true } })
      continue
    }
    const field = form.fields.find((f) => f.column === col.formField!.path)!
    let type = col.type
    if (field.type !== col.type) {
      const fits = set.rows.every((r) => valueFitsType(field.type, r.values?.[col.name]))
      if (!fits || field.type === 'file' || col.type === 'file') {
        return { ok: false, problem: 'typeChanged', column: col.name, newType: field.type }
      }
      type = field.type
    }
    const fresh = formFieldOf(field, pattern)
    const lines = ruleChanges(col.formField, fresh)
    if (type !== col.type) lines.unshift(`Now ${typeWords(type)}, was ${typeWords(col.type)}.`)
    if (lines.length > 0) changes.changedRules.push({ column: col.name, changes: lines })
    const keepCount = col.needsReview && col.formField.madeUpCount ? { madeUpCount: col.formField.madeUpCount } : {}
    columns.push({ ...col, type, formField: { ...fresh, ...keepCount } })
  }

  const existingPaths = new Set(byPath.keys())
  const added = form.fields.filter((f) => !existingPaths.has(f.column))
  const taken = new Set(columns.map((c) => c.name))
  for (const f of added) {
    if (taken.has(f.column)) return { ok: false, problem: 'nameTaken', column: f.column, path: f.column }
  }

  const rows = set.rows.map((r) => ({ ...r, values: { ...(r.values ?? {}) } }))
  for (const f of added) {
    let madeUp = 0
    let fromExample = false
    rows.forEach((row, i) => {
      const cell = cellFor(f, form.examples[i], row.values)
      if (cell.value !== undefined) row.values[f.column] = cell.value
      if (cell.madeUp) madeUp++
      else if (cell.value !== undefined) fromExample = true
    })
    columns.push({
      id: newId(),
      name: f.column,
      type: f.type,
      sensitive: false,
      system: false,
      ...(madeUp > 0 ? { needsReview: true } : {}),
      formField: { ...formFieldOf(f, pattern), ...(madeUp > 0 ? { madeUpCount: madeUp } : {}) },
    })
    changes.newFields.push({
      column: f.column,
      ...(f.required ? { required: f.required } : {}),
      filled: madeUp > 0 ? 'madeUp' : fromExample ? 'example' : 'blank',
    })
  }
  return { ok: true, columns, rows, changes }
}
