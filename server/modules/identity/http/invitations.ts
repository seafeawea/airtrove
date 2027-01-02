import { zValidator } from '@hono/zod-validator'
import { readConfig, sharingOrigin } from '@server/config'
import { problem } from '@server/kernel/http'
import { Hono } from 'hono'
import { z } from 'zod'
import { hashSecret, randomToken } from '../domain/credentials'
import { inviteMember, MemberAlreadyExistsError, revokeInvitation } from '../usecases/invitations'
import type { IdentityEnv } from './env'

const invitationInputSchema = z
  .object({ name: z.string().trim().min(1).max(100), email: z.string().trim().email().max(254) })
  .strict()
const invitationParamsSchema = z.object({ invitationId: z.string().trim().min(1).max(200) })

export const invitationRoutes = new Hono<IdentityEnv>()

invitationRoutes.get('/invitations/codes', async (c) => {
  c.header('Cache-Control', 'private, no-store')
  return c.json({ items: await c.get('deps').accounts.listCodes(Date.now()) })
})

invitationRoutes.post('/invitations/codes', async (c) => {
  const code = randomToken().slice(0, 22)
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000
  await c.get('deps').accounts.issueCode(crypto.randomUUID(), await hashSecret(code), code.slice(-5), expiresAt)
  c.header('Cache-Control', 'private, no-store')
  return c.json({ code, expiresAt }, 201)
})

invitationRoutes.delete('/invitations/codes/:id', async (c) => {
  await c.get('deps').accounts.revokeCode(c.req.param('id'))
  return c.body(null, 204)
})

invitationRoutes.post('/invitations', zValidator('json', invitationInputSchema), async (c) => {
  const deps = c.get('deps')
  const principal = c.get('principal')
  try {
    const created = await inviteMember(
      deps,
      { id: principal.userId, name: c.get('user').name },
      c.req.valid('json'),
      sharingOrigin(readConfig(c.env).appOrigin),
      Date.now(),
    )
    c.header('Cache-Control', 'private, no-store')
    c.header('Location', new URL(`/api/invitations/${created.id}`, c.req.url).toString())
    return c.json(created, 201)
  } catch (error) {
    if (error instanceof MemberAlreadyExistsError) {
      return problem(c, 409, 'member-exists', 'That address already belongs to a member', error.message)
    }
    throw error
  }
})

invitationRoutes.delete('/invitations/:invitationId', zValidator('param', invitationParamsSchema), async (c) => {
  await revokeInvitation(c.get('deps'), c.get('principal').userId, c.req.valid('param').invitationId, Date.now())
  return c.body(null, 204)
})
