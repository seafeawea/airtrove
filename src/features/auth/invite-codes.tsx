import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { apiRequest, jsonBody } from '@/shared/api/client'
import { Button } from '@/shared/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/shared/ui/dialog'

const path = '/api/invitations/codes'
interface CodeInfo {
  id: string
  hint: string
  expiresAt: number
}

export function InviteCodes() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {t('codeManage')}
      </Button>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <CodeManager />
        </Dialog>
      )}
    </>
  )
}

function CodeManager() {
  const { t } = useTranslation()
  const [code, setCode] = useState('')
  const message = t('authSomethingWrong')
  const list = useQuery({
    queryKey: ['registration-codes'],
    queryFn: () => apiRequest<{ items: CodeInfo[] }>(path, message),
    gcTime: 0,
  })
  const change = useMutation({
    mutationFn: async (id: string | null) => {
      if (id) {
        await apiRequest<void>(`${path}/${id}`, message, { method: 'DELETE' })
        if (list.data?.items.some((item) => item.id === id && code.endsWith(item.hint))) setCode('')
      } else {
        const created = await apiRequest<{ code: string }>(path, message, jsonBody({}))
        setCode(created.code)
      }
    },
    onSuccess: () => list.refetch(),
    onError: () => toast.error(message),
  })
  return (
    <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
      <DialogTitle>{t('codeManage')}</DialogTitle>
      <DialogDescription>{t('codeHint')}</DialogDescription>
      {code && (
        <div className="grid gap-2 rounded-lg bg-glass p-3">
          <code className="select-all break-all">{code}</code>
          <Button
            variant="outline"
            onClick={() =>
              navigator.clipboard.writeText(code).then(
                () => toast.success(t('codeCopied')),
                () => toast.error(message),
              )
            }
          >
            {t('codeCopy')}
          </Button>
        </div>
      )}
      <Button disabled={change.isPending} onClick={() => change.mutate(null)}>
        {t('codeGenerate')}
      </Button>
      {list.isError && <p role="alert">{message}</p>}
      {list.data?.items.map((item) => (
        <div key={item.id} className="flex items-center justify-between gap-2 border-t border-line pt-2">
          <div>
            <code>…{item.hint}</code>
            <p className="text-xs text-ink-3">
              {t('codeExpires', { date: new Date(item.expiresAt).toLocaleString() })}
            </p>
          </div>
          <Button variant="destructive" disabled={change.isPending} onClick={() => change.mutate(item.id)}>
            {t('codeRevoke')}
          </Button>
        </div>
      ))}
    </DialogContent>
  )
}
