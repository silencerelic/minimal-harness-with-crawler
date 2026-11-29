/**
 * `/provider` command shared by the full-screen TUI and the line REPL. It reads
 * and updates the runtime selection on `ctx.web`; no plugin tree is reloaded.
 * @module @agent-crawler/app/providers
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../core/error/index.ts'
import type { WebProviderSelection } from '../core/web/index.ts'

const USAGE = '用法：/provider、/provider search <id> 或 /provider fetch <id>'

/**
 * Apply one `/provider` command.
 * @param ctx - mounted context providing `ctx.web`.
 * @param rest - text after the `/provider` token.
 * @returns a user-facing message.
 * @throws {@link HarnessError} for usage errors or an unavailable provider.
 */
export function handleProviderCommand(ctx: Context, rest: string): string {
  const args = rest.trim().split(/\s+/).filter((part) => part.length > 0)
  if (args.length === 0) return describeProviders(ctx)

  const [capability, id, ...extra] = args
  if (id === undefined || extra.length > 0) {
    throw new HarnessError(USAGE, 'PROVIDER_COMMAND_INVALID')
  }
  if (capability === 'search') {
    ctx.web.selectSearchProvider(id)
    return `搜索 provider 已切换为 ${id}。`
  }
  if (capability === 'fetch') {
    ctx.web.selectFetchProvider(id)
    return `抓取 provider 已切换为 ${id}。`
  }
  throw new HarnessError(
    `未知能力：${capability ?? ''}。${USAGE}`,
    'PROVIDER_COMMAND_INVALID',
  )
}

/**
 * Format the current selection and the registered alternatives.
 * @param ctx - mounted context providing `ctx.web`.
 * @returns a multi-line summary.
 */
export function describeProviders(ctx: Context): string {
  return [
    `搜索：${selectionLabel(ctx.web.listSearchProviders())}`,
    `抓取：${selectionLabel(ctx.web.listFetchProviders())}`,
    USAGE,
  ].join('\n')
}

/** Format one capability's selected and available providers. */
function selectionLabel(entries: readonly WebProviderSelection[]): string {
  if (entries.length === 0) return '没有已挂载的 provider'

  const selected = entries.find((entry) => entry.selected)
  const usable = entries.filter((entry) => entry.available).map((entry) => entry.id)
  const unavailable = entries.filter((entry) => !entry.available).map((entry) => entry.id)
  const head = selected !== undefined
    ? selected.id
    : usable.length === 1 ? `${usable[0]}（自动）`
      : usable.length === 0 ? '未选择'
        : '未选择（多个可用）'

  const parts = [head, `可用：${usable.length === 0 ? '无' : usable.join(', ')}`]
  if (unavailable.length > 0) parts.push(`不可用：${unavailable.join(', ')}`)
  return parts.join(' · ')
}
