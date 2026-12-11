// Only cache completed results: in-flight I/O belongs to its originating Worker request.
const values = new Map()
const failures = new Map()

export const nowSeconds = () => Math.floor(Date.now() / 1000)
export function sourceError(status) {
  return Object.assign(new Error(status), { sourceStatus: status })
}
export async function memo(key, seconds, load, capacity = 40) {
  const now = Date.now()
  for (const [k,v] of values) if (now >= v.until) values.delete(k)
  const cached = values.get(key)
  if (cached) return cached.value
  const failed = failures.get(key)
  if (failed && failed.until > now) throw failed.error
  if (failed) failures.delete(key)
  try {
    const value = await load()
    if (values.size >= capacity) values.delete(values.keys().next().value)
    values.set(key, { value, until: Date.now() + seconds * 1000 })
    return value
  } catch (error) {
    if (failures.size >= capacity) failures.delete(failures.keys().next().value)
    failures.set(key, { error, until: Date.now() + 5000 })
    throw error
  }
}
export async function bytes(url, ttl, max, options = {}) {
  const response = await fetch(url, {
    cf: options.method === 'POST' ? {} : { cacheEverything: true, cacheTtlByStatus: { '200': ttl, '400-599': 5 } },
    signal: AbortSignal.timeout(8500),
    ...options,
    headers: { 'User-Agent': 'Traverse/1.0 (+https://traverse-naq.netlify.app)', ...options.headers },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw sourceError(({ 401: 'auth_required', 403: 'access_denied', 429: 'rate_limited' })[response.status] || 'unavailable')
  }
  const reader = response.body.getReader()
  const parts = []
  let length = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.length
    if (length > max) {
      await reader.cancel()
      throw sourceError('invalid_response')
    }
    parts.push(value)
  }
  const data = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    data.set(part, offset)
    offset += part.length
  }
  return data
}
export function fresh(stamp, now, seconds) {
  return Number.isFinite(stamp) && stamp > 0 && now - stamp >= -60 && now - stamp <= seconds
}
export function statusOf(error) {
  return error.sourceStatus || 'unavailable'
}
