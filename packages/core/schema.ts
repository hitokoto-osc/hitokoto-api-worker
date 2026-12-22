import * as v from 'valibot'

// Keep untrusted data out of exception messages. Consumers get typed values
// only after the input has passed its runtime schema.
export function validated<T extends v.GenericSchema>(schema: T, input: unknown): v.InferOutput<T> {
  const result = v.safeParse(schema, input, { abortEarly: true })
  if (!result.success) throw Error('invalid JSON structure')
  return result.output
}
export function parseJson(text: string): unknown {
  return JSON.parse(text)
}

const integer = v.pipe(v.number(), v.safeInteger())
const uint = v.pipe(integer, v.minValue(0), v.maxValue(0xffffffff))
const digest = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))
const key = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,15}$/))
const versionField = v.pipe(
  v.string(),
  v.regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/),
)

export const validKey = (input: unknown) => v.is(key, input)
export const validVersion = (input: unknown) => v.is(versionField, input)

// Field order is also the canonical wire order.
export const sentence = v.object({
  id: uint,
  uuid: v.string(),
  hitokoto: v.string(),
  type: key,
  from: v.string(),
  from_who: v.nullable(v.string()),
  creator: v.string(),
  creator_uid: uint,
  reviewer: uint,
  commit_from: v.string(),
  created_at: v.string(),
  length: uint,
})
export const sentenceList = v.array(sentence)
export const categories = v.array(v.object({ key }))
export const manifestVersion = v.object({ bundle_version: versionField })
const file = v.object({
  path: v.string(),
  size: v.pipe(integer, v.minValue(1), v.maxValue(4194304)),
  sha256: v.string(),
})
export type FileEntry = v.InferOutput<typeof file>
export const bundle = v.object({
  protocol_version: v.literal('1.0.1'),
  ...manifestVersion.entries,
  updated_at: integer,
  categories: file,
  sentences: v.array(v.object({ ...file.entries, key })),
})
export const offsets = v.array(uint)

const partId = v.object({ key, source: digest })
export const partMetadata = v.object({ ...partId.entries, sha: digest, size: uint, count: uint })
const ref = v.object({ ...partMetadata.entries, index: digest })
const plan = v.object({
  version: versionField,
  digest,
  updated: integer,
  order: v.array(key),
  items: v.array(partId),
})
export const snapshotMetadata = v.object({ ...plan.entries, refs: v.array(ref) })
const progress = v.object({
  ...snapshotMetadata.entries,
  raw: v.optional(v.boolean()),
  ready: v.optional(digest),
})
const issue = v.object({
  // Pre-versioned entries are retained until an operator clears them.
  version: v.optional(v.nullable(versionField), null),
  digest: v.string(),
  reason: v.string(),
  at: integer,
})
export const control = v.object({
  generation: v.pipe(v.string(), v.regex(/^\d+$/)),
  nonce: v.string(),
  activeId: v.nullable(digest),
  previous: v.nullable(digest),
  floor: v.nullable(versionField),
  pending: v.nullable(progress),
  paused: v.boolean(),
  quarantined: v.array(issue),
  checked: integer,
  withdrawn: v.optional(digest),
  retry: v.optional(v.object({ digest, file: v.string(), observed: digest, until: integer })),
})

export type PartId = v.InferOutput<typeof partId>
export type Ref = v.InferOutput<typeof ref>
export type Plan = v.InferOutput<typeof plan>
export type Progress = v.InferOutput<typeof progress>
export type Control = v.InferOutput<typeof control>
export type Issue = v.InferOutput<typeof issue>
