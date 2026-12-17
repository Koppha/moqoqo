// Hotels & stays. Contract: shared/api.ts "Hotels & stays".
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { STAY_AMENITIES, STAY_DISTRICTS, STAY_PROPERTY_TYPES, type StayAmenity } from '../../../shared/api'
import type { Ctx } from '../context'
import { authAdmin, authUser, noContent, parse, zClientId, zId, zPin } from '../http'
import {
  addBlock, adminBookings, adminProperties, adminReviews, bookingFor, bookStay, checkIn, getStaySettings, guestAction, hostAction, hostView, myTrips,
  propertyDetail, removeBlock, resolveBooking, saveProperty, saveRoom, searchStays, setReviewHidden, setRoomEnabled, setStaySettings, staySummary,
} from '../services/stays'
import { audit } from './admin'

const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const zType = z.enum(STAY_PROPERTY_TYPES as [string, ...string[]])
const zTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const zPhotos = z.array(z.string().trim().url().max(500)).max(12)
const zProperty = z.object({
  ownerCode: z.string().trim().min(1).max(20),
  name: z.string().trim().min(2).max(80),
  type: zType,
  district: z.enum(STAY_DISTRICTS as unknown as [string, ...string[]]),
  town: z.string().trim().min(2).max(60),
  address: z.string().trim().max(200),
  lat: z.number().min(-31).max(-28).nullable().optional(),
  lng: z.number().min(26).max(30).nullable().optional(),
  phone: z.string().trim().max(30).optional(),
  description: z.string().trim().max(2000),
  photos: zPhotos,
  amenities: z.array(z.enum(STAY_AMENITIES)).max(STAY_AMENITIES.length),
  checkInTime: zTime,
  checkOutTime: zTime,
  freeCancelDays: z.number().int().min(0).max(60).nullable(),
  published: z.boolean(),
})
const zRoom = z.object({
  name: z.string().trim().min(2).max(60),
  adults: z.number().int().min(1).max(20),
  children: z.number().int().min(0).max(20),
  beds: z.string().trim().max(80),
  price: z.number().positive().max(100_000),
  weekendPrice: z.number().positive().max(100_000).nullable(),
  quantity: z.number().int().min(0).max(1000),
  photos: zPhotos,
  enabled: z.boolean(),
  sort: z.number().int().min(0).max(1000),
})

export async function stayRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  const idOf = (p: unknown) => parse(z.object({ id: zId }), p).id

  // ---------- guests ----------
  app.get('/v1/stays', auth, async (req) => {
    const f = parse(z.object({
      district: z.string().max(40).optional(), q: z.string().max(80).optional(), type: zType.optional(),
      checkIn: zDate.optional(), checkOut: zDate.optional(),
      adults: z.coerce.number().int().min(1).max(40).optional(), children: z.coerce.number().int().min(0).max(40).optional(), rooms: z.coerce.number().int().min(1).max(20).optional(),
      maxPrice: z.coerce.number().positive().optional(), amenities: z.string().max(300).optional(),
    }), req.query)
    const amenities = f.amenities ? f.amenities.split(',').filter((a): a is StayAmenity => (STAY_AMENITIES as readonly string[]).includes(a)) : undefined
    return searchStays(ctx.db, { ...f, type: f.type as never, amenities })
  })
  app.get('/v1/stays/properties/:id', auth, async (req) => {
    const f = parse(z.object({ checkIn: zDate.optional(), checkOut: zDate.optional() }), req.query)
    return propertyDetail(ctx.db, idOf(req.params), f)
  })
  app.post('/v1/stays/bookings', auth, async (req, reply) => {
    const body = parse(z.object({
      propertyId: zId, roomId: zId, checkIn: zDate, checkOut: zDate,
      rooms: z.number().int(), adults: z.number().int(), children: z.number().int(),
      guestName: z.string().max(80), guestPhone: z.string().max(30).optional(), requests: z.string().max(500).optional(), pin: zPin, clientId: zClientId,
    }), req.body)
    reply.code(201)
    return bookStay(ctx, req.user, body)
  })
  app.get('/v1/stays/bookings', auth, async (req) => myTrips(ctx.db, req.user))
  app.get('/v1/stays/bookings/:id', auth, async (req) => bookingFor(ctx.db, req.user, idOf(req.params)))
  app.post('/v1/stays/bookings/:id/:action', auth, async (req) => {
    const { id, action } = parse(z.object({ id: zId, action: z.enum(['cancel', 'dispute', 'review']) }), req.params)
    const body = parse(z.object({ reason: z.string().max(300).optional(), rating: z.number().int().optional(), comment: z.string().max(500).optional() }), req.body ?? {})
    return guestAction(ctx, req.user, id, action, body)
  })

  // ---------- property side (the owning merchant) ----------
  // GET /v1/stays/host returns properties: [] when the signed-in merchant owns none (the Business home hides its tile).
  app.get('/v1/stays/host', auth, async (req) => hostView(ctx.db, req.user))
  app.post('/v1/stays/host/check-in', auth, async (req) => {
    const { code } = parse(z.object({ code: z.string().max(60) }), req.body)
    return checkIn(ctx, req.user, code)
  })
  app.post('/v1/stays/host/bookings/:id/:action', auth, async (req) => {
    const { id, action } = parse(z.object({ id: zId, action: z.enum(['no_show', 'cancel']) }), req.params)
    const body = parse(z.object({ reason: z.string().max(300).optional() }), req.body ?? {})
    return hostAction(ctx, req.user, id, action, body)
  })
  app.post('/v1/stays/host/blocks', auth, async (req, reply) => {
    const body = parse(z.object({ propertyId: zId, roomId: zId.nullable().optional(), from: zDate, to: zDate, reason: z.string().max(120).optional() }), req.body)
    reply.code(201)
    return addBlock(ctx.db, req.user, body)
  })
  app.delete('/v1/stays/host/blocks/:id', auth, async (req, reply) => {
    await removeBlock(ctx.db, req.user, idOf(req.params))
    return noContent(reply)
  })
  app.put('/v1/stays/host/rooms/:id', auth, async (req) => {
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body)
    return setRoomEnabled(ctx.db, req.user, idOf(req.params), enabled)
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/stays/settings', admin, async () => getStaySettings(ctx.db))
  app.put('/admin/v1/stays/settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(), commissionPercent: z.number().min(0).max(50), serviceFee: z.number().min(0).max(1000),
      freeCancelDays: z.number().int().min(0).max(60), lateCancelKeptPercent: z.number().int().min(0).max(100),
      autoReleaseDays: z.number().int().min(0).max(30), maxNights: z.number().int().min(1).max(90), maxRooms: z.number().int().min(1).max(20),
    }), req.body)
    const saved = await setStaySettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'stays.settings', 'stays', `${body.enabled ? 'on' : 'off'} · commission ${body.commissionPercent}% · fee M${body.serviceFee} · free cancel ${body.freeCancelDays} days`)
    return saved
  })
  app.get('/admin/v1/stays/summary', admin, async () => staySummary(ctx.db))
  app.get('/admin/v1/stays/properties', admin, async () => adminProperties(ctx.db))
  app.post('/admin/v1/stays/properties', admin, async (req, reply) => {
    const body = parse(zProperty, req.body)
    const saved = await saveProperty(ctx.db, null, body as never)
    await audit(ctx.db, req.admin, 'stays.property.create', `property:${saved.id}`, saved.name)
    reply.code(201)
    return saved
  })
  app.put('/admin/v1/stays/properties/:id', admin, async (req) => {
    const body = parse(zProperty, req.body)
    const saved = await saveProperty(ctx.db, idOf(req.params), body as never)
    await audit(ctx.db, req.admin, 'stays.property.update', `property:${saved.id}`, `${saved.name}${saved.published ? '' : ' (hidden)'}`)
    return saved
  })
  app.post('/admin/v1/stays/properties/:id/rooms', admin, async (req, reply) => {
    const id = idOf(req.params)
    const room = await saveRoom(ctx.db, id, null, parse(zRoom, req.body))
    await audit(ctx.db, req.admin, 'stays.room.create', `property:${id}`, room.name)
    reply.code(201)
    return room
  })
  app.put('/admin/v1/stays/rooms/:id', admin, async (req) => {
    const room = await saveRoom(ctx.db, null, idOf(req.params), parse(zRoom, req.body))
    await audit(ctx.db, req.admin, 'stays.room.update', `property:${room.propertyId}`, room.name)
    return room
  })
  app.get('/admin/v1/stays/bookings', admin, async (req) => {
    const q = parse(z.object({
      status: z.enum(['confirmed', 'checked_in', 'completed', 'cancelled', 'no_show', 'disputed', '']).optional(),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25),
    }), req.query)
    return adminBookings(ctx.db, q.status || null, q.page, q.pageSize)
  })
  app.post('/admin/v1/stays/bookings/:id/resolve', admin, async (req) => {
    const id = idOf(req.params)
    const body = parse(z.object({ outcome: z.enum(['refund', 'release']), note: z.string().trim().min(3).max(300) }), req.body)
    const b = await resolveBooking(ctx, id, body.outcome, body.note)
    await audit(ctx.db, req.admin, `stays.booking.${body.outcome}`, `booking:${b.reference}`, body.note)
    return b
  })
  app.get('/admin/v1/stays/reviews', admin, async () => adminReviews(ctx.db))
  app.post('/admin/v1/stays/reviews/:id/hide', admin, async (req) => {
    const id = idOf(req.params)
    const { hidden } = parse(z.object({ hidden: z.boolean() }), req.body)
    await setReviewHidden(ctx.db, id, hidden)
    await audit(ctx.db, req.admin, hidden ? 'stays.review.hide' : 'stays.review.show', `booking:${id}`)
    return { ok: true }
  })
}
