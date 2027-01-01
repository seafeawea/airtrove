import { apiRequest } from './client'

export interface LineStatus {
  paired: boolean
  online: boolean
  error: boolean
  updated: number
  lines: { id: string; name: string; delay: number | null }[]
}
export const readLines = (file?: string) =>
  apiRequest<LineStatus>(
    `/api/playback-lines${file ? `?file=${encodeURIComponent(file)}` : ''}`,
    'Playback routes unavailable',
  )
export const changeLines = (command: Record<string, string>) =>
  apiRequest<void>('/api/playback-lines', 'Relay unavailable', { method: 'POST', body: JSON.stringify(command) })
