import { buildTmdbMediaKey } from '@shared/media-key'
import type { ContinueWatchingItem } from '@shared/types/shelf'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef } from 'react'
import { useAuth } from '@/app/providers/auth'
import { getSeasonAvailability, getTitleAvailability } from '@/shared/api'
import { apiRequest } from '@/shared/api/client'
import { episodePlay } from '@/shared/lib/episode-play'
import { inJellyfinDesktop } from '@/shared/lib/jellyfin-desktop'
import { queryKeys } from '@/shared/lib/query-keys'
import { titleAction } from '@/shared/lib/title-action'

export function prefersSingapore(userId: string) {
  try {
    return localStorage.getItem(`airtrove.video-route.${userId}`) === 'sg'
  } catch {
    return false
  }
}

export const preparedKey = (userId: string, fileId: string) => ['prepared-sg', userId, fileId] as const
export function useVideoIntent(target: ContinueWatchingItem | string, position = 0) {
  const client = useQueryClient()
  const latest = useRef({ target, position })
  useEffect(() => {
    latest.current = { target, position }
  }, [target, position])
  const { user } = useAuth()
  async function prepare() {
    if (!prefersSingapore(user.id) || inJellyfinDesktop()) return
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
    await client.prefetchQuery({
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
        // Only the VPS reads the index and keyframe blocks. No body reaches the browser.
        const at =
          typeof target === 'string'
            ? latest.current.target === target
              ? latest.current.position
              : position
            : target.positionSeconds
        void fetch(route.url, {
          method: 'HEAD',
          headers: { 'X-Airtrove-Resume': String(Math.max(0, Math.floor(at))) },
          credentials: 'omit',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(8000),
        }).catch(() => undefined)
        return route.url
      },
    })
  }
  const intent = () => {
    void prepare().catch(() => undefined)
  }
  return { onPointerEnter: intent, onFocus: intent, onPointerDown: intent }
}

export type Startup = (stage: string) => void
export function useStartup(key: string, filesReady: boolean, progressReady: boolean) {
  const mark = useMemo(() => {
    const start = performance.now()
    const seen = new Set<string>()
    return (stage: string) => {
      if (seen.has(stage) || (seen.has('playing') && stage !== 'first-frame')) return
      seen.add(stage)
      // No URLs, tickets, titles or account identifiers in the performance timeline.
      performance.measure?.(`airtrove:${stage}`, { start, end: performance.now(), detail: { navigation: key } })
    }
  }, [key])
  useEffect(() => {
    if (filesReady) mark('files')
  }, [filesReady, mark])
  useEffect(() => {
    if (progressReady) mark('progress')
  }, [progressReady, mark])
  return mark
}
