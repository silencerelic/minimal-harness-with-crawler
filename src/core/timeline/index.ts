import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '../error/index.ts'
import { calculate } from './calculate.ts'
import { describe, field, normalize } from './normalize.ts'
import { boundary } from './time.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    timeline: TimelineService
  }
}

interface Config { maxRecords?: number }
const DEFAULT_LIMIT = 200

export class TimelineService extends Service {
  static Config: z<Config> = z.object({ maxRecords: z.number().default(DEFAULT_LIMIT) })
  readonly maxRecords: number

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'timeline')
    this.maxRecords = config.maxRecords ?? DEFAULT_LIMIT
    if (!Number.isSafeInteger(this.maxRecords) || this.maxRecords < 1) {
      throw new HarnessError('maxRecords must be a positive integer', 'TIMELINE_INVALID_CONFIG')
    }
  }

  build(args: Record<string, unknown>) {
    return describe(normalize(args, this.maxRecords))
  }

  calculate(args: Record<string, unknown>) {
    const timeline = normalize(args, this.maxRecords)
    const target = boundary(field(args, 'target'), timeline.offset)
    const from = args.from === undefined ? undefined : boundary(field(args, 'from'), timeline.offset)
    return { ...describe(timeline), calculation: calculate(timeline, target, from) }
  }
}
export default TimelineService
