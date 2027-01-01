import { env } from 'cloudflare:test'
import { app } from '@server/app'
import { expect, it } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

it('limits subscription changes to admins and never returns pairing credentials', async () => {
  const request = async (role: 'admin' | 'user', method: string) => {
    const id = crypto.randomUUID()
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id,name,email,role,disabled,created_at,updated_at) VALUES (?, 'Relay', ?, ?, 0, ?, ?)",
      ).bind(id, `${id}@app.test`, role, Date.now(), Date.now()),
      sessionInsert(env.DB, id, id),
    ])
    return app.fetch(
      new Request('https://app.test/api/playback-lines', {
        method,
        headers: { cookie: await sessionCookie(id), 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ action: 'pair', key: 'a'.repeat(64) }) : undefined,
      }),
      env,
    )
  }
  expect((await request('user', 'POST')).status).toBe(403)
  expect((await request('admin', 'POST')).status).toBe(204)
  const response = await request('user', 'GET')
  expect(await response.json()).toEqual({ paired: true, online: false, lines: [], error: false, updated: 0 })
})

it('rejects unknown relays and returns authenticated ranged media with flow control', async () => {
  const relay = env.STREAM_RELAY.getByName(crypto.randomUUID())
  const call = (path: string, body?: string) =>
    relay.fetch(`https://relay/${path}`, body ? { method: 'POST', body } : undefined)
  const auth = `Bearer ${'1'.repeat(64)}`
  const connect = () => relay.fetch('https://relay/connect', { headers: { Upgrade: 'websocket', Authorization: auth } })
  expect((await connect()).status).toBe(403)
  const hash = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(auth))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('')
  await call('pair', hash)
  const ws = (await connect()).webSocket!
  ws.accept()
  try {
    ws.send(
      JSON.stringify({
        status: { updated: 1, error: false, lines: [{ id: '0123456789abcdef', name: 'Test', delay: null }] },
      }),
    )
    await expect.poll(async () => (await (await call('status')).json<{ lines: unknown[] }>()).lines.length).toBe(1)
    expect((await call('play', JSON.stringify({ action: 'play', line: 'wrong' }))).status).toBe(503)
    ws.addEventListener('message', (event) => {
      const { action, id } = JSON.parse(String(event.data))
      if (action === 'play') {
        ws.send(
          JSON.stringify({
            id,
            code: 206,
            headers: { 'content-range': 'bytes 10-14/20', 'content-type': 'video/mp4' },
          }),
        )
        ws.send(new TextEncoder().encode(`${id}hello`))
      }
      if (action === 'credit') ws.send(JSON.stringify({ id, done: true }))
    })
    const result = await call('play', JSON.stringify({ action: 'play', line: 'auto' }))
    expect(result.status).toBe(206)
    expect(result.headers.get('content-range')).toBe('bytes 10-14/20')
    expect(await result.text()).toBe('hello')
  } finally {
    ws.close()
  }
}, 15000)
