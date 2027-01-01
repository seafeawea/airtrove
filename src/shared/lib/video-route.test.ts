import { afterEach, expect, it, vi } from 'vitest'
import { bestRoute, recordRoute, routePreference } from './video-route'

afterEach(() => {
  vi.useRealTimers()
  localStorage.removeItem('airtrove.video-route.choice')
})

it('keeps both explicit preferences and defaults new users to auto', () => {
  expect(routePreference('choice')).toBe('auto')
  for (const mode of ['', 'sg', 'auto']) {
    localStorage.setItem('airtrove.video-route.choice', mode)
    expect(routePreference('choice')).toBe(mode)
  }
})
it('compares recent routes, ignores small differences and forgets old samples', () => {
  vi.useFakeTimers()
  recordRoute('timing', '', 1000)
  recordRoute('timing', 'sg', 930)
  expect(bestRoute('timing')).toBe('')
  recordRoute('timing', 'sg', 400)
  expect(bestRoute('timing')).toBe('sg')
  expect(bestRoute('other')).toBe('')
  vi.advanceTimersByTime(301000)
  expect(bestRoute('timing')).toBe('')
})
it('avoids failed routes for the cooldown period', () => {
  vi.useFakeTimers()
  recordRoute('errors', '', 20000, true)
  expect(bestRoute('errors')).toBe('sg')
  vi.advanceTimersByTime(121000)
  expect(bestRoute('errors')).toBe('')
})
