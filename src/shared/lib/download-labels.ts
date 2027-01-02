import type { DownloadTaskStatus } from '@shared/types/acquisition'
import { DRIVE_REAUTHORIZATION_MESSAGE } from '@shared/types/storage'
import { ApiError } from '@/shared/api'
import { transferStage } from '@/shared/lib/transfer'

type Translate = (key: string, options?: { count: number }) => string
type MessageTranslate = (key: string, options?: { name: string }) => string

// [spec: downloads/tasks/progress/connections-and-seeders-shown]
export function peersLabel(
  task: {
    status: DownloadTaskStatus
    stage?: 'downloading' | 'uploading' | null
    checkedBytes: number | null
    connections: number | null
    seeders: number | null
  },
  t: Translate,
) {
  if (task.status !== 'running' || transferStage(task) !== 'downloading' || task.connections === null) return null
  return [
    t('nodeTaskConnectionsValue', { count: task.connections }),
    task.seeders === null ? null : t('nodeTaskSeedersValue', { count: task.seeders }),
  ]
    .filter(Boolean)
    .join(' · ')
}

export function downloadActionError(error: unknown, fallback: string, t: MessageTranslate): string {
  if (error instanceof TypeError && /failed to fetch|networkerror|load failed|fetch failed/i.test(error.message))
    return t('downloadNetworkError')
  if (error instanceof ApiError) {
    if (error.status === 401) return t('downloadSessionExpired')
    if (error.message === DRIVE_REAUTHORIZATION_MESSAGE) return t('downloadFailure_authorization')
    if (
      error.problemType === 'downloader-offline' ||
      (error.problemType === 'download-conflict' &&
        error.message === 'No download node is online to take this download.')
    )
      return t('downloadNodeOffline')
    if (error.problemType === 'downloader-unavailable') return t('downloadNodeUnavailable')
    if (error.problemType === 'invalid-resource-ref' || (error.status === 404 && error.message === 'Torrent not found'))
      return t('downloadReleaseExpired')
  }
  if (error instanceof ApiError && error.problemType === 'downloader-not-set-up') return t('downloaderMissingTitle')
  if (error instanceof ApiError && error.problemType === 'storage-full') {
    const problem = error.problem as
      | { storageName?: unknown; usedBytes?: unknown; totalBytes?: unknown; releaseBytes?: unknown }
      | undefined
    const storageName = typeof problem?.storageName === 'string' ? problem.storageName.trim() : ''
    if (storageName) {
      const { usedBytes, totalBytes, releaseBytes } = problem ?? {}
      if (
        typeof releaseBytes === 'number' &&
        typeof usedBytes === 'number' &&
        typeof totalBytes === 'number' &&
        usedBytes < totalBytes
      ) {
        return t('downloadStorageInsufficientSpace', { name: storageName })
      }
      return t('downloadStorageFull', { name: storageName })
    }
  }
  return error instanceof Error ? error.message : fallback
}
