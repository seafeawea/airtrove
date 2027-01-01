export interface CacheInfo {
  enabled: boolean
  blocks: number
}
type Action = 'session' | 'clear' | 'status' | 'enable' | 'disable'
let registration: Promise<ServiceWorkerRegistration | null> | undefined
function register() {
  if (
    !navigator.serviceWorker ||
    !window.isSecureContext ||
    !['movie.seafeawea.party', 'test2.seafeawea.party', 'localhost', '127.0.0.1'].includes(location.hostname)
  )
    return Promise.resolve(null)
  registration ??= (async () => {
    const current = await navigator.serviceWorker.getRegistration('/')
    if (current?.active && new URL(current.active.scriptURL).pathname !== '/airtrove-video-sw.js') return null
    await navigator.serviceWorker.register('/airtrove-video-sw.js', { scope: '/', updateViaCache: 'none' })
    return navigator.serviceWorker.ready
  })().catch(() => null)
  return registration
}

export async function videoCache(action: Action, owner?: string | null): Promise<CacheInfo | null> {
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000))
  const send = async () => {
    const worker = (await register())?.active
    if (!worker) return null
    return new Promise<CacheInfo | null>((resolve) => {
      const ch = new MessageChannel()
      ch.port1.onmessage = (e) => {
        ch.port1.close()
        resolve(e.data)
      }
      worker.postMessage({ type: 'airtrove-cache', action, owner }, [ch.port2])
    })
  }
  return Promise.race([send().catch(() => null), timeout])
}
