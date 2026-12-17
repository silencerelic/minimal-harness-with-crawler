export const UNKNOWN = 'unknown'

export const evidenceRoles = ['source', 'paginated', 'http_error', 'verification', 'archive_index', UNKNOWN] as const
export type EvidenceRole = typeof evidenceRoles[number]

export const dateConfidenceValues = ['explicit', UNKNOWN] as const
export type DateConfidence = typeof dateConfidenceValues[number]

export const countMatches = ['same_day', 'other_day', UNKNOWN] as const
export const evidenceLabels = [
  'fetchedAt', 'publishedAt', 'updatedAt', 'archivedAt', 'dateLabel', 'provider', 'sourceType', 'timeSource',
] as const

/** Count extracted from one source. Date confidence describes attribution, not verification. */
export interface CountEvidence extends Partial<Record<typeof evidenceLabels[number], string>> {
  readonly kind: 'snapshot'
  readonly source: string
  readonly subject: string
  readonly metric: string
  readonly value: number | typeof UNKNOWN
  readonly effectiveAt: string
  readonly evidenceRole: EvidenceRole
  readonly dateConfidence: DateConfidence
  readonly match: typeof countMatches[number]
  readonly excerpt?: string
}

export function dateConfidence(date: string): DateConfidence {
  return date === UNKNOWN ? UNKNOWN : 'explicit'
}
