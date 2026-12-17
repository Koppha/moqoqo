import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zClientId, zId, zPin } from '../http'
import {
  addGateStaff, addTier, adminCheck, adminEvent, adminEvents, buyTickets, gateCheck, getTicketSettings, myTickets, rateEvent, refundEvent, removeGateStaff,
  removeTier, reportEvent, resolveReport, saveEvent, setTicketSettings, ticketById, ticketEvent, ticketHome, ticketReports, ticketsSummary, updateTier,
} from '../services/tickets'
import { audit } from './admin'

const zText = z.object({ en: z.string().trim().min(1).max(200), st: z.string().trim().max(200) })
const zDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be a date and time')
const zEvent = z.object({
  title: z.string().trim().min(3).max(120),
  categoryId: z.string().min(1).max(40),
  mode: z.enum(['venue', 'online']),
  venue: z.string().trim().max(200).optional(),
  startsAt: zDate,
  endsAt: zDate,
  description: z.string().trim().max(4000),
  imageUrl: z.string().trim().max(500).refine((v) => v === '' || /^https:\/\/\S+$/.test(v), 'must be an https:// link').optional(),
  organiser: z.string().trim().min(3).max(40),
  published: z.boolean(),
})
const zTier = z.object({
  name: z.string().trim().min(1).max(60),
  price: z.number().positive().max(100_000),
  quantity: z.number().int().min(0).max(1_000_000),
  saleStarts: zDate,
  saleEnds: zDate,
})

export async function ticketRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }

  // ---------- buyers ----------
  app.get('/v1/tickets/events', auth, async (req) => {
    const q = parse(z.object({
      category: z.string().max(40).optional(), mode: z.enum(['venue', 'online']).optional(),
      when: z.enum(['today', 'tomorrow', 'week']).optional(), q: z.string().max(80).optional(),
    }), req.query)
    return ticketHome(ctx.db, req.user, q)
  })
  app.get('/v1/tickets/events/:id', auth, async (req) => ticketEvent(ctx.db, req.user, parse(z.object({ id: zId }), req.params).id))
  app.post('/v1/tickets/orders', auth, async (req, reply) => {
    const body = parse(z.object({
      eventId: zId, items: z.array(z.object({ tierId: zId, quantity: z.number().int().min(0).max(100) })).min(1).max(20), pin: zPin, clientId: zClientId,
    }), req.body)
    reply.code(201)
    return buyTickets(ctx, req.user, body)
  })
  app.get('/v1/tickets/mine', auth, async (req) => myTickets(ctx.db, req.user))
  app.get('/v1/tickets/ticket/:id', auth, async (req) => ticketById(ctx.db, req.user, parse(z.object({ id: zId }), req.params).id))
  app.post('/v1/tickets/events/:id/report', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(z.object({ reason: z.enum(['cancelled', 'fraudulent', 'spam', 'other']), note: z.string().trim().max(500).optional() }), req.body)
    await reportEvent(ctx.db, req.user, id, body)
    return { ok: true }
  })
  app.post('/v1/tickets/events/:id/rate', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().trim().max(500).optional() }), req.body)
    return rateEvent(ctx.db, req.user, id, body.stars, body.comment)
  })
  // Gate staff: scan a ticket at the door.
  app.post('/v1/tickets/check', auth, async (req) => {
    const body = parse(z.object({ eventId: zId, code: z.string().trim().min(4).max(120) }), req.body)
    return ctx.db.tx((q) => gateCheck(q, req.user, body.eventId, body.code))
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/tickets/settings', admin, async () => getTicketSettings(ctx.db))
  app.put('/admin/v1/tickets/settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(),
      commissionPercent: z.number().min(0).max(50),
      feePerOrder: z.number().min(0).max(1000),
      maxPerOrder: z.number().int().min(1).max(50),
      categories: z.array(z.object({ id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/), name: zText, icon: z.string().trim().min(1).max(40) })).min(1).max(30),
    }), req.body)
    const saved = await setTicketSettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'tickets.settings', 'tickets', `commission ${body.commissionPercent}%, fee M${body.feePerOrder}, max ${body.maxPerOrder}`)
    return saved
  })
  app.get('/admin/v1/tickets/summary', admin, async () => ticketsSummary(ctx.db))
  app.get('/admin/v1/tickets/events', admin, async () => adminEvents(ctx.db))
  app.get('/admin/v1/tickets/events/:id', admin, async (req) => adminEvent(ctx.db, parse(z.object({ id: zId }), req.params).id))
  app.post('/admin/v1/tickets/events', admin, async (req, reply) => {
    const body = parse(zEvent, req.body)
    const e = await saveEvent(ctx.db, null, body)
    await audit(ctx.db, req.admin, 'tickets.event.create', `event:${e.id}`, e.title)
    reply.code(201)
    return e
  })
  app.put('/admin/v1/tickets/events/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const e = await saveEvent(ctx.db, id, parse(zEvent, req.body))
    await audit(ctx.db, req.admin, 'tickets.event.update', `event:${id}`, `${e.title}${e.published ? '' : ' (hidden)'}`)
    return e
  })
  app.post('/admin/v1/tickets/events/:id/tiers', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(zTier, req.body)
    const e = await addTier(ctx.db, id, body)
    await audit(ctx.db, req.admin, 'tickets.tier.create', `event:${id}`, `${body.name} M${body.price} × ${body.quantity}`)
    return e
  })
  app.put('/admin/v1/tickets/tiers/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(zTier, req.body)
    const e = await ctx.db.tx((q) => updateTier(q, id, body))
    await audit(ctx.db, req.admin, 'tickets.tier.update', `tier:${id}`, `${body.name} M${body.price} × ${body.quantity}`)
    return e
  })
  app.delete('/admin/v1/tickets/tiers/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const e = await removeTier(ctx.db, id)
    await audit(ctx.db, req.admin, 'tickets.tier.delete', `tier:${id}`)
    return e
  })
  app.post('/admin/v1/tickets/events/:id/staff', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const { phone } = parse(z.object({ phone: z.string().trim().min(8).max(20) }), req.body)
    const e = await addGateStaff(ctx.db, id, phone)
    await audit(ctx.db, req.admin, 'tickets.staff.add', `event:${id}`, phone)
    return e
  })
  app.delete('/admin/v1/tickets/events/:id/staff/:userId', admin, async (req) => {
    const { id, userId } = parse(z.object({ id: zId, userId: zId }), req.params)
    const e = await removeGateStaff(ctx.db, id, userId)
    await audit(ctx.db, req.admin, 'tickets.staff.remove', `event:${id}`, userId)
    return e
  })
  app.post('/admin/v1/tickets/events/:id/refund', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const { note } = parse(z.object({ note: z.string().trim().min(3).max(300) }), req.body)
    const r = await refundEvent(ctx, id, note)
    await audit(ctx.db, req.admin, 'tickets.event.refund', `event:${id}`, `${r.tickets} tickets, M${r.amount.toFixed(2)}: ${note}`)
    return r
  })
  app.get('/admin/v1/tickets/reports', admin, async () => ticketReports(ctx.db))
  app.post('/admin/v1/tickets/reports/:id/resolve', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    await resolveReport(ctx.db, id)
    await audit(ctx.db, req.admin, 'tickets.report.resolve', `report:${id}`)
    return { ok: true }
  })
  app.post('/admin/v1/tickets/check', admin, async (req) => {
    const body = parse(z.object({ code: z.string().trim().min(4).max(120), checkIn: z.boolean().default(false) }), req.body)
    const r = await ctx.db.tx((q) => adminCheck(q, req.admin.id, body.code, body.checkIn))
    if (body.checkIn && r.result === 'valid') await audit(ctx.db, req.admin, 'tickets.checkin', `ticket:${r.ticket.code}`, r.ticket.event.title)
    return r
  })
}
