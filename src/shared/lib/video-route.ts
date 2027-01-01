export type Line = '' | 'sg'
export type Preference = Line | 'auto'
type Sample = { at: number; ms: number; failed: boolean }
const recent = new Map<string, Sample>()
const probing = new Map<string, number>()

export function clearRouteHistory() {
  recent.clear()
  probing.clear()
}

export function routePreference(userId: string): Preference {
  try {
    const value = localStorage.getItem(`airtrove.video-route.${userId}`)
    if (value === '' || value === 'sg') return value
  } catch {}
  return 'auto'
}

export function recordRoute(userId: string, line: Line, ms: number, failed = false) {
  const key = `${userId}:${line}`
  const prev = recent.get(key)
  const at = Date.now()
  const smooth = prev && !prev.failed && !failed && at - prev.at < 300000
  recent.set(key, { at, ms: smooth ? prev.ms * 0.35 + ms * 0.65 : ms, failed })
}

export function bestRoute(userId: string): Line {
  const score = (line: Line) => {
    const s = recent.get(`${userId}:${line}`)
    if (!s || Date.now() - s.at > (s.failed ? 120000 : 300000)) return 3000
    return s.failed ? 30000 : s.ms
  }
  return score('sg') < score('') * 0.85 ? 'sg' : ''
}

// A cross-origin fetch may be blocked by CORS even when native playback works.
// Only compare verified ranges. Never treat a blocked probe as playback failure.
async function sample(url: string) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4500)
  try {
    const start = performance.now()
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-131071' },
      signal: controller.signal,
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    })
    if (response.status !== 206 || !response.body) return null
    const reader = response.body.getReader()
    let total = 0
    while (total < 131072) {
      const { value, done } = await reader.read()
      if (done) return null
      total += value.byteLength
    }
    return performance.now() - start
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export async function compareRoutes(userId: string, fileId: string, sg: string) {
  if (
    typeof window !== 'undefined' &&
    !['movie.seafeawea.party', 'test2.seafeawea.party', '127.0.0.1', 'localhost'].includes(location.hostname)
  )
    return
  const now = Date.now()
  if (now - (probing.get(userId) ?? 0) < 60000) return
  probing.set(userId, now)
  const [direct, relay] = await Promise.all([
    sample(`/api/media-files/${encodeURIComponent(fileId)}/stream`),
    sample(sg),
  ])
  if (direct === null || relay === null) return
  recordRoute(userId, '', direct)
  recordRoute(userId, 'sg', relay)
}
