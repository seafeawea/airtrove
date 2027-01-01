import { Activity, Download, X } from 'lucide-react'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Startup } from '@/shared/lib/hooks/use-video-start'
import { addedSeconds } from './player-model'

interface Reading {
  measured: boolean
  speed: number | null
  bytes: number | null
  local: number
  checkMs?: number
  resolveMs?: number
  responseMs?: number
  driveMs?: number
  blockMs?: number
  cache?: string
  stalls: number
  stalledMs: number
  resolution?: string
  frames?: string
}

const initial: Reading = { measured: false, speed: null, bytes: null, local: 0, stalls: 0, stalledMs: 0 }
const mb = (v: number) => `${(v / 1e6).toFixed(2)} MB`
const seconds = (ms?: number) => (ms == null ? '—' : `${(ms / 1000).toFixed(2)} s`)
const milliseconds = (v?: number) => (v != null && Number.isFinite(v) ? `${Math.round(v)} ms` : '—')
const rate = (v: number | null) =>
  v === null ? '—' : v >= 1e6 ? `${(v / 1e6).toFixed(2)} MB/s` : `${Math.round(v / 1000)} KB/s`

function snapshot(video: HTMLVideoElement) {
  const b = video.buffered
  return Array.from({ length: b.length }, (_, i) => [b.start(i), b.end(i)] as const)
}

async function sourceDigest(src: string) {
  const url = new URL(src, location.href)
  url.hash = ''
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href))
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('')
}

export function usePlaybackStats(
  videoRef: RefObject<HTMLVideoElement | null>,
  src: string,
  sg: boolean,
  sizeBytes: number | undefined,
) {
  const [reading, update] = useState<Reading>(initial)
  const totals = useRef({ stalls: 0, ms: 0 })
  useEffect(() => {
    const video = videoRef.current
    if (!video || !src) return
    const stats = { ...initial, stalls: totals.current.stalls, stalledMs: totals.current.ms }
    update({ ...stats })
    let last = snapshot(video)
    let playing = false
    let since: number | null = null
    let samples = [{ at: performance.now(), bytes: 0 }]
    let digest = ''
    if (sg)
      void sourceDigest(src)
        .then((value) => {
          digest = value
        })
        .catch(() => undefined)
    const message = (event: MessageEvent) => {
      const m = event.data
      if (
        !digest ||
        m?.type !== 'airtrove-transfer' ||
        m.source !== digest ||
        event.source !== navigator.serviceWorker.controller
      )
        return
      if (!stats.measured) {
        stats.measured = true
        stats.bytes = 0
        samples = [{ at: samples[0].at, bytes: 0 }]
      }
      stats.bytes = (stats.bytes ?? 0) + m.network
      stats.local += m.local
      if (m.checkMs != null) {
        stats.checkMs = m.checkMs
        stats.resolveMs = m.resolveMs
      }
      if (m.responseMs != null) {
        stats.cache = m.cache
        stats.responseMs = m.responseMs
        stats.driveMs = m.driveMs
        stats.blockMs = m.blockMs
      }
    }
    const finish = () => {
      if (since !== null) totals.current.ms += performance.now() - since
      since = null
    }
    const pause = () => {
      finish()
      playing = false
    }
    const resume = () => {
      finish()
      playing = true
    }
    const wait = () => {
      if (!playing || video.paused || video.seeking || video.ended || since !== null) return
      since = performance.now()
      totals.current.stalls++
    }
    const reset = () => {
      pause()
      last = snapshot(video)
      samples = [{ at: performance.now(), bytes: stats.bytes ?? 0 }]
      stats.speed = null
    }
    const events = { playing: resume, waiting: wait, pause, ended: pause, seeking: reset, emptied: reset, error: pause }
    for (const [name, handler] of Object.entries(events)) video.addEventListener(name, handler)
    if (sg) navigator.serviceWorker?.addEventListener('message', message)
    const timer = window.setInterval(() => {
      const now = performance.now()
      const ranges = snapshot(video)
      if (!stats.measured && sizeBytes && Number.isFinite(video.duration) && video.duration > 0 && !video.seeking) {
        stats.bytes = (stats.bytes ?? 0) + (addedSeconds(last, ranges) * sizeBytes) / video.duration
      }
      last = ranges
      const first = samples[0]
      const elapsed = (now - first.at) / 1000
      stats.speed = elapsed > 0 && elapsed <= 6 && stats.bytes !== null ? (stats.bytes - first.bytes) / elapsed : null
      samples = [...samples.slice(-2), { at: now, bytes: stats.bytes ?? 0 }]
      stats.stalls = totals.current.stalls
      stats.stalledMs = totals.current.ms + (since === null ? 0 : now - since)
      if (video.videoWidth) stats.resolution = `${video.videoWidth} × ${video.videoHeight}`
      const quality = video.getVideoPlaybackQuality?.()
      if (quality) stats.frames = `${quality.droppedVideoFrames} / ${quality.totalVideoFrames}`
      update({ ...stats })
    }, 1000)
    return () => {
      finish()
      window.clearInterval(timer)
      for (const [name, handler] of Object.entries(events)) video.removeEventListener(name, handler)
      if (sg) navigator.serviceWorker?.removeEventListener('message', message)
    }
  }, [videoRef, src, sg, sizeBytes])
  return reading
}

export function StreamStats({ stats, ahead }: { stats: Reading; ahead: number }) {
  const { t } = useTranslation()
  return (
    <div className="pointer-events-none flex justify-end text-xs font-medium tabular-nums">
      <span className="inline-flex items-center gap-1.5 rounded-md bg-shade/65 px-2 py-1">
        <Download className="size-3.5" aria-hidden="true" />
        {stats.measured ? rate(stats.speed) : t('playerEstimatedSpeed', { rate: rate(stats.speed) })}
        <span aria-hidden="true">·</span>
        {t('playerBufferedAhead', { seconds: ahead.toFixed(1) })}
      </span>
    </div>
  )
}

export function PlaybackStats({
  stats: s,
  ahead,
  route,
  sg,
  bitrate,
  startup,
  onClose,
}: {
  stats: Reading
  ahead: number
  route: string
  sg: boolean
  bitrate?: number
  startup?: Startup
  onClose: () => void
}) {
  const { t } = useTranslation()
  const cache =
    s.cache === 'memory'
      ? t('statsMemory')
      : s.cache === 'disk'
        ? t('statsDisk')
        : s.cache === 'joined'
          ? t('statsJoined')
          : s.cache === 'miss'
            ? t('statsMiss')
            : '—'
  const times = startup?.timings
  const rows = [
    [t('relayLine'), route],
    [t('statsResolution'), s.resolution ?? '—'],
    [t('statsSpeed'), s.measured ? rate(s.speed) : s.speed === null ? '—' : `≈ ${rate(s.speed)}`],
    [t('statsBitrate'), bitrate ? `${bitrate.toFixed(2)} Mbps` : '—'],
    [t('statsBuffer'), `${ahead.toFixed(1)} s`],
    [t('statsBytes'), s.bytes === null ? '—' : `${s.measured ? '' : '≈ '}${mb(s.bytes)}`],
    ...(sg
      ? [
          [t('statsLocal'), s.measured ? mb(s.local) : '—'],
          [t('statsCache'), cache],
          [t('statsCheck'), milliseconds(s.checkMs)],
          [t('statsResolve'), milliseconds(s.resolveMs)],
          [t('statsHeaders'), milliseconds(s.responseMs)],
          [t('statsDrive'), milliseconds(s.driveMs)],
          [t('statsBlock'), milliseconds(s.blockMs)],
        ]
      : []),
    [t('statsFiles'), seconds(times?.files)],
    [t('statsProgress'), seconds(times?.progress)],
    [t('statsMetadata'), seconds(times?.metadata)],
    [t('statsFrame'), seconds(times?.['first-frame'])],
    [t('statsPlaying'), seconds(times?.playing)],
    [t('statsStalls'), `${s.stalls} · ${seconds(s.stalledMs)}`],
    [t('statsDropped'), s.frames ?? '—'],
  ]
  return (
    <section
      data-interactive
      aria-label={t('statsTitle')}
      className="absolute cursor-auto left-[max(1rem,var(--safe-left))] top-[calc(4rem+var(--safe-top))] z-20 max-h-[calc(100dvh-11rem-var(--safe-top)-var(--safe-bottom))] w-[min(320px,calc(100vw-2rem))] overflow-y-auto overscroll-contain rounded-xl border border-white/15 bg-black/85 text-xs text-white shadow-lg backdrop-blur-md"
    >
      <div className="sticky top-0 flex items-center gap-2 bg-black/90 py-1 pr-1 pl-3">
        <Activity aria-hidden="true" className="size-4 text-emerald-300" />
        <h3 className="grow text-sm font-semibold">{t('statsTitle')}</h3>
        <button
          type="button"
          className="grid size-9 place-items-center rounded-lg hover:bg-white/15"
          aria-label={t('statsClose')}
          onClick={onClose}
        >
          <X className="size-4" />
        </button>
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 px-3 py-2 tabular-nums">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-white/70">{label}</dt>
            <dd className="text-right font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="border-t border-white/10 px-3 py-2 text-[11px] leading-4 text-white/65">{t('statsNote')}</p>
    </section>
  )
}
