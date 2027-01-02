import type { Env } from './env'

const workerOrigin = 'https://airtrove.xzszqgjs.workers.dev'
const mainOrigin = 'https://movie.seafeawea.party'
const testOrigin = 'https://test2.seafeawea.party'

export function publicRequest(request: Request): Request {
  const url = new URL(request.url)
  if (url.origin !== workerOrigin) return request
  const host = request.headers.get('X-Forwarded-Host')
  if (!host || ![mainOrigin, testOrigin].includes(`https://${host}`)) return request
  url.host = host
  return new Request(url.toString(), request)
}

export function sharingOrigin(origin: string): string {
  return origin === workerOrigin || origin === testOrigin ? mainOrigin : origin
}

export function storageOrigin(env: Pick<Env, 'PUBLIC_APP_ORIGIN'>, requestUrl: string): string {
  const { appOrigin } = readResourceConfig(env)
  const origin = new URL(requestUrl).origin
  return [workerOrigin, mainOrigin, testOrigin].includes(appOrigin) && [mainOrigin, testOrigin].includes(origin)
    ? origin
    : appOrigin
}

export interface ResourceConfig {
  appOrigin: string
  appHostname: string
  resourceUrl: string
}

export interface AppConfig extends ResourceConfig {
  loginOrigins?: string[]
  metadataOrigin?: string
  metadataListingCache?: false
  cloudOrigin?: string
  authSecret: string
}

export function readResourceConfig(env: Pick<Env, 'PUBLIC_APP_ORIGIN'>): ResourceConfig {
  const value = env.PUBLIC_APP_ORIGIN?.trim()
  if (!value) {
    throw new Error(
      'The site origin is not known yet: set it in Admin › Instance, set PUBLIC_APP_ORIGIN, or open the site once.',
    )
  }
  const { origin, hostname } = parseOrigin(value, 'PUBLIC_APP_ORIGIN')
  return { appOrigin: origin, appHostname: hostname, resourceUrl: `${sharingOrigin(origin)}/api` }
}

export function parseSiteOrigin(value: string): string {
  return parseOrigin(value.trim(), 'The site origin').origin
}

export function readConfig(env: Env): AppConfig {
  const { appOrigin, appHostname, resourceUrl } = readResourceConfig(env)
  const authSecret = required(env.authSecret, 'authSecret')
  if (authSecret.length < 32) throw new Error('The session secret must be at least 32 characters.')
  return {
    appOrigin,
    appHostname,
    resourceUrl,
    authSecret,
    loginOrigins: env.settings?.loginOrigins,
    ...(env.AIRMETA_ORIGIN?.trim()
      ? { metadataOrigin: parseOrigin(env.AIRMETA_ORIGIN.trim(), 'AIRMETA_ORIGIN').origin }
      : {}),
    ...(env.AIRMETA_LISTING_CACHE?.trim() === 'off' ? { metadataListingCache: false as const } : {}),
    ...(env.CLOUD_ORIGIN?.trim() ? { cloudOrigin: parseOrigin(env.CLOUD_ORIGIN.trim(), 'CLOUD_ORIGIN').origin } : {}),
  }
}

function required(value: string | undefined, name: string): string {
  const result = value?.trim()
  if (!result) throw new Error(`${name} is required.`)
  return result
}

function parseOrigin(value: string, name: string): { origin: string; hostname: string } {
  const url = parseUrl(value, name)
  if (url.href !== `${url.origin}/`) throw new Error(`${name} must be an origin without a path, query, or fragment.`)
  requireSecureUrl(url, name)
  return { origin: url.origin, hostname: url.hostname }
}

function parseUrl(value: string, name: string): URL {
  try {
    return new URL(value)
  } catch {
    throw new Error(`${name} must be a URL such as https://media.example.com.`)
  }
}

function requireSecureUrl(url: URL, name: string) {
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname.endsWith('.localtest.me')
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error(`${name} must use HTTPS except in an explicit local environment.`)
  }
}
