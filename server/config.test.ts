import type { Env } from '@server/env'
import { describe, expect, it } from 'vitest'
import { publicRequest, readConfig, sharingOrigin, storageOrigin } from './config'

const validEnv = {
  PUBLIC_APP_ORIGIN: 'https://airtrove.example',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
} as unknown as Env

describe('Singapore reverse proxy', () => {
  const worker = 'https://airtrove.xzszqgjs.workers.dev'
  const movie = 'https://movie.seafeawea.party'
  const test = 'https://test2.seafeawea.party'
  const env = { ...validEnv, PUBLIC_APP_ORIGIN: worker }

  it.each([movie, test])('keeps authenticated media and callbacks on %s', async (origin) => {
    const path = '/api/media-files/a%3Ab/content?download=1'
    const request = publicRequest(
      new Request(worker + path, {
        method: 'POST',
        headers: { 'X-Forwarded-Host': new URL(origin).host, cookie: 'session=test' },
        body: 'payload',
      }),
    )
    expect(request.url).toBe(origin + path)
    expect(request.headers.get('cookie')).toBe('session=test')
    expect(await request.text()).toBe('payload')
    expect(storageOrigin(env, request.url)).toBe(origin)
    expect(sharingOrigin(origin)).toBe(movie)
  })

  it('keeps account identity separate from share and agent URLs', () => {
    expect(readConfig(env)).toMatchObject({ appOrigin: worker, resourceUrl: `${movie}/api` })
    expect(sharingOrigin(worker)).toBe(movie)
    expect(sharingOrigin('https://app.test')).toBe('https://app.test')
    expect(storageOrigin(validEnv, movie)).toBe(validEnv.PUBLIC_APP_ORIGIN)
  })

  it.each([
    'movie.seafeawea.party.example',
    'movie.seafeawea.party, other.test',
    'movie.seafeawea.party:8080',
    'bad.test',
  ])('ignores untrusted host %s', (host) => {
    const request = new Request(`${worker}/api/downloads`, { headers: { 'X-Forwarded-Host': host } })
    expect(publicRequest(request)).toBe(request)
    const other = new Request('https://app.test/api/downloads', {
      headers: { 'X-Forwarded-Host': 'movie.seafeawea.party' },
    })
    expect(publicRequest(other)).toBe(other)
  })
})

describe('readConfig', () => {
  it('reads the account secret and the resource URL', () => {
    const config = readConfig(validEnv)

    expect(config.authSecret).toBe(validEnv.authSecret)
    expect(config.resourceUrl).toBe('https://airtrove.example/api')
  })

  it('says where to set the site origin while none is known', () => {
    expect(() => readConfig({ ...validEnv, PUBLIC_APP_ORIGIN: undefined } as Env)).toThrow(/Admin › Instance/)
  })

  it.each([
    ['missing account secret', { authSecret: '' }],
    ['short account secret', { authSecret: 'too-short' }],
  ])('fails fast for %s', (_name, override) => {
    expect(() => readConfig({ ...validEnv, ...override } as Env)).toThrow()
  })

  it('reads CLOUD_ORIGIN, the test stand-in for the cloud, and has none by default', () => {
    expect(readConfig(validEnv as Env).cloudOrigin).toBeUndefined()
    expect(readConfig({ ...validEnv, CLOUD_ORIGIN: 'https://cloud.app.test/' } as Env).cloudOrigin).toBe(
      'https://cloud.app.test',
    )
    expect(() => readConfig({ ...validEnv, CLOUD_ORIGIN: 'https://cloud.app.test/v1' } as Env)).toThrow(
      'CLOUD_ORIGIN must be an origin without a path, query, or fragment.',
    )
  })

  it('reads AIRMETA_ORIGIN, the test stand-in for AirMeta, and rejects anything but an origin', () => {
    const config = readConfig({ ...validEnv, AIRMETA_ORIGIN: 'https://metadata.app.test/' } as Env)
    expect(config.metadataOrigin).toBe('https://metadata.app.test')

    expect(() => readConfig({ ...validEnv, AIRMETA_ORIGIN: 'https://metadata.app.test/v1/tmdb' } as Env)).toThrow(
      'AIRMETA_ORIGIN must be an origin without a path, query, or fragment.',
    )
    expect(() => readConfig({ ...validEnv, AIRMETA_ORIGIN: 'http://metadata.app.test' } as Env)).toThrow(
      'AIRMETA_ORIGIN must use HTTPS except in an explicit local environment.',
    )
  })

  it('leaves AirMeta at its built-in origin when no stand-in is set', () => {
    expect(readConfig(validEnv as Env).metadataOrigin).toBeUndefined()
  })

  it('caches the AirMeta listing unless AIRMETA_LISTING_CACHE is off', () => {
    expect(readConfig(validEnv as Env).metadataListingCache).toBeUndefined()
    expect(readConfig({ ...validEnv, AIRMETA_LISTING_CACHE: 'on' } as Env).metadataListingCache).toBeUndefined()
    expect(readConfig({ ...validEnv, AIRMETA_LISTING_CACHE: ' off ' } as Env).metadataListingCache).toBe(false)
  })
})
