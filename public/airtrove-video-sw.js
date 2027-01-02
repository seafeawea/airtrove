const UNIT = 1024 * 1024
const DB = 'airtrove-video-v1'
let opening
let warming
let lastPlayback = -Infinity
function database() {
  if (!opening)
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('settings')
        req.result.createObjectStore('blocks').createIndex('used', 'used')
      }
      req.onsuccess = () => {
        req.result.onversionchange = () => {
          req.result.close()
          opening = null
        }
        resolve(req.result)
      }
      req.onerror = () => {
        opening = null
        reject(req.error)
      }
    })
  return opening
}

async function transaction(write, run) {
  const db = await database()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['settings', 'blocks'], write ? 'readwrite' : 'readonly')
    const config = tx.objectStore('settings')
    const blocks = tx.objectStore('blocks')
    const req = config.get('state')
    let result
    req.onsuccess = () =>
      run(req.result ?? { owner: null, enabled: true, generation: 0 }, config, blocks, (value) => {
        result = value
      })
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(tx.error)
  })
}

function control(action, owner) {
  return transaction(true, (state, config, blocks, done) => {
    if ((action === 'session' && owner !== state.owner) || action === 'clear' || action === 'disable') {
      warming?.controller.abort()
      blocks.clear()
      state.generation++
    }
    if (action === 'session') state.owner = owner
    if (action === 'enable' || action === 'disable') state.enabled = action === 'enable'
    config.put(state, 'state')
    const count = blocks.count()
    count.onsuccess = () => done({ enabled: state.enabled, blocks: count.result })
  })
}

self.addEventListener('install', (e) => e.waitUntil(self.skipWaiting()))
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('message', (e) => {
  if (e.data?.type !== 'airtrove-cache' || !e.ports[0]) return
  e.waitUntil(
    control(e.data.action, e.data.owner ?? null).then(
      (value) => e.ports[0].postMessage(value),
      () => e.ports[0].postMessage(null),
    ),
  )
})

function same(a, b) {
  return a.owner && a.enabled && a.owner === b.owner && a.generation === b.generation
}

// Retain the first 8 MiB longer so long films don't immediately evict their own index.
function priority(key) {
  return Date.now() + (key[1] < 8 ? 60 * 60 * 1000 : 0)
}

function lookup(state, key) {
  return transaction(true, (current, _, blocks, done) => {
    if (!same(current, state)) return
    const req = blocks.get(key)
    req.onsuccess = () => {
      if (!req.result) return
      const data = req.result.data
      blocks.put({ used: priority(key), data }, key)
      done(data)
    }
  })
}

function store(state, key, data, limit) {
  return transaction(true, (current, _, blocks) => {
    if (!same(current, state) || limit < 1) return
    blocks.put({ used: priority(key), data }, key)
    const n = blocks.count()
    n.onsuccess = () => {
      let remove = n.result - limit
      if (remove <= 0) return
      const cursor = blocks.index('used').openKeyCursor()
      cursor.onsuccess = () => {
        const row = cursor.result
        if (!row) return
        blocks.delete(row.primaryKey)
        if (--remove > 0) row.continue()
      }
    }
  })
}

async function budget() {
  const space = await navigator.storage?.estimate?.().catch(() => null)
  if (!space?.quota) return 128
  const free = space.quota - (space.usage ?? 0)
  return Math.max(0, Math.min(1024, Math.floor(space.quota / UNIT / 5), Math.floor(free / UNIT / 2)))
}

async function identify(head, state, size, tag) {
  const dest = new URL(head.url)
  const token = /^\/sg-video\/([\w-]+)\.[\w-]{43}$/.exec(dest.pathname)
  if (!token || dest.origin !== self.location.origin || head.headers.get('X-Airtrove-Video') !== 'sg-vps') return
  const encoded = token[1].replace(/-/g, '+').replace(/_/g, '/')
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
  const claims = JSON.parse(new TextDecoder().decode(bytes))
  if (
    claims.kind !== 'play' ||
    claims.userId !== state.owner ||
    !(claims.exp > Date.now()) ||
    !claims.storageId ||
    !claims.objectKey
  )
    return
  const identity = JSON.stringify([claims.userId, claims.storageId, claims.objectKey, tag, size])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('')
}

// Only send byte deltas to the page that requested this video. Do not expose the signed path.
async function meter(clientId, request) {
  const client = clientId && (await self.clients.get(clientId))
  if (!client) return () => {}
  const url = new URL(request.url)
  url.hash = ''
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href))
  const source = Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('')
  let local = 0
  let network = 0
  let last = 0
  return (cached, received, detail) => {
    local += cached
    network += received
    const now = performance.now()
    if (!detail && now - last < 250) return
    last = now
    try {
      client.postMessage({ type: 'airtrove-transfer', source, local, network, ...detail })
    } catch {
      // A closing player must not interrupt delivery.
    }
    local = network = 0
  }
}

async function media(request, clientId, warmHead) {
  const range = request.headers.get('Range')
  const part = /^bytes=(\d+)-(\d*)$/i.exec(range ?? '')
  if ((range && !part) || request.headers.has('If-Range')) return
  const state = await transaction(false, (state, _, __, done) => done(state))
  if (!state?.enabled || !state.owner) return
  // An authenticated HEAD follows the same signed redirect as the player.
  // Even a full hit requires a live authorization check and current strong ETag.
  const checking = performance.now()
  const head = warmHead ?? await fetch(request.url, {
    method: 'HEAD',
    mode: 'same-origin',
    credentials: 'same-origin',
    cache: 'no-store',
    signal: request.signal,
  })
  const checkMs = performance.now() - checking
  const size = Number(head.headers.get('Content-Length'))
  const tag = head.headers.get('ETag')
  if (head.status !== 200 || !Number.isSafeInteger(size) || size <= 0 || !tag || !/^"[^"]+"$/.test(tag)) return
  const id = await identify(head, state, size, tag)
  if (!id) return
  const report = await meter(clientId, request).catch(() => () => {})
  report(0, 0, {
    checkMs,
    resolveMs: Number(/sg_resolve;dur=([\d.]+)/.exec(head.headers.get('Server-Timing') ?? '')?.[1]),
  })
  const limit = await budget()
  if (warmHead && (limit < 8 || request.signal.aborted)) return
  let pos = part ? Number(part[1]) : 0
  const end = part?.[2] ? Math.min(size - 1, Number(part[2])) : size - 1
  if (pos > end) return
  const key = (offset) => [id, Math.floor(offset / UNIT)]
  let local = await lookup(state, key(pos))
  const headers = new Headers(head.headers)
  headers.delete('Content-Encoding')
  headers.delete('Transfer-Encoding')
  headers.set('Content-Length', String(end - pos + 1))
  if (range) headers.set('Content-Range', `bytes ${pos}-${end}/${size}`)
  headers.set('X-Airtrove-Local', local ? 'hit' : 'miss')
  const abort = new AbortController()
  if (warmHead) request.signal.addEventListener('abort', () => abort.abort(), { once: true })
  let reader
  let pending
  let writable = limit > 0
  async function connect() {
    const start = performance.now()
    const response = await fetch(head.url, {
      headers: { Range: `bytes=${pos}-${end}` },
      mode: 'same-origin',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: abort.signal,
    })
    if (
      response.status !== 206 ||
      !response.body ||
      response.headers.get('ETag') !== tag ||
      response.headers.get('Content-Range') !== `bytes ${pos}-${end}/${size}`
    ) {
      abort.abort()
      throw new Error('Invalid video range')
    }
    reader = response.body.getReader()
    const timing = response.headers.get('Server-Timing') ?? ''
    report(0, 0, {
      responseMs: performance.now() - start,
      cache: response.headers.get('X-Airtrove-Cache'),
      driveMs: Number(/sg_drive;dur=([\d.]+)/.exec(timing)?.[1]),
      blockMs: Number(/sg_block;dur=([\d.]+)/.exec(timing)?.[1]),
    })
  }
  if (!local) await connect()
  const body = new ReadableStream({
    async pull(controller) {
      if (pos > end) {
        report(0, 0, {})
        controller.close()
        return
      }
      if (!reader) {
        const block = local ?? (await lookup(state, key(pos)).catch(() => null))
        local = null
        if (block) {
          const offset = pos % UNIT
          const bytes = block.subarray(offset, offset + end - pos + 1)
          if (bytes.length) {
            controller.enqueue(bytes)
            report(bytes.length, 0)
            pos += bytes.length
            return
          }
        }
        await connect()
      }
      // One continuous upstream request per miss. Forward immediately, then
      // retain only complete blocks. Never tee an entire movie into memory.
      const { value, done } = await reader.read()
      if (done || !value?.length || value.length > end - pos + 1) throw new Error('Short video response')
      controller.enqueue(value)
      report(0, value.length)
      let i = 0
      while (i < value.length) {
        const offset = pos % UNIT
        const length = Math.min(UNIT - offset, value.length - i)
        if (!offset && writable) pending = new Uint8Array(Math.min(UNIT, size - pos))
        if (pending) {
          pending.set(value.subarray(i, i + length), offset)
          if (offset + length === pending.length) {
            await store(state, key(pos), pending, limit).catch(() => {
              writable = false
            })
            pending = null
          }
        }
        pos += length
        i += length
      }
      if (pos > end) {
        report(0, 0, {})
        controller.close()
      }
    },
    cancel() {
      report(0, 0, {})
      abort.abort()
      return reader?.cancel().catch(() => {})
    },
  })
  return new Response(body, { status: range ? 206 : 200, headers })
}

function mp4WarmPrefixSize(first) {
  const view = new DataView(first.buffer, first.byteOffset, first.byteLength)
  for (let i = 0; i + 8 <= first.length;) {
    const size = view.getUint32(i)
    if (size < 8) break
    const kind = view.getUint32(i + 4)
    if (kind === 0x6d6f6f76) return Math.min(8, Math.ceil((i + size) / UNIT) + 1) * UNIT
    if (kind === 0x6d646174) break
    i += size
  }
  return UNIT
}

async function warm(request, checked) {
  const head = await checked
  if (head.status !== 200 || !/^video\/mp4\b/i.test(head.headers.get('Content-Type') ?? '')) return
  if (performance.now() - lastPlayback < 15000 || warming?.url === request.url) return
  warming?.controller.abort()
  const controller = new AbortController()
  warming = { controller, url: request.url }
  const timeout = setTimeout(() => controller.abort(), 15000)
  let reader
  try {
    const range = new Request(request.url, {
      headers: { Range: `bytes=0-${8 * UNIT - 1}` },
      signal: controller.signal,
    })
    const response = await media(range, null, head)
    if (!response?.body) return
    reader = response.body.getReader()
    const first = new Uint8Array(UNIT)
    let received = 0
    let wanted = UNIT
    while (!controller.signal.aborted && received < wanted) {
      const { value, done } = await reader.read()
      if (done) break
      if (received < UNIT) {
        first.set(value.subarray(0, UNIT - received), received)
        if (received + value.length >= UNIT) wanted = mp4WarmPrefixSize(first)
      }
      received += value.length
    }
  } finally {
    clearTimeout(timeout)
    if (warming?.controller === controller) warming = null
    await reader?.cancel().catch(() => {})
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  const hint = req.method === 'HEAD' && req.headers.has('X-Airtrove-Resume')
  if (!hint && (req.method !== 'GET' || req.destination !== 'video')) return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (hint) {
    if (!/^\/sg-video\/[\w-]+\.[\w-]{43}$/.test(url.pathname) || req.redirect !== 'error') return
    const checked = fetch(req)
    event.respondWith(checked)
    event.waitUntil(warm(req, checked).catch(() => {}))
    return
  }
  if (
    !url.pathname.startsWith('/sg-video/') &&
    !(url.searchParams.get('line') === 'sg' && /^\/api\/media-files\/[^/]+\/stream$/.test(url.pathname))
  )
    return
  lastPlayback = performance.now()
  warming?.controller.abort()
  event.respondWith(
    media(req, event.clientId)
      .catch(() => null)
      .then((response) => response ?? fetch(req)),
  )
})
