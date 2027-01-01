import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdminBar, AdminMain, adminButtonClass, adminButtonLightClass } from '@/features/admin/admin-ui'
import { changeLines, readLines } from '@/shared/api/playback-lines'

const inputClass =
  'h-10 min-w-0 flex-1 rounded-lg border border-ink/15 bg-glass-hover px-3 text-base outline-none focus:border-brand mouse:text-sm'
export function AccelerationPage() {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [key, setKey] = useState('')
  const [url, setUrl] = useState('')
  const state = useQuery({
    queryKey: ['relay-admin'],
    queryFn: () => readLines(),
    refetchInterval: 10000,
    retry: false,
  })
  const data = state.data
  async function execute(command: Record<string, string>) {
    if (busy) return
    setBusy(true)
    setNotice('')
    try {
      await changeLines(command)
      setKey('')
      setUrl('')
      setNotice(t('relaySaved'))
    } catch {
      setNotice(t('relayFail'))
    } finally {
      await state.refetch()
      setBusy(false)
    }
  }
  return (
    <>
      <AdminBar title={t('navAcceleration')} />
      <AdminMain>
        <div className="grid max-w-3xl gap-5 text-sm">
          <header className="flex items-center justify-between gap-4">
            <h2 className="text-lg font-bold">{t('relaySubscription')}</h2>
            <span className={data?.online ? 'text-emerald-400' : 'text-ink-3'}>
              {state.isPending ? t('loading') : data?.online ? t('relayOn') : t('relayOff')}
            </span>
          </header>
          {data && !data.paired && (
            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                void execute({ action: 'pair', key: key.trim() })
              }}
            >
              <p>{t('relayInstructions')}</p>
              <code className="break-all rounded-lg bg-glass-hover p-3 select-all">
                docker exec airtrove-stream cat /data/code
              </code>
              <div className="flex gap-2">
                <input
                  className={inputClass}
                  required
                  pattern="[a-f0-9]{64}"
                  value={key}
                  onChange={(e) => setKey(e.target.value.trim())}
                  placeholder={t('relayCode')}
                  aria-label={t('relayCode')}
                />
                <button className={adminButtonLightClass} disabled={busy} type="submit">
                  {t('relayPair')}
                </button>
              </div>
            </form>
          )}
          {data?.paired && !data.online && <p>{t('relayWaiting')}</p>}
          {data?.online && (
            <>
              <p className="leading-6 text-ink-2">{t('relayInfo')}</p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={t('relaySubscription')}
                  className={inputClass}
                  value={url}
                  onChange={(e) => setUrl(e.target.value.trim())}
                  placeholder={t('relayInput')}
                />
                <button
                  type="button"
                  className={adminButtonLightClass}
                  disabled={busy || !url.startsWith('https://')}
                  onClick={() => void execute({ action: 'subscribe', url })}
                >
                  {t('relaySave')}
                </button>
              </div>
              {data.updated > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="mr-auto text-xs text-ink-3">
                    {t('relayUpdated')} · {new Date(data.updated * 1000).toLocaleString()}
                  </span>
                  <button
                    type="button"
                    className={adminButtonClass}
                    disabled={busy}
                    onClick={() => void execute({ action: 'refresh' })}
                  >
                    {t('relayRefresh')}
                  </button>
                  <button
                    type="button"
                    className={adminButtonClass}
                    disabled={busy}
                    onClick={() => void execute({ action: 'test' })}
                  >
                    {t('relayTest')}
                  </button>
                </div>
              )}
            </>
          )}
          <p role="status" className="text-ink-2">
            {busy ? t('relayBusy') : state.isError || data?.error ? t('relayFail') : notice}
          </p>
          {data?.online && (
            <section className="rounded-xl border border-ink/10 p-4">
              <h3 className="font-semibold">
                {t('relayNodes')} · {data.lines.length}
              </h3>
              <p className="my-2 text-xs text-ink-3">{data.lines.length ? t('relayHint') : t('relayNoLines')}</p>
              {data.lines.map((line) => (
                <div key={line.id} className="flex gap-3 border-t border-ink/10 py-3">
                  <span className="flex-1 truncate">{line.name}</span>
                  <span className="tabular-nums">
                    {line.delay === null ? '—' : line.delay === 0 ? t('relayTimeout') : `${line.delay} ms`}
                  </span>
                </div>
              ))}
            </section>
          )}
          {data?.paired && (
            <div className="flex gap-3">
              {data.online && data.updated > 0 && (
                <button
                  type="button"
                  className={adminButtonClass}
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t('relayRemoveConfirm'))) void execute({ action: 'clear' })
                  }}
                >
                  {t('relayRemove')}
                </button>
              )}
              <button
                type="button"
                className={adminButtonClass}
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('relayDisconnectConfirm'))) void execute({ action: 'unlink' })
                }}
              >
                {t('relayDisconnect')}
              </button>
            </div>
          )}
        </div>
      </AdminMain>
    </>
  )
}
