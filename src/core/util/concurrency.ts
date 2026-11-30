/**
 * Bounded-concurrency helpers shared by crawl and fused web search.
 * @module @agent-crawler/util/concurrency
 */

/**
 * Map items through an async task with a fixed worker pool, preserving input
 * order in the result array. A rejected task rejects the whole mapping; callers
 * that need partial failure isolation must catch inside `task`.
 * @param items - inputs in their intended order.
 * @param limit - maximum number of tasks in flight.
 * @param task - async work for one item.
 * @returns one result per input, in input order.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError('mapLimit requires a positive integer concurrency limit')
  }
  if (items.length === 0) return []

  const results = new Array<R>(items.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      const item = items[index]
      if (item === undefined) return
      results[index] = await task(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
