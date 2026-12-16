import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ADVERT_PLACEMENTS, type AdvertBody, type AdvertPlacement } from '../../../shared/api'
import type { Ctx } from '../context'
import { notFound } from '../errors'
import { authAdmin, authUser, noContent, parse, zId } from '../http'
import { advertReport, advertsFor, appAdvert, linkPage, listAdverts, openLink, recordAppEvents, saveAdvert, zAdvert } from '../services/adverts'
import { audit } from './admin'

export async function advertRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  const zPlacement = z.enum(ADVERT_PLACEMENTS as [AdvertPlacement, ...AdvertPlacement[]])
  app.get('/v1/adverts', auth, async (req) => {
    const { placement } = parse(z.object({ placement: zPlacement }), req.query)
    return advertsFor(ctx.db, req.user, placement)
  })
  app.get('/v1/adverts/:id', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    return appAdvert(ctx.db, id)
  })
  app.post('/v1/adverts/events', auth, async (req, reply) => {
    const { events } = parse(z.object({ events: z.array(z.object({ id: zId, kind: z.enum(['view', 'tap']) })).max(30) }), req.body)
    await recordAppEvents(ctx.db, req.user.id, events)
    return noContent(reply)
  })

  // Share link: counts the open, then goes to the advert's web page, or shows the banner with "Open in the app".
  app.get('/go/:code', async (req, reply) => {
    const { code } = parse(z.object({ code: z.string().regex(/^[a-z0-9]{4,12}$/) }), req.params)
    const ad = await openLink(ctx.db, code, { ip: req.ip, userAgent: req.headers['user-agent'] })
    reply.header('cache-control', 'no-store')
    if (ad?.target?.startsWith('url:')) return reply.redirect(ad.target.slice(4), 302)
    reply.code(ad ? 200 : 404).type('text/html; charset=utf-8')
    return linkPage(ad)
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/adverts', admin, async () => listAdverts(ctx.db))
  app.get('/admin/v1/adverts/:id/stats', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const { days } = parse(z.object({ days: z.coerce.number().int().min(7).max(365).default(30) }), req.query)
    return advertReport(ctx.db, id, days)
  })
  app.post('/admin/v1/adverts', admin, async (req, reply) => {
    const a = await saveAdvert(ctx.db, null, parse(zAdvert, req.body) as AdvertBody)
    await audit(ctx.db, req.admin, 'advert.create', `advert:${a.id}`, `${a.advertiser} · ${a.name}`)
    reply.code(201)
    return a
  })
  app.put('/admin/v1/adverts/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const a = await saveAdvert(ctx.db, id, parse(zAdvert, req.body) as AdvertBody)
    await audit(ctx.db, req.admin, 'advert.update', `advert:${id}`, `${a.advertiser} · ${a.name}${a.enabled ? '' : ' (off)'}`)
    return a
  })
  app.delete('/admin/v1/adverts/:id', admin, async (req, reply) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const [r] = await ctx.db.query<{ name: string; advertiser: string }>('DELETE FROM adverts WHERE id = $1 RETURNING name, advertiser', [id])
    if (!r) throw notFound('Advert not found')
    await audit(ctx.db, req.admin, 'advert.delete', `advert:${id}`, `${r.advertiser} · ${r.name}`)
    return noContent(reply)
  })
}
