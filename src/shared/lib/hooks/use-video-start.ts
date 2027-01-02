import { buildTmdbMediaKey } from '@shared/media-key'
import type { ContinueWatchingItem } from '@shared/types/shelf'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useMemo, useRef } from 'react'
import { useAuth } from '@/app/providers/auth'
import { getSeasonAvailability, getTitleAvailability } from '@/shared/api'
import { apiRequest } from '@/shared/api/client'
import { episodePlay } from '@/shared/lib/episode-play'
import { inJellyfinDesktop } from '@/shared/lib/jellyfin-desktop'
import { queryKeys } from '@/shared/lib/query-keys'
import { titleAction } from '@/shared/lib/title-action'
import { bestRoute, compareRoutes, routePreference } from '@/shared/lib/video-route'

export const preparedKey = (userId: string, fileId: string) => ['prepared-sg', userId, fileId] as const
function mayWarm() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
    .connection
  return (
    !document.hidden &&
    navigator.onLine !== false &&
    !connection?.saveData &&
    !connection?.effectiveType?.includes('2g')
  )
}

export function useVideoIntent(target: ContinueWatchingItem | string, position = 0, primary = false) {
  const client = useQueryClient()
  const latest = useRef({ target, position })
  useEffect(() => {
    latest.current = { target, position }
  }, [target, position])
  const { user } = useAuth()
  async function prepare() {
    const mode = routePreference(user.id)
    if (mode === '' || inJellyfinDesktop() || !mayWarm()) return
    let fileId: string
    if (typeof target === 'string') fileId = target
    else {
      const { tmdbId, seasonNumber, episodeNumber } = target
      if (target.kind === 'episode') {
        if (seasonNumber === null || episodeNumber === null) return
        const season = await client.fetchQuery({
          queryKey: queryKeys.availability.season(tmdbId, seasonNumber),
          queryFn: () => getSeasonAvailability(tmdbId, seasonNumber),
          staleTime: 15000,
        })
        const play = episodePlay(season, episodeNumber)
        if (play.kind !== 'play') return
        fileId = play.version.id
      } else {
        const key = buildTmdbMediaKey('movie', tmdbId)
        const availability = await client.fetchQuery({
          queryKey: queryKeys.availability.title(key),
          queryFn: async () => (await getTitleAvailability([key]))[0] ?? null,
          staleTime: 15000,
        })
        const play = titleAction(availability ?? undefined)
        if (play.kind !== 'play') return
        fileId = play.version.id
      }
    }
    const url = await client.fetchQuery({
      queryKey: preparedKey(user.id, fileId),
      staleTime: 45000,
      gcTime: 60000,
      retry: false,
      queryFn: async ({ signal }) => {
        const route = await apiRequest<{ available: boolean; url?: string }>(
          `/api/media-files/${encodeURIComponent(fileId)}/sg-route?prepare=1`,
          'Playback route unavailable',
          { signal },
        )
        if (!route.available || !route.url || !/^\/sg-video\/[\w-]+\.[\w-]{43}$/.test(route.url)) return null
        return route.url
      },
    })
    if (!url || !mayWarm() || mode !== routePreference(user.id)) return
    if (mode === 'auto') await compareRoutes(user.id, fileId, url)
    if (!mayWarm() || mode !== routePreference(user.id) || (mode === 'auto' && bestRoute(user.id) !== 'sg')) return
    const at =
      typeof target === 'string'
        ? latest.current.target === target
          ? latest.current.position
          : position
        : target.positionSeconds
    const resume = Math.max(0, Math.floor(at))
    await client.prefetchQuery({
      queryKey: ['warm-sg', user.id, fileId, resume],
      staleTime: 45000,
      gcTime: 60000,
      retry: false,
      queryFn: async () => {
        const response = await fetch(url, {
          method: 'HEAD',
          headers: { 'X-Airtrove-Resume': String(resume) },
          cache: 'no-store',
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(8000),
        })
        if (!response.ok) throw new Error('Video warmup unavailable')
        return true
      },
    })
  }
  const intent = () => {
    void prepare().catch(() => undefined)
  }
  const warmPrimary = useEffectEvent(intent)
  const key =
    typeof target === 'string'
      ? target
      : [target.kind, target.tmdbId, target.seasonNumber, target.episodeNumber].join(':')
  const seconds = typeof target === 'string' ? position : target.positionSeconds
  const warmKey = primary ? JSON.stringify([user.id, key, seconds]) : ''
  useEffect(() => {
    if (!warmKey) return
    const timer = setTimeout(() => warmPrimary(), 650)
    return () => clearTimeout(timer)
  }, [warmKey])
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = () => clearTimeout(hover.current)
  useEffect(() => () => clearTimeout(hover.current), [])
  return {
    onPointerEnter: () => {
      cancel()
      hover.current = setTimeout(intent, 300)
    },
    onPointerLeave: cancel,
    onFocus: intent,
    onPointerDown: intent,
  }
}

export type Startup = ((stage: string) => void) & { timings: Record<string, number> }
export function useStartup(key: string, filesReady: boolean, progressReady: boolean) {
  const mark = useMemo(() => {
    const start = performance.now()
    const seen = new Set<string>()
    const timings: Record<string, number> = {}
    return Object.assign(
      (stage: string) => {
        if (seen.has(stage) || (seen.has('playing') && stage !== 'first-frame')) return
        seen.add(stage)
        timings[stage] = performance.now() - start
        // No URLs, tickets, titles or account identifiers in the performance timeline.
        performance.measure?.(`airtrove:${stage}`, { start, end: performance.now(), detail: { navigation: key } })
      },
      { timings },
    )
  }, [key])
  useEffect(() => {
    if (filesReady) mark('files')
  }, [filesReady, mark])
  useEffect(() => {
    if (progressReady) mark('progress')
  }, [progressReady, mark])
  return mark
}
