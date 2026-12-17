import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { RIDE_REPORT_REASONS } from '../../../shared/api'
import type { Ctx } from '../context'
import { readUpload } from '../ecosure/uploads'
import { notFound } from '../errors'
import { authAdmin, authUser, parse, zClientId, zId, zPage, zPin } from '../http'
import {
  acceptRide, adminCancelRide, adminDrivers, adminReports, adminRides, arrived, cancelRide, closeReport, completeTrip, decideDriver, declineRide,
  driverFile, driverHome, driverOffers, getRideSettings, quoteRide, raiseFare, rateRide, registerDriver, reportRide, requestRide, rideFor, rideHome,
  rideSummary, setOnline, setRideSettings, startTrip, updateLocation,
} from '../services/rides'
import { audit } from './admin'

const zPoint = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
const zPlace = zPoint.extend({ name: z.string().trim().max(120) })
const zIdParam = z.object({ id: zId })

/** Rides (ride hailing): passengers, drivers (Driver mode in the same mini app) and the portal. */
export async function rideRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }

  // ---------- passengers ----------
  app.get('/v1/rides', auth, async (req) => rideHome(ctx, req.user))
  app.post('/v1/rides/quote', auth, async (req) => {
    const b = parse(z.object({ pickup: zPoint, drop: zPoint }), req.body)
    return quoteRide(ctx, b.pickup, b.drop)
  })
  app.post('/v1/rides', auth, async (req, reply) => {
    const b = parse(z.object({ pickup: zPlace, drop: zPlace, fare: z.number().positive(), pin: zPin, clientId: zClientId }), req.body)
    reply.code(201)
    return requestRide(ctx, req.user, b)
  })

  // ---------- drivers (before /:id so "driver" isn't taken for an id) ----------
  app.get('/v1/rides/driver', auth, async (req) => driverHome(ctx, req.user))
  app.post('/v1/rides/driver/register', auth, async (req) => {
    const b = parse(z.object({
      dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      licenceNumber: z.string().trim().min(4).max(40),
      vehicle: z.object({
        make: z.string().trim().min(2).max(40), model: z.string().trim().min(1).max(40), colour: z.string().trim().min(3).max(30),
        plate: z.string().trim().min(3).max(15), year: z.number().int(),
      }),
      licenceUploadId: zId, discUploadId: zId,
    }), req.body)
    return ctx.db.tx((q) => registerDriver(q, req.user, b))
  })
  app.post('/v1/rides/driver/online', auth, async (req) => {
    const b = parse(z.object({ online: z.boolean(), at: zPoint.optional() }), req.body)
    return setOnline(ctx.db, req.user, b.online, b.at)
  })
  app.post('/v1/rides/driver/location', auth, async (req) => updateLocation(ctx.db, req.user, parse(zPoint, req.body)))
  app.get('/v1/rides/driver/offers', auth, async (req) => driverOffers(ctx, req.user))

  // ---------- one ride ----------
  app.get('/v1/rides/:id', auth, async (req) => rideFor(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/cancel', auth, async (req) => {
    const { reason } = parse(z.object({ reason: z.string().max(200).optional() }), req.body ?? {})
    return cancelRide(ctx, req.user, parse(zIdParam, req.params).id, reason)
  })
  app.post('/v1/rides/:id/fare', auth, async (req) => {
    const b = parse(z.object({ fare: z.number().positive(), pin: zPin }), req.body)
    return raiseFare(ctx, req.user, parse(zIdParam, req.params).id, b.fare, b.pin)
  })
  app.post('/v1/rides/:id/rate', auth, async (req) => {
    const b = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().max(300).optional() }), req.body)
    return rateRide(ctx, req.user, parse(zIdParam, req.params).id, b.stars, b.comment)
  })
  app.post('/v1/rides/:id/report', auth, async (req) => {
    const b = parse(z.object({ reason: z.enum(RIDE_REPORT_REASONS), detail: z.string().max(1000).optional() }), req.body)
    return reportRide(ctx, req.user, parse(zIdParam, req.params).id, b.reason, b.detail)
  })
  app.post('/v1/rides/:id/accept', auth, async (req) => acceptRide(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/decline', auth, async (req) => declineRide(ctx.db, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/arrived', auth, async (req) => arrived(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/start', auth, async (req) => {
    const { code } = parse(z.object({ code: z.string().max(10) }), req.body)
    return startTrip(ctx, req.user, parse(zIdParam, req.params).id, code)
  })
  app.post('/v1/rides/:id/complete', auth, async (req) => completeTrip(ctx, req.user, parse(zIdParam, req.params).id))

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/rides/summary', admin, async () => rideSummary(ctx.db))
  app.get('/admin/v1/rides/settings', admin, async () => getRideSettings(ctx.db))
  app.put('/admin/v1/rides/settings', admin, async (req) => {
    const b = parse(z.object({
      enabled: z.boolean(),
      dayMinFare: z.number().min(1).max(10_000), nightMinFare: z.number().min(1).max(10_000),
      nightStartHour: z.number().int().min(0).max(23), nightEndHour: z.number().int().min(0).max(23),
      commissionPercent: z.number().min(0).max(50),
      radiusKm: z.number().min(0.5).max(100), offerMinutes: z.number().int().min(1).max(60),
      suggestedBase: z.number().min(0).max(10_000), suggestedPerKm: z.number().min(0).max(1_000),
      places: z.array(zPlace.extend({ id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/), name: z.string().trim().min(2).max(120) })).max(200),
    }), req.body)
    const saved = await setRideSettings(ctx.db, b)
    await audit(ctx.db, req.admin, 'rides.settings', 'rides',
      `day M${b.dayMinFare} · night M${b.nightMinFare} (${b.nightStartHour}:00–${b.nightEndHour}:00) · commission ${b.commissionPercent}% · ${b.radiusKm} km · ${b.offerMinutes} min · ${b.places.length} places`)
    return saved
  })
  app.get('/admin/v1/rides/drivers', admin, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended', '']).optional() }), req.query)
    return adminDrivers(ctx.db, status || null)
  })
  app.post('/admin/v1/rides/drivers/:id/decision', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const b = parse(z.object({ status: z.enum(['approved', 'rejected', 'suspended']), note: z.string().trim().max(300).optional() }), req.body)
    const d = await decideDriver(ctx, id, b.status, b.note)
    await audit(ctx.db, req.admin, `rides.driver.${b.status}`, `driver:${d.name} (${d.vehicle.plate})`, b.note)
    return d
  })
  app.get('/admin/v1/rides/drivers/:id/files/:which', admin, async (req, reply) => {
    const { id, which } = parse(z.object({ id: zId, which: z.enum(['licence', 'disc']) }), req.params)
    const uploadId = await driverFile(ctx.db, id, which)
    const file = uploadId ? await readUpload(ctx.db, uploadId) : null
    if (!file) throw notFound('File not found')
    reply.header('content-type', file.contentType).header('content-disposition', `inline; filename="${file.fileName}"`).header('cache-control', 'private, no-store')
    return reply.send(file.content)
  })
  app.get('/admin/v1/rides/trips', admin, async (req) => {
    const q = parse(z.object({
      status: z.enum(['requested', 'accepted', 'arrived', 'in_trip', 'completed', 'cancelled', 'expired', '']).optional(),
      page: zPage, pageSize: z.coerce.number().int().min(1).max(100).default(25),
    }), req.query)
    return adminRides(ctx.db, q.status || null, q.page, q.pageSize)
  })
  app.post('/admin/v1/rides/trips/:id/cancel', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(200) }), req.body)
    await adminCancelRide(ctx, id, reason)
    await audit(ctx.db, req.admin, 'rides.trip.cancel', `ride:${id}`, reason)
    return { ok: true }
  })
  app.get('/admin/v1/rides/reports', admin, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['open', 'closed', '']).optional() }), req.query)
    return adminReports(ctx.db, status || null)
  })
  app.post('/admin/v1/rides/reports/:id/close', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const { resolution } = parse(z.object({ resolution: z.string().trim().min(3).max(500) }), req.body)
    await closeReport(ctx.db, id, resolution)
    await audit(ctx.db, req.admin, 'rides.report.close', `report:${id}`, resolution)
    return { ok: true }
  })
}
