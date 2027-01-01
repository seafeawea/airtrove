import type { LibraryTitle, MediaFile } from '@shared/types/library'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Ellipsis } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useAuth } from '@/app/providers/auth'
import { listTitleFiles, removeTitleFile } from '@/shared/api/library'
import { stopTitleRequests } from '@/shared/api/requests'
import { queryKeys } from '@/shared/lib/query-keys'
import { formatBytes } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/shared/ui/dialog'

export function LibraryFiles({ title }: { title: LibraryTitle }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const label = t('filesManage', { title: title.media?.title ?? title.mediaKey })
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
        data-theme="dark"
        className="absolute top-2 right-11 grid size-8 place-items-center rounded-full bg-shade/65 text-ink backdrop-blur-sm hover:bg-shade/90"
      >
        <Ellipsis className="size-5" />
      </button>
      {open && <FileDialog title={title} label={label} close={() => setOpen(false)} />}
    </>
  )
}

function FileDialog({ title, label, close }: { title: LibraryTitle; label: string; close: () => void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const { user } = useAuth()
  const [stopRequests, setStopRequests] = useState(true)
  const [selected, setSelected] = useState<string[]>([])
  const [review, setReview] = useState<'keep' | 'delete' | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [failed, setFailed] = useState(0)
  const busy = progress !== null
  const queryKey = ['title-files', title.mediaKey]
  const query = useQuery({
    queryKey,
    queryFn: () => listTitleFiles(title.id, title.kind === 'movie' ? 'movie' : 'series'),
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const files = query.data ?? []
  const chosen = files.filter((file) => selected.includes(file.id))
  const summary = t('filesSelected', {
    count: chosen.length,
    size: formatBytes(chosen.reduce((sum, file) => sum + file.sizeBytes, 0)),
  })

  async function confirm() {
    if (!review || busy || !chosen.length) return
    setProgress(0)
    if (stopRequests) {
      try {
        await stopTitleRequests(user.id, title.mediaKey, new Set(chosen.map((file) => file.seasonNumber)))
      } catch {
        toast.error(t('filesStopFailed'))
        setProgress(null)
        return
      } finally {
        void client.invalidateQueries({ queryKey: queryKeys.requests.root })
        void client.invalidateQueries({ queryKey: queryKeys.downloadTasksRoot })
      }
    }
    const failures: string[] = []
    const removed = new Set<string>()
    for (const file of chosen) {
      try {
        await removeTitleFile(file.id, review)
        removed.add(file.id)
      } catch {
        failures.push(file.id)
      }
      setProgress(removed.size + failures.length)
    }
    client.setQueryData(
      queryKey,
      files.filter((file) => !removed.has(file.id)),
    )
    if (removed.size) {
      void client.invalidateQueries({ queryKey: queryKeys.library.root })
      void client.invalidateQueries({ queryKey: queryKeys.availability.root })
    }
    if (!failures.length) {
      toast.success(t('filesDone', { count: removed.size }))
      close()
      return
    }
    setFailed(failures.length)
    setSelected(failures)
    setProgress(null)
    setReview(null)
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) close()
      }}
    >
      <DialogContent showCloseButton={!busy} className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogTitle className="pr-7 leading-snug wrap-anywhere">{label}</DialogTitle>
        <DialogDescription>{summary}</DialogDescription>
        {query.isLoading && <p>{t('loading')}</p>}
        {query.isError && (
          <p role="alert">
            {t('filesLoadError')} <Button onClick={() => query.refetch()}>{t('retry')}</Button>
          </p>
        )}
        {query.isSuccess && !files.length && <p>{t('filesEmpty')}</p>}
        {files.length > 0 && (
          <>
            {review ? (
              <p className={review === 'delete' ? 'text-destructive' : ''}>
                {t(review === 'delete' ? 'filesDeleteHint' : 'filesKeepHint')}
              </p>
            ) : (
              <label className="flex items-center gap-3">
                <input
                  type="checkbox"
                  checked={chosen.length === files.length}
                  onChange={(event) => setSelected(event.target.checked ? files.map((file) => file.id) : [])}
                />
                {t('filesAll')}
              </label>
            )}
            <div className="max-h-[40dvh] divide-y divide-line overflow-y-auto">
              {(review ? chosen : files).map((file) => (
                <label key={file.id} htmlFor={review ? undefined : file.id} className="flex items-center gap-3 py-3">
                  {!review && (
                    <input
                      type="checkbox"
                      id={file.id}
                      checked={selected.includes(file.id)}
                      onChange={(event) =>
                        setSelected(
                          event.target.checked ? [...selected, file.id] : selected.filter((id) => id !== file.id),
                        )
                      }
                    />
                  )}
                  <FileDetails file={file} />
                </label>
              ))}
            </div>
            {!review && failed > 0 && (
              <p role="alert" className="text-destructive">
                {t('filesFailed', { count: failed })}
              </p>
            )}
            {review && (
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={stopRequests}
                  disabled={busy}
                  onChange={(event) => setStopRequests(event.target.checked)}
                />
                {t(title.kind === 'movie' ? 'filesStopMovie' : 'filesStopSeason')}
              </label>
            )}
            <DialogFooter>
              {review ? (
                <>
                  <Button variant="outline" disabled={busy} onClick={() => setReview(null)}>
                    {t('back')}
                  </Button>
                  <Button variant="destructive" disabled={busy} onClick={confirm}>
                    {busy
                      ? `${progress} / ${chosen.length}`
                      : t(review === 'delete' ? 'filesConfirmDelete' : 'filesConfirmKeep')}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="outline" disabled={!chosen.length} onClick={() => setReview('keep')}>
                    {t('filesKeep')}
                  </Button>
                  <Button variant="destructive" disabled={!chosen.length} onClick={() => setReview('delete')}>
                    {t('filesDelete')}
                  </Button>
                </>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function FileDetails({ file }: { file: MediaFile }) {
  return (
    <>
      <span className="min-w-0 flex-1 wrap-anywhere">
        {file.episodeNumber !== null && (
          <b className="mr-2">
            S{file.seasonNumber} E{file.episodeNumber}
          </b>
        )}
        {file.fileName}
        <span className="block text-xs text-ink-3">
          {file.storageId} · {file.objectKey}
        </span>
      </span>
      <span className="tabular-nums">{formatBytes(file.sizeBytes)}</span>
    </>
  )
}
