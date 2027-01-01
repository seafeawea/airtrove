import { z } from 'zod'

const line = z.object({
  id: z.string().regex(/^[a-f0-9]{16}$/),
  name: z.string().max(80),
  delay: z.number().nonnegative().nullable(),
})
const status = z.object({ lines: z.array(line).max(128), updated: z.number(), error: z.boolean() })
type State = z.infer<typeof status>
type Job = {
  resolve: (response: Response) => void
  socket: WebSocket
  timer: ReturnType<typeof setTimeout>
  writer?: WritableStreamDefaultWriter<Uint8Array>
}

const unavailable = () => new Response(null, { status: 503 })
async function digest(value: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

export class StreamRelay {
  private jobs = new Map<string, Job>()
  constructor(private state: DurableObjectState) {}

  private socket() {
    return this.state.getWebSockets().find((ws) => ws.readyState === 1)
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    const kv = this.state.storage.kv
    if (path === '/connect') {
      const auth = request.headers.get('Authorization') ?? ''
      if (!/^Bearer [a-f0-9]{64}$/.test(auth) || (await digest(auth)) !== kv.get('hash'))
        return new Response(null, { status: 403 })
      this.disconnect()
      const pair = new WebSocketPair()
      this.state.acceptWebSocket(pair[1])
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    if (path === '/pair') {
      const hash = await request.text()
      this.disconnect()
      kv.delete('status')
      kv.put('hash', hash)
      return new Response(null, { status: 204 })
    }
    if (path === '/unlink') {
      this.disconnect()
      kv.delete('status')
      kv.delete('hash')
      return new Response(null, { status: 204 })
    }
    const ws = this.socket()
    const current = kv.get<State>('status')
    if (path === '/status')
      return Response.json(
        {
          paired: !!kv.get('hash'),
          online: !!ws,
          lines: ws ? (current?.lines ?? []) : [],
          updated: current?.updated ?? 0,
          error: current?.error ?? false,
        },
        { headers: { 'cache-control': 'private, no-store' } },
      )
    if (!ws) return unavailable()
    const command = await request.json<{ action: string; line?: string }>()
    if (
      command.action === 'play' &&
      (!current?.lines.length || (command.line !== 'auto' && !current.lines.some((x) => x.id === command.line)))
    )
      return unavailable()
    if (this.jobs.size >= 12) return unavailable()
    const id = crypto.randomUUID()
    return new Promise<Response>((resolve) => {
      const job = {
        resolve,
        socket: ws,
        timer: setTimeout(() => this.abort(id), command.action === 'play' ? 12000 : 48000),
      }
      this.jobs.set(id, job)
      try {
        ws.send(JSON.stringify({ ...command, id }))
      } catch {
        this.abort(id)
      }
    })
  }

  private disconnect() {
    for (const ws of this.state.getWebSockets()) ws.close(1000, 'reset')
    for (const id of this.jobs.keys()) this.abort(id)
  }

  private abort(id: string) {
    const job = this.jobs.get(id)
    if (!job) return
    clearTimeout(job.timer)
    this.jobs.delete(id)
    job.resolve(unavailable())
    void job.writer?.abort().catch(() => {})
    if (job.socket.readyState === 1) job.socket.send(JSON.stringify({ action: 'cancel', id }))
  }

  webSocketClose(ws: WebSocket) {
    for (const [id, job] of this.jobs) if (job.socket === ws) this.abort(id)
  }

  webSocketError(ws: WebSocket) {
    this.webSocketClose(ws)
  }

  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (ws !== this.socket()) return
    if (typeof data !== 'string') {
      const id = new TextDecoder().decode(data.slice(0, 36))
      const job = this.jobs.get(id)
      if (!job?.writer) return
      clearTimeout(job.timer)
      job.timer = setTimeout(() => this.abort(id), 60000)
      void job.writer
        .write(new Uint8Array(data, 36))
        .then(() => {
          if (this.jobs.has(id) && ws.readyState === 1) ws.send(JSON.stringify({ action: 'credit', id }))
        })
        .catch(() => this.abort(id))
      return
    }
    const msg = JSON.parse(data)
    if (msg.status) {
      const update = status.safeParse(msg.status)
      if (update.success) this.state.storage.kv.put('status', update.data)
    }
    const job = this.jobs.get(msg.id)
    if (!job) return
    if (msg.error) {
      this.abort(msg.id)
      return
    }
    clearTimeout(job.timer)
    if (msg.headers && !job.writer) {
      const headers = new Headers({
        'cache-control': 'private, no-store, no-transform',
        'X-Content-Type-Options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      })
      for (const name of ['content-range', 'accept-ranges', 'content-length'])
        if (msg.headers[name]) headers.set(name, msg.headers[name])
      headers.set(
        'content-type',
        /^video\/[\w.+-]+$/i.test(msg.headers['content-type'])
          ? msg.headers['content-type']
          : 'application/octet-stream',
      )
      const stream = new TransformStream<Uint8Array, Uint8Array>()
      job.writer = stream.writable.getWriter()
      void job.writer.closed.catch(() => this.abort(msg.id))
      job.timer = setTimeout(() => this.abort(msg.id), 60000)
      job.resolve(new Response(stream.readable, { headers, status: msg.code === 206 ? 206 : 200 }))
      return
    }
    this.jobs.delete(msg.id)
    if (job.writer) void job.writer.close().catch(() => {})
    else job.resolve(new Response(null, { status: 204 }))
  }
}
