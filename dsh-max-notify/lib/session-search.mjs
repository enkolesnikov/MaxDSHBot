/**
 * Compatibility wrapper around the host Session search API.
 *
 * DSH 0.4 removed the unary `sessionController.search` in favour of
 * `searchStream` (matches/done frames). Older 0.2/0.3 hosts still expose the
 * unary method, so use it when present and fall back to the stream otherwise.
 */

/**
 * @param {object | undefined} controller - `ctx.get('sessionController')`
 * @param {string} query - search text
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, items?: Array<object>, hasMore?: boolean, error?: string }>}
 */
export async function searchSessionsCompat(controller, query, { timeoutMs = 15000 } = {}) {
  if (!controller) return { ok: false, error: 'поиск недоступен' }
  const text = String(query ?? '')
  if (typeof controller.search === 'function') {
    try {
      const value = await controller.search({ query: text }, AbortSignal.timeout(timeoutMs))
      return {
        ok: true,
        items: Array.isArray(value?.items) ? value.items : [],
        hasMore: value?.hasMore === true,
      }
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
  }
  if (typeof controller.searchStream !== 'function') return { ok: false, error: 'поиск недоступен' }

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  timer.unref?.()
  try {
    const items = []
    let hasMore = false
    let available = true
    for await (const frame of controller.searchStream({ query: text }, abort.signal)) {
      if (frame?.type === 'matches' && Array.isArray(frame.items)) items.push(...frame.items)
      else if (frame?.type === 'done') {
        hasMore = frame.hasMore === true
        if (frame.available === false) available = false
      }
    }
    if (!available && items.length === 0) {
      return { ok: false, error: 'индекс поиска недоступен' }
    }
    return { ok: true, items, hasMore }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  } finally {
    clearTimeout(timer)
  }
}
