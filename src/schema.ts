import { Schema } from 'effect'
import { SCHEMA, valueType } from 'fatedb'
import type { FactInput } from 'fatedb'

export const KNOWLEDGE_SCHEMA_SOURCE = 'exo:schema:v1'

export const KNOWLEDGE_ENTITY_KINDS = {
  fact: 'exo:kind:fact',
  note: 'exo:kind:note',
  source: 'exo:kind:source',
} as const

export const KNOWLEDGE_FIELDS = {
  content: 'exo:content',
  curatedAt: 'exo:curated-at',
  recordedAt: 'exo:recorded-at',
  relatedTo: 'exo:related-to',
  sourceUrl: 'exo:source-url',
  summary: 'exo:summary',
  tag: 'exo:tag',
  title: 'exo:title',
} as const

const ref = (value: string) => ({ type: 'reference', value }) as const
const text = (value: string) => ({ type: 'text', value }) as const
const bool = (value: boolean) => ({ type: 'boolean', value }) as const

const FieldSchemaSpecSchema = Schema.Struct({
  doc: Schema.String,
  domain: Schema.String,
  field: Schema.String,
  functional: Schema.Boolean,
  label: Schema.String,
  range: Schema.String,
})

type FieldSchemaSpec = typeof FieldSchemaSpecSchema.Type

const FIELD_SPECS: FieldSchemaSpec[] = [
  {
    doc: 'Raw text body captured without premature decomposition.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.content,
    functional: true,
    label: 'Content',
    range: valueType('text'),
  },
  {
    doc: 'Optional short heading for a note or knowledge entry.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.title,
    functional: true,
    label: 'Title',
    range: valueType('text'),
  },
  {
    doc: 'Free-form topic tag attached to a note or fact.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.tag,
    functional: false,
    label: 'Tag',
    range: valueType('text'),
  },
  {
    doc: 'Origin URL or external reference for a note or source.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.sourceUrl,
    functional: false,
    label: 'Source URL',
    range: valueType('text'),
  },
  {
    doc: 'Reference linking an entity to another related entity.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.relatedTo,
    functional: false,
    label: 'Related To',
    range: valueType('reference'),
  },
  {
    doc: 'UTC timestamp when the raw note or fact was recorded.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.recordedAt,
    functional: true,
    label: 'Recorded At',
    range: valueType('date_time'),
  },
  {
    doc: 'UTC timestamp when the curation Worker last processed the entity.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.curatedAt,
    functional: true,
    label: 'Curated At',
    range: valueType('date_time'),
  },
  {
    doc: 'Normalized summary produced during asynchronous curation.',
    domain: KNOWLEDGE_ENTITY_KINDS.note,
    field: KNOWLEDGE_FIELDS.summary,
    functional: true,
    label: 'Summary',
    range: valueType('text'),
  },
]

const CLASS_SPECS = [
  {
    doc: 'Unstructured or lightly structured shared memory entry.',
    entity: KNOWLEDGE_ENTITY_KINDS.note,
    label: 'Note',
  },
  {
    doc: 'Atomic factual assertion linked to notes or sources.',
    entity: KNOWLEDGE_ENTITY_KINDS.fact,
    label: 'Fact',
  },
  {
    doc: 'External document, conversation, or URL backing knowledge entries.',
    entity: KNOWLEDGE_ENTITY_KINDS.source,
    label: 'Source',
  },
] as const

// Builds descriptive FateDB `schema:*` facts for the shared knowledge graph.
export const buildKnowledgeSchemaFacts = (source: string = KNOWLEDGE_SCHEMA_SOURCE): FactInput[] => {
  const classFacts: FactInput[] = CLASS_SPECS.flatMap((spec) => [
    { entity: spec.entity, field: SCHEMA.type, source, value: ref(SCHEMA.class) },
    { entity: spec.entity, field: SCHEMA.label, source, value: text(spec.label) },
    { entity: spec.entity, field: SCHEMA.doc, source, value: text(spec.doc) },
  ])

  const fieldFacts: FactInput[] = FIELD_SPECS.flatMap((spec) => [
    { entity: spec.field, field: SCHEMA.type, source, value: ref(SCHEMA.field) },
    { entity: spec.field, field: SCHEMA.label, source, value: text(spec.label) },
    { entity: spec.field, field: SCHEMA.doc, source, value: text(spec.doc) },
    { entity: spec.field, field: SCHEMA.domain, source, value: ref(spec.domain) },
    { entity: spec.field, field: SCHEMA.range, source, value: ref(spec.range) },
    { entity: spec.field, field: SCHEMA.functional, source, value: bool(spec.functional) },
  ])

  return [...classFacts, ...fieldFacts]
}
