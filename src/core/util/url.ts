/**
 * URL normalization shared by crawl deduplication and search-result fusion.
 * @module @agent-crawler/util/url
 */

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'igshid',
])

/**
 * Canonicalize an HTTP(S) URL for deduplication. Fragments and common
 * tracking parameters are removed and query parameters are sorted.
 * @param raw - absolute URL or a reference relative to `base`.
 * @param base - optional base URL.
 * @returns the canonical URL, or undefined when it is not HTTP(S).
 */
export function canonicalizeUrl(raw: string, base?: string): string | undefined {
  let url: URL
  try {
    url = base === undefined ? new URL(raw) : new URL(raw, base)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    const normalized = key.toLowerCase()
    if (normalized.startsWith('utm_') || TRACKING_PARAMS.has(normalized)) {
      url.searchParams.delete(key)
    }
  }
  url.searchParams.sort()
  return url.href
}
