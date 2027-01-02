import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { expect, type Page, test } from '@playwright/test'

// Synthetic silent PCM in a video element exercises real browser Range requests.
function fixture() {
  const pcm = Buffer.alloc(1100000 + 44)
  pcm.write('RIFF')
  pcm.writeUInt32LE(pcm.length - 8, 4)
  pcm.write('WAVEfmt ', 8)
  pcm.writeUInt32LE(16, 16)
  pcm.writeUInt16LE(1, 20)
  pcm.writeUInt16LE(1, 22)
  pcm.writeUInt32LE(44100, 24)
  pcm.writeUInt32LE(88200, 28)
  pcm.writeUInt16LE(2, 32)
  pcm.writeUInt16LE(16, 34)
  pcm.write('data', 36)
  pcm.writeUInt32LE(pcm.length - 44, 40)
  return pcm
}

async function withCache(
  page: Page,
  run: (tools: {
    control: (action: string, owner?: string | null) => Promise<number>
    address: () => string
    load: () => Promise<boolean>
    hits: () => number
    file: Buffer
    deny: (value: boolean) => void
    changeVersion: () => void
    heads: () => number
    starts: number[]
  }) => Promise<void>,
  large = false,
) {
  const file = large ? Buffer.alloc(20 * 1024 * 1024 + 319) : fixture()
  if (large) {
    for (let i = 0; i < file.length; i++) file[i] = i % 251
    file.writeUInt32BE(5500000, 0)
    file.write('moov', 4)
  }
  let heads = 0
  const starts: number[] = []
  let tag = '"v1"'
  let hits = 0
  let denied = false
  const worker =
    readFileSync('public/airtrove-video-sw.js', 'utf8') +
    `
  self.addEventListener('message',event=>{
    if (event.data?.testRange) {
      const {testRange, start} = event.data
      event.waitUntil((async () => {
        const request = new Request(new URL(testRange, location.origin), {headers:{Range:'bytes='+start+'-'}})
        const response = await media(request, event.source.id)
        const data = new Uint8Array(await response.arrayBuffer())
        event.ports[0].postMessage({length:data.length, valid:data.every((v,i)=> i+start<8 || v===(i+start)%251)})
      })())
    }
    if(event.data==='simulate-full-disk'){
      navigator.storage.estimate=async()=>({quota:8*1024*1024,usage:8*1024*1024})
    }
  })`
  const server = createServer((req, res) => {
    if (req.url === '/airtrove-video-sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(worker)
      return
    }
    if (req.url?.startsWith('/api/media-files/')) {
      res.writeHead(302, { Location: `/sg-video/${req.url.split('/')[3]}` }).end()
      return
    }
    if (!req.url?.startsWith('/sg-video/')) {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<video muted preload="auto"></video>')
      return
    }
    if (denied) {
      res.writeHead(403).end()
      return
    }
    res.setHeader('X-Airtrove-Video', 'sg-vps')
    res.setHeader('Content-Type', large || req.headers['x-airtrove-resume'] ? 'video/mp4' : 'audio/wav')
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('ETag', tag)
    res.setHeader('Cache-Control', 'private, no-store')
    if (req.method === 'HEAD') {
      heads++
      res.setHeader('Content-Length', file.length)
      if (large) setTimeout(() => res.end(), 100)
      else res.end()
      return
    }
    hits++
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '')
    const lo = Number(range?.[1] ?? 0)
    starts.push(lo)
    const hi = Number(range?.[2] || file.length - 1)
    if (range) res.setHeader('Content-Range', `bytes ${lo}-${hi}/${file.length}`)
    res.setHeader('Content-Length', hi - lo + 1)
    res.writeHead(range ? 206 : 200)
    if (large && !lo) setTimeout(() => res.end(file.subarray(lo, hi + 1)), 300)
    else res.end(file.subarray(lo, hi + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('invalid server')
    await page.goto(`http://127.0.0.1:${addr.port}`)
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/airtrove-video-sw.js')
      await navigator.serviceWorker.ready
    })
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    const control = (action: string, owner: string | null = null) =>
      page.evaluate(
        ({ action, owner }) =>
          new Promise<number>((resolve) => {
            const ch = new MessageChannel()
            ch.port1.onmessage = (e) => resolve(e.data.blocks)
            navigator.serviceWorker.controller?.postMessage({ type: 'airtrove-cache', action, owner }, [ch.port2])
          }),
        { action, owner },
      )
    let serial = 0
    function address() {
      const payload = Buffer.from(
        JSON.stringify({
          kind: 'play',
          storageId: 'store',
          userId: 'member',
          objectKey: 'object',
          exp: Date.now() + 60000 + serial++,
        }),
      ).toString('base64url')
      const ticket = `${payload}.${'x'.repeat(43)}`
      return serial % 2 ? `/sg-video/${ticket}` : `/api/media-files/${ticket}/stream?line=sg`
    }
    function load() {
      return page.evaluate(
        (url) =>
          new Promise<boolean>((resolve) => {
            const video = document.querySelector('video')!
            video.oncanplay = () => resolve(true)
            video.onerror = () => resolve(false)
            video.src = url
          }),
        address(),
      )
    }
    await page.evaluate(() => {
      navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data
        if (data.type !== 'airtrove-transfer') return
        for (const key of ['local', 'network']) {
          document.body.dataset[key] = String(Number(document.body.dataset[key] ?? 0) + data[key])
        }
        if (JSON.stringify(data).includes('/sg-video/')) document.body.dataset.leak = 'yes'
      })
    })
    await control('session', 'member')
    await run({
      control,
      address,
      load,
      hits: () => hits,
      heads: () => heads,
      starts,
      file,
      deny: (value) => {
        denied = value
      },
      changeVersion: () => {
        tag = '"v2"'
      },
    })
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

test('SG shares active checks and hands warm blocks to ordered playback [spec: playback/sg-warmup]', async ({
  page,
}) => {
  await withCache(
    page,
    async ({ address, heads, starts, file }) => {
      const result = await page.evaluate(async (url) => {
        const sw = navigator.serviceWorker.controller!
        sw.postMessage({ type: 'airtrove-reserve', reserve: 'low' })
        const warm = () =>
          fetch(url, { method: 'HEAD', redirect: 'error', credentials: 'omit', headers: { 'X-Airtrove-Resume': '0' } })
        await Promise.all([warm(), warm()])
        const read = (start: number) =>
          new Promise((resolve) => {
            const c = new MessageChannel()
            c.port1.onmessage = (e) => resolve(e.data)
            sw.postMessage({ testRange: url, start }, [c.port2])
          })
        return [await read(0), await read(7312345)]
      }, address())
      expect(result).toEqual([
        { length: file.length, valid: true },
        { length: file.length - 7312345, valid: true },
      ])
      expect(heads()).toBe(3)
      expect(starts).toEqual([0, 4 * 1024 * 1024, 7 * 1024 * 1024, 15 * 1024 * 1024])
    },
    true,
  )
})

test('SG warmup respects disabled caching and supplies unmetered startup blocks [spec: playback/sg-warmup]', async ({
  page,
}) => {
  await withCache(page, async ({ address, control, hits, load }) => {
    const warmUrl = address()
    const warm = () =>
      page.evaluate(async (url) => {
        await fetch(url, {
          method: 'HEAD',
          redirect: 'error',
          credentials: 'omit',
          headers: { 'X-Airtrove-Resume': '5040' },
        })
      }, warmUrl)
    await control('disable')
    await warm()
    await control('enable')
    expect(hits()).toBe(0)
    await warm()
    await expect.poll(() => control('status')).toBeGreaterThan(0)
    await expect(page.locator('body')).not.toHaveAttribute('data-network')
    await expect(page.locator('body')).not.toHaveAttribute('data-local')
    expect(await load()).toBe(true)
    await expect
      .poll(async () => Number(await page.locator('body').getAttribute('data-local')))
      .toBeGreaterThanOrEqual(1024 * 1024)
  })
})

test('video cache validates each ticket and isolates versions, accounts and sign-out [spec: playback/sg-cache]', async ({
  page,
}) => {
  await withCache(page, async ({ control, hits, load, file, deny, changeVersion }) => {
    expect(await load()).toBe(true)
    await expect.poll(() => control('status')).toBe(2)
    await expect(page.locator('body')).toHaveAttribute('data-network', String(file.length))
    const cold = hits()
    expect(cold).toBeGreaterThan(0)
    expect(await load()).toBe(true)
    expect(hits()).toBe(cold)
    await expect(page.locator('body')).toHaveAttribute('data-local', String(file.length))
    await expect(page.locator('body')).toHaveAttribute('data-network', String(file.length))
    await expect(page.locator('body')).not.toHaveAttribute('data-leak', 'yes')
    await page.context().setOffline(true)
    try {
      expect(await load()).toBe(false)
    } finally {
      await page.context().setOffline(false)
    }
    deny(true)
    expect(await load()).toBe(false)
    deny(false)
    changeVersion()
    expect(await load()).toBe(true)
    expect(hits()).toBeGreaterThan(cold)
    await expect.poll(() => control('status')).toBe(4)
    expect(await control('session', 'other')).toBe(0)
    expect(await load()).toBe(true)
    expect(await control('status')).toBe(0)
    await control('session', 'member')
    expect(await load()).toBe(true)
    await expect.poll(() => control('status')).toBe(2)
    expect(await control('clear')).toBe(0)
    await control('disable')
    expect(await load()).toBe(true)
    expect(await control('status')).toBe(0)
    await control('enable')
    expect(await load()).toBe(true)
    await expect.poll(() => control('status')).toBe(2)
    expect(await control('session', null)).toBe(0)
    await control('session', 'member')
    await page.evaluate(() => navigator.serviceWorker.controller?.postMessage('simulate-full-disk'))
    expect(await load()).toBe(true)
    expect(await control('status')).toBe(0)
  })
})
