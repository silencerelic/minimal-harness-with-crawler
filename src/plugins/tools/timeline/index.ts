import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SessionId } from '../../../core/session/index.ts'
import type {} from '../../../core/timeline/index.ts'
import { countMatches, dateConfidenceValues, evidenceRoles } from '../../../core/timeline/evidence.ts'
import { defineTool } from '../../../core/tools/index.ts'

export const name = 'tool-timeline'
export const inject = ['tools', 'timeline', 'sessions']
export interface Config { build?: boolean; calculate?: boolean }
export const Config: z<Config> = z.object({
  build: z.boolean().default(true),
  calculate: z.boolean().default(true),
})

const string = { type: 'string' }
const BUILD_TOOL = 'build_timeline'

/** Reuse the original validated inputs from a completed build in this turn. */
function builtArgs(ctx: Context, session: SessionId, ref: string): Readonly<Record<string, unknown>> {
  const events = ctx.sessions.events(session)
  const call = events.findLast(event => event.type === 'tool/call' && event.callId === ref)
  const turn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (call?.type !== 'tool/call' || call.name !== BUILD_TOOL || turn?.type !== 'turn/start' || call.seq <= turn.seq ||
    !events.some(event => event.type === 'tool/result' && event.seq > call.seq &&
      event.message.toolCallId === ref && !event.message.isError)) {
    throw new Error('timelineRef must refer to a successful build_timeline call in the current turn')
  }
  return call.args
}

const recordSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['snapshot', 'change', 'coverage'] },
    source: { ...string, description: 'Source URL or source reference.' },
    value: { type: 'integer', description: 'Cumulative snapshot or signed change including removals and corrections.' },
    id: { ...string, description: 'Stable change ID shared by duplicate reports.' },
    effectiveAt: { ...string, description: 'Snapshot as-of time.' },
    eventAt: { ...string, description: 'Occurrence time of a change.' },
    from: string, through: string, subject: string, metric: string,
    fetchedAt: string, publishedAt: string, updatedAt: string, archivedAt: string, timeSource: string,
    dateLabel: string, provider: string, sourceType: string, excerpt: string,
    evidenceRole: { ...string, enum: evidenceRoles },
    dateConfidence: { ...string, enum: dateConfidenceValues },
    match: { ...string, enum: countMatches, description: 'Search annotation relative to its original cutoff.' },
  },
  required: ['source', 'kind'],
  additionalProperties: false,
}

export function apply(ctx: Context, config: Config): void {
  const properties = {
    subject: string, metric: { ...string, description: 'One metric with its unit.' },
    zone: { ...string, description: 'Fixed offset for calendar dates, e.g. +08:00. Default Z.' },
    records: {
      type: 'array', items: recordSchema, maxItems: ctx.timeline.maxRecords,
      description: 'Snapshots use effectiveAt and value. Attributed Count evidence snapshots from web tools use the same fields. Changes use id, eventAt and value. Coverage asserts all changes documented in (from, through]. Dates denote day end for boundaries. ISO timestamps include zone. Unknown time may be omitted.',
    },
  }
  const required = ['subject', 'metric', 'records']
  if (config.build ?? true) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: BUILD_TOOL,
      description: 'Sort sourced observations, merge duplicate event IDs and expose conflicts. Returns a timelineRef usable by calculate_changes in this turn.',
      parameters: { type: 'object', properties, required, additionalProperties: false },
      async execute(args, exec) { return { ...ctx.timeline.build(args), timelineRef: exec.toolCallId } },
    })))
  }
  if (config.calculate ?? true) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: 'calculate_changes',
      description: 'Compute a cumulative count at target or net change in (from, target]. Supply records directly or use timelineRef from build_timeline in this turn.',
      parameters: {
        type: 'object', properties: {
          ...properties, target: string, from: string,
          timelineRef: { ...string, description: 'Reference returned by build_timeline. Replaces subject, metric, zone and records.' },
        },
        required: ['target'], additionalProperties: false,
      },
      async execute(args, exec) {
        if (args.timelineRef === undefined) return ctx.timeline.calculate(args)
        if (typeof args.timelineRef !== 'string' || !args.timelineRef.trim()) throw new Error('Expected nonempty timelineRef')
        if (required.some(key => Object.hasOwn(args, key)) || Object.hasOwn(args, 'zone')) {
          throw new Error('Use timelineRef or subject, metric, zone and records')
        }
        const input = builtArgs(ctx, exec.agent.sessionId, args.timelineRef)
        return ctx.timeline.calculate({ ...input, target: args.target, from: args.from })
      },
    })))
  }
}
