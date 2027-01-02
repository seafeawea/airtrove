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
  if (e.data?.type === 'airtrove-direct' && e.source?.id) {
    reserves.delete(e.source.id)
    if (warming?.clientId === e.source.id) warming.controller.abort()
    return
  }
  if (e.data?.type === 'airtrove-reserve' && e.source?.id) {
    const at = performance.now()
    for (const [id, item] of reserves) if (at - item.at > 12000) reserves.delete(id)
    reserves.set(e.source.id, { at, reserve: e.data.reserve })
    return
  }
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

const checks = new Map()
const reserves = new Map()

function check(request, clientId, hint = false) {
  const signed = new URL(request.url).pathname.startsWith('/sg-video/')
  const key = signed && clientId ? JSON.stringify([clientId, request.url]) : null
  if (key && checks.has(key)) return checks.get(key)
  const headers = new Headers()
  if (hint) headers.set('X-Airtrove-Resume', request.headers.get('X-Airtrove-Resume'))
  const result = fetch(request.url, {
    method: 'HEAD',
    headers,
    mode: 'same-origin',
    credentials: signed ? 'omit' : 'same-origin',
    redirect: signed ? 'error' : 'follow',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
  }).finally(() => {
    if (key) checks.delete(key)
  })
  if (key) checks.set(key, result)
  return result
}

function aheadBytes(clientId) {
  const sample = reserves.get(clientId)
  if (!sample || performance.now() - sample.at > 12000) return 0
  if (sample.reserve === 'low') return 4 * UNIT
  if (sample.reserve === 'normal') return 2 * UNIT
  return 0
}

async function joinWarm(state, key) {
  const job = warming
  const [id, index] = key
  if (!job || job.id !== id || !same(state, job.state) || !job.pending.has(index)) return
  await job.pending.get(index)
  return lookup(state, key)
}

async function media(request, clientId, warmHead, job) {
  const range = request.headers.get('Range')
  const part = /^bytes=(\d+)-(\d*)$/i.exec(range ?? '')
  if ((range && !part) || request.headers.has('If-Range')) return
  const state = await transaction(false, (state, _, __, done) => done(state))
  if (!state?.enabled || !state.owner) return
  // An authenticated HEAD follows the same signed redirect as the player.
  // Even a full hit requires a live authorization check and current strong ETag.
  const checking = performance.now()
  const head = warmHead ?? await check(request, clientId)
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
  if (job) {
    if (job.id && (job.id !== id || !same(state, job.state))) return
    job.id = id
    job.state = state
  } else if (warming?.id && warming.id !== id && warming.clientId === clientId) {
    warming.controller.abort()
  }
  async function cached(offset) {
    const k = key(offset)
    const hit = await lookup(state, k)
    if (hit || warmHead) return hit
    return joinWarm(state, k)
  }
  let local = await cached(pos)
  const headers = new Headers(head.headers)
  headers.delete('Content-Encoding')
  headers.delete('Transfer-Encoding')
  headers.set('Content-Length', String(end - pos + 1))
  if (range) headers.set('Content-Range', `bytes ${pos}-${end}/${size}`)
  headers.set('X-Airtrove-Local', local ? 'hit' : 'miss')
  const abort = new AbortController()
  if (request.signal.aborted) return
  request.signal.addEventListener('abort', () => abort.abort(), { once: true })
  let reader
  let pending
  let writable = limit > 0
  let activeEnd = -1
  let next
  let preloaded = false
  const segmented = !warmHead && clientId && /^video\/mp4\b/i.test(headers.get('Content-Type') ?? '') && !part?.[2]
  function boundary(start) {
    if (!segmented || !reserves.has(clientId)) return end
    const count = aheadBytes(clientId) ? (start === 0 ? 4 : 8) : 16
    return Math.min(end, (Math.floor(start / UNIT) + count) * UNIT - 1)
  }
  async function download(start, stop, speculative) {
    const began = performance.now()
    const response = await fetch(head.url, {
      headers: { Range: `bytes=${start}-${stop}` },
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
      response.headers.get('Content-Range') !== `bytes ${start}-${stop}/${size}` ||
      (response.headers.has('Content-Encoding') && response.headers.get('Content-Encoding') !== 'identity')
    ) {
      await response.body?.cancel().catch(() => {})
      throw new Error('Invalid video range')
    }
    const timing = response.headers.get('Server-Timing') ?? ''
    report(0, 0, {
      responseMs: performance.now() - began,
      cache: response.headers.get('X-Airtrove-Cache'),
      driveMs: Number(/sg_drive;dur=([\d.]+)/.exec(timing)?.[1]),
      blockMs: Number(/sg_block;dur=([\d.]+)/.exec(timing)?.[1]),
    })
    if (!speculative || typeof TransformStream === 'undefined' || typeof ByteLengthQueuingStrategy === 'undefined') {
      return { stream: response.body.getReader(), metered: false }
    }
    const queue = new ByteLengthQueuingStrategy({ highWaterMark: 4 * UNIT })
    const metered = new TransformStream({
      transform(chunk, sink) {
        report(0, chunk.length)
        sink.enqueue(chunk)
      },
    }, undefined, queue)
    return { stream: response.body.pipeThrough(metered, { signal: abort.signal }).getReader(), metered: true }
  }
  async function connect() {
    if (next) {
      activeEnd = next.stop
      const fetched = await next.reader
      next = null
      if (fetched) {
        reader = fetched.stream
        preloaded = fetched.metered
        return
      }
    }
    preloaded = false
    activeEnd = boundary(pos)
    reader = (await download(pos, activeEnd, false)).stream
  }
  function schedule() {
    if (!segmented || next || activeEnd >= end || abort.signal.aborted) return
    const window = aheadBytes(clientId)
    if (!window || activeEnd - pos + 1 > window) return
    const start = activeEnd + 1
    const stop = boundary(start)
    next = { stop, reader: download(start, stop, true).catch(() => null) }
  }
  if (!local) await connect()
  const body = new ReadableStream({
    async pull(controller) {
      if (pos > end) {
        report(0, 0, {})
        controller.close()
        return
      }
      if (!reader && next) await connect()
      if (!reader) {
        const block = local ?? (await cached(pos).catch(() => null))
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
      schedule()
      const { value, done } = await reader.read().catch((error) => {
        abort.abort()
        throw error
      })
      if (done || !value?.length || value.length > activeEnd - pos + 1) {
        abort.abort()
        throw new Error('Short video response')
      }
      if (!warmHead) controller.enqueue(value)
      if (!preloaded) report(0, value.length)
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
      if (warmHead) controller.enqueue(value)
      if (pos > activeEnd) {
        await reader.cancel().catch(() => {})
        reader = null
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

function mp4Offset(data, seconds) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const u32 = (pos) => view.getUint32(pos)
  function* boxes([lo, end]) {
    for (let i = lo; i + 8 <= end;) {
      const n = u32(i)
      if (n < 8 || i + n > end) break
      yield [String.fromCharCode(...data.subarray(i + 4, i + 8)), [i + 8, i + n]]
      i += n
    }
  }
  function box(parent, type) {
    for (const [kind, bounds] of boxes(parent)) if (kind === type) return bounds
  }
  function table(parent, type, stride) {
    const bounds = box(parent, type)
    if (!bounds) return
    const [base, end] = bounds
    const count = u32(base + 4)
    if (base + 8 + count * stride > end) throw new Error('Invalid MP4 table')
    return { count, at: (i, field = 0) => u32(base + 8 + i * stride + field * 4) }
  }
  const moov = box([0, data.length], 'moov')
  if (!moov) return
  for (const [type, track] of boxes(moov)) {
    if (type !== 'trak') continue
    const mdia = box(track, 'mdia')
    if (u32(box(mdia, 'hdlr')[0] + 8) !== 0x76696465) continue
    const [mdhd] = box(mdia, 'mdhd')
    let ticks = seconds * u32(mdhd + (data[mdhd] ? 20 : 12))
    const stbl = box(box(mdia, 'minf'), 'stbl')
    const times = table(stbl, 'stts', 8)
    let sample = 1
    let found = false
    for (let i = 0; i < times.count; i++) {
      const count = times.at(i)
      const delta = times.at(i, 1)
      if (ticks < count * delta) {
        sample += Math.floor(ticks / delta)
        found = true
        break
      }
      ticks -= count * delta
      sample += count
    }
    if (!found) return
    const sync = table(stbl, 'stss', 4)
    if (sync) {
      let lo = 0
      let hi = sync.count
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (sync.at(mid) <= sample) lo = mid + 1
        else hi = mid
      }
      if (lo) sample = sync.at(lo - 1)
    }
    const narrow = table(stbl, 'stco', 4)
    const chunks = narrow ?? table(stbl, 'co64', 8)
    const map = table(stbl, 'stsc', 12)
    for (let i = 0; i < map.count; i++) {
      const first = map.at(i)
      const per = map.at(i, 1)
      const end = i + 1 < map.count ? map.at(i + 1) : chunks.count + 1
      if (!first || !per || end <= first || end > chunks.count + 1) return
      if (sample <= (end - first) * per) {
        const index = first - 1 + Math.floor((sample - 1) / per)
        return narrow ? chunks.at(index) : chunks.at(index) * 4294967296 + chunks.at(index, 1)
      }
      sample -= (end - first) * per
    }
  }
}

async function warmRange(job, head, first, last, prefix) {
  const signal = job.controller.signal
  if (signal.aborted || last < first) return
  const start = first * UNIT
  for (let i = first; i <= last; i++) {
    job.pending.set(i, new Promise((resolve) => job.waiting.set(i, resolve)))
  }
  const range = new Request(job.url, {
    headers: { Range: `bytes=${start}-${(last + 1) * UNIT - 1}` },
    signal,
  })
  let reader
  let stalled
  const progress = () => {
    clearTimeout(stalled)
    stalled = setTimeout(() => job.controller.abort(), 8000)
  }
  try {
    progress()
    const response = await media(range, null, head, job)
    if (!response?.body) return
    reader = response.body.getReader()
    const data = prefix?.data
    let received = 0
    let wanted = prefix && !first ? UNIT : (last - first + 1) * UNIT
    while (!signal.aborted && received < wanted) {
      const { value, done } = await reader.read()
      if (done) break
      progress()
      data?.set(value, start + received)
      const before = Math.floor(received / UNIT)
      received += value.length
      if (prefix && !first && before === 0 && !prefix.tail &&
          (received >= UNIT || (received >= 16384 && received - value.length < 16384))) {
        const total = mp4WarmPrefixSize(data.subarray(0, Math.min(received, UNIT)))
        wanted = Math.min(4 * UNIT, total)
        if (total > wanted) prefix.tail = warmRange(job, head, 4, total / UNIT - 1, prefix).catch(() => 0)
      }
      for (let i = before; i < Math.floor(received / UNIT); i++) {
        job.waiting.get(first + i)?.(true)
        job.waiting.delete(first + i)
      }
    }
    return received
  } finally {
    clearTimeout(stalled)
    for (let i = first; i <= last; i++) {
      job.waiting.get(i)?.()
      job.waiting.delete(i)
      job.pending.delete(i)
    }
    await reader?.cancel().catch(() => {})
  }
}

async function warm(request, checked, clientId) {
  const head = await checked
  if (head.status !== 200 || !/^video\/mp4\b/i.test(head.headers.get('Content-Type') ?? '')) return
  const seconds = Number(request.headers.get('X-Airtrove-Resume'))
  if (performance.now() - lastPlayback < 15000 || (warming?.url === request.url && warming.seconds === seconds)) return
  warming?.controller.abort()
  const controller = new AbortController()
  const job = { controller, url: request.url, clientId, seconds, pending: new Map(), waiting: new Map() }
  warming = job
  const timeout = setTimeout(() => controller.abort(), 20000)
  try {
    const prefix = { data: new Uint8Array(8 * UNIT) }
    const front = await warmRange(job, head, 0, 3, prefix)
    const tail = await prefix.tail
    if (!front || !Number.isFinite(seconds) || seconds <= 0 || controller.signal.aborted) return
    const data = prefix.data.subarray(0, front + (tail || 0))
    const offset = mp4Offset(data, seconds)
    const size = Number(head.headers.get('Content-Length'))
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return
    const index = Math.floor(offset / UNIT)
    const first = Math.max(Math.floor(data.length / UNIT), index - 1)
    await warmRange(job, head, first, Math.min(index + 2, Math.ceil(size / UNIT) - 1), false)
  } finally {
    clearTimeout(timeout)
    controller.abort()
    if (warming === job) warming = null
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
    const checked = check(req, event.clientId, true)
    event.respondWith(checked.then((head) => head.clone()))
    event.waitUntil(warm(req, checked, event.clientId).catch(() => {}))
    return
  }
  if (
    !url.pathname.startsWith('/sg-video/') &&
    !(url.searchParams.get('line') === 'sg' && /^\/api\/media-files\/[^/]+\/stream$/.test(url.pathname))
  )
    return
  lastPlayback = performance.now()
  event.respondWith(
    media(req, event.clientId)
      .catch(() => null)
      .then((response) => response ?? fetch(req)),
  )
})
