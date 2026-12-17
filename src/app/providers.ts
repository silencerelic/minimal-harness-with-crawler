/**
 * `/provider` command shared by the full-screen TUI and the line REPL. It reads
 * and updates the runtime selection on `ctx.web`; no plugin tree is reloaded.
 * @module @agent-crawler/app/providers
 */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '../core/error/index.ts'
import type { WebProviderSelection, WebSearchStrategy } from '../core/web/index.ts'

const USAGE = '用法：/provider、/provider search <id>[,<id>...] 或 /provider fetch <id>[,<id>...]'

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
    const ids = id.split(',').map((part) => part.trim())
    ctx.web.selectSearchProviders(ids)
    return `搜索 provider 已切换为 ${ids.join(' + ')}。`
  }
  if (capability === 'fetch') {
    const ids = id.split(',').map((part) => part.trim())
    ctx.web.selectFetchProviders(ids)
    return ids.length > 1
      ? `抓取 provider 已切换为 ${ids.join(' + ')}。`
      : `抓取 provider 已切换为 ${ids[0]}。`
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
  const search = ctx.web.searchSelection()
  const fetch = ctx.web.fetchSelection()
  return [
    `搜索：${selectionLabel(ctx.web.listSearchProviders(), search.ids, search.strategy)}`,
    `抓取：${selectionLabel(ctx.web.listFetchProviders(), fetch.ids)}`,
    USAGE,
  ].join('\n')
}

/** Format one capability's selected and available providers. */
function selectionLabel(
  entries: readonly WebProviderSelection[],
  activeIds: readonly string[] = [],
  strategy?: WebSearchStrategy,
): string {
  if (entries.length === 0) return '没有已挂载的 provider'

  const selectedIds = activeIds.length > 0
    ? activeIds
    : entries.filter((entry) => entry.selected).map((entry) => entry.id)
  const active = entries.filter((entry) => selectedIds.includes(entry.id))
  const usable = entries.filter((entry) => entry.available).map((entry) => entry.id)
  const unavailable = entries.filter((entry) => !entry.available).map((entry) => entry.id)
  const head = active.length > 1
    ? strategy === undefined
      ? active.map((entry) => entry.id).join(' + ')
      : `${active.map((entry) => entry.id).join(' + ')}（${strategy}）`
    : active.length === 1
      ? active[0]!.id
      : usable.length === 1 ? `${usable[0]}（自动）`
        : usable.length === 0 ? '未选择'
          : '未选择（多个可用）'

  const parts = [head, `可用：${usable.length === 0 ? '无' : usable.join(', ')}`]
  if (unavailable.length > 0) parts.push(`不可用：${unavailable.join(', ')}`)
  return parts.join(' · ')
}
