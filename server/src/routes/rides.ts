import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { RIDE_PAY_METHODS, RIDE_REPORT_REASONS, RIDE_TYPES } from '../../../shared/api'
import type { Ctx } from '../context'
import { readUpload } from '../ecosure/uploads'
import { notFound } from '../errors'
import { authAdmin, authUser, parse, zClientId, zId, zPage, zPin } from '../http'
import {
  acceptRide, approvePayRequest, askPayerAfter, changePayMethod, declinePayRequest, payRequestFor, payRequestOpen, payRequestPage, adminAlerts, adminDriverItemFile, adminRejectDriverItem, carPhotoFor, updateDriverItems, adminCancelRide, adminDebts, adminDrivers, adminRefundRide, adminReports, adminRides, arrived, cancelRide, closeAlert,
  closeReport, completeTrip, decideDriver, declineRide, driverFile, driverHome, driverOffers, getRideSettings, payDebt, payRide, quoteRide, raiseFare,
  rateRide, registerDriver, reportRide, requestRide, rideFor, rideHome, rideMessages, rideSummary, savePlace, sendRideMessage, setDestination, setOnline,
  setRideSettings, setTrustedContact, settleCommission, sharePage, shareView, sos, startTrip, tipRide, updateLocation, waiveDebt,
} from '../services/rides'
import { searchPlaces } from '../services/placeSearch'
import { audit } from './admin'

const zPoint = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
const zPlace = zPoint.extend({ name: z.string().trim().max(120) })
const zIdParam = z.object({ id: zId })
const zType = z.enum(RIDE_TYPES)
const zHour = z.number().int().min(0).max(23)
const zMoney = (max: number) => z.number().min(0).max(max)
const zItems = z.array(z.object({ key: zItemKey(), value: z.string().max(200).optional(), uploadId: zId.optional(), expiresOn: z.string().max(10).optional() })).max(40)
function zItemKey() { return z.string().trim().regex(/^[a-z0-9_]{2,40}$/) }
const zMsisdn = z.string().trim().min(6).max(20)
const zText2 =(max: number) => z.object({ en: z.string().trim().min(1).max(max), st: z.string().trim().max(max) })

/** Rides (ride hailing): passengers, drivers (Driver mode in the same mini app), the public share-trip page and the portal. */
export async function rideRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }

  // ---------- public share-trip page (no login, no numbers) ----------
  app.get('/v1/rides/share/:token', async (req) => {
    const { token } = parse(z.object({ token: z.string().regex(/^[a-z0-9]{8,40}$/i) }), req.params)
    const v = await shareView(ctx, token)
    if (!v) throw notFound('This trip link has ended')
    return v
  })
  app.get('/r/:token', async (req, reply) => {
    const { token } = parse(z.object({ token: z.string().max(40) }), req.params)
    const v = /^[a-z0-9]{8,40}$/i.test(token) ? await shareView(ctx, token) : null
    reply.header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store').header('x-robots-tag', 'noindex')
    return reply.send(sharePage(v))
  })
  // The link in a payer's SMS: no names or amounts, just a button into the app.
  app.get('/rp/:token', async (req, reply) => {
    const { token } = parse(z.object({ token: z.string().max(40) }), req.params)
    const ok = /^[a-f0-9]{24}$/.test(token)
    const open = ok ? await payRequestOpen(ctx.db, token) : false
    reply.header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store').header('x-robots-tag', 'noindex')
    return reply.send(payRequestPage(ok ? token : '', open))
  })

  // ---------- passengers ----------
  app.get('/v1/rides', auth, async (req) => rideHome(ctx, req.user))
  app.post('/v1/rides/quote', auth, async (req) => {
    const b = parse(z.object({ pickup: zPoint, drop: zPoint, stops: z.array(zPoint).max(5).optional(), at: z.string().max(40).optional() }), req.body)
    return quoteRide(ctx, req.user, b)
  })
  app.post('/v1/rides', auth, async (req, reply) => {
    const b = parse(z.object({
      pickup: zPlace, drop: zPlace, stops: z.array(zPlace).max(5).optional(), rideType: zType, pricing: z.enum(['fixed', 'offer']),
      fare: z.number().positive().optional(), payMethod: z.enum(RIDE_PAY_METHODS), pin: zPin.optional(),
      riderName: z.string().trim().max(60).optional(), riderMsisdn: zMsisdn.optional(), payerMsisdn: zMsisdn.optional(),
      scheduledFor: z.string().max(40).optional(), clientId: zClientId,
    }), req.body)
    reply.code(201)
    return requestRide(ctx, req.user, b)
  })
  // "Someone else pays": the person asked opens, approves (PIN) or declines (before /:id).
  const zToken = z.object({ token: z.string().regex(/^[a-f0-9]{24}$/) })
  app.get('/v1/rides/pay/:token', auth, async (req) => payRequestFor(ctx, req.user, parse(zToken, req.params).token))
  app.post('/v1/rides/pay/:token/approve', auth, async (req) => {
    const { pin } = parse(z.object({ pin: zPin }), req.body)
    return approvePayRequest(ctx, req.user, parse(zToken, req.params).token, pin)
  })
  app.post('/v1/rides/pay/:token/decline', auth, async (req) => declinePayRequest(ctx, req.user, parse(zToken, req.params).token))
  app.get('/v1/rides/places/search', auth, async (req) => {
    const qs = parse(z.object({ q: z.string().max(100).default(''), lat: z.coerce.number().min(-90).max(90).optional(), lng: z.coerce.number().min(-180).max(180).optional() }), req.query)
    return searchPlaces(ctx.db, req.user, qs.q, qs.lat != null && qs.lng != null ? { lat: qs.lat, lng: qs.lng } : null)
  })
  app.put('/v1/rides/places/:kind', auth, async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(['home', 'work']) }), req.params)
    return savePlace(ctx.db, req.user, kind, parse(zPlace, req.body))
  })
  app.delete('/v1/rides/places/:kind', auth, async (req) => {
    const { kind } = parse(z.object({ kind: z.enum(['home', 'work']) }), req.params)
    return savePlace(ctx.db, req.user, kind, null)
  })
  app.put('/v1/rides/contact', auth, async (req) => {
    const b = parse(z.object({ name: z.string().trim().min(2).max(60), msisdn: z.string().trim().min(6).max(20) }), req.body)
    return setTrustedContact(ctx.db, req.user, b)
  })
  app.delete('/v1/rides/contact', auth, async (req) => setTrustedContact(ctx.db, req.user, null))
  app.post('/v1/rides/debts/:id/pay', auth, async (req) => {
    const { pin } = parse(z.object({ pin: zPin }), req.body)
    return payDebt(ctx, req.user, parse(zIdParam, req.params).id, pin)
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
      gender: z.enum(['female', 'male']), seats: z.number().int().min(1).max(14), wantedTypes: z.array(zType).min(1).max(4),
      items: zItems,
    }), req.body)
    return ctx.db.tx((q) => registerDriver(q, req.user, b))
  })
  app.post('/v1/rides/driver/online', auth, async (req) => {
    const b = parse(z.object({ online: z.boolean(), at: zPoint.optional() }), req.body)
    return setOnline(ctx.db, req.user, b.online, b.at)
  })
  app.post('/v1/rides/driver/location', auth, async (req) => updateLocation(ctx, req.user, parse(zPoint, req.body)))
  app.get('/v1/rides/driver/offers', auth, async (req) => driverOffers(ctx, req.user))
  app.put('/v1/rides/driver/items', auth, async (req) => {
    const { items } = parse(z.object({ items: zItems }), req.body)
    return ctx.db.tx((q) => updateDriverItems(q, req.user, items))
  })
  app.put('/v1/rides/driver/destination', auth, async (req) => setDestination(ctx.db, req.user, parse(zPlace, req.body)))
  app.delete('/v1/rides/driver/destination', auth, async (req) => setDestination(ctx.db, req.user, null))
  app.post('/v1/rides/driver/settle', auth, async (req) => {
    const { pin } = parse(z.object({ pin: zPin }), req.body)
    return settleCommission(ctx, req.user, pin)
  })

  // ---------- one ride ----------
  app.get('/v1/rides/:id', auth, async (req) => rideFor(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/cancel', auth, async (req) => {
    const { reason } = parse(z.object({ reason: z.string().max(200).optional() }), req.body ?? {})
    return cancelRide(ctx, req.user, parse(zIdParam, req.params).id, reason)
  })
  app.post('/v1/rides/:id/fare', auth, async (req) => {
    const b = parse(z.object({ fare: z.number().positive(), pin: zPin.optional() }), req.body)
    return raiseFare(ctx, req.user, parse(zIdParam, req.params).id, b.fare, b.pin)
  })
  app.post('/v1/rides/:id/rate', auth, async (req) => {
    const b = parse(z.object({ stars: z.number().int().min(1).max(5), comment: z.string().max(300).optional() }), req.body)
    return rateRide(ctx, req.user, parse(zIdParam, req.params).id, b.stars, b.comment)
  })
  app.post('/v1/rides/:id/tip', auth, async (req) => {
    const b = parse(z.object({ amount: z.number().positive(), pin: zPin }), req.body)
    return tipRide(ctx, req.user, parse(zIdParam, req.params).id, b.amount, b.pin)
  })
  app.post('/v1/rides/:id/pay', auth, async (req) => {
    const { pin } = parse(z.object({ pin: zPin }), req.body)
    return payRide(ctx, req.user, parse(zIdParam, req.params).id, pin)
  })
  app.post('/v1/rides/:id/pay-method', auth, async (req) => {
    const b = parse(z.object({ payMethod: z.enum(RIDE_PAY_METHODS), pin: zPin.optional(), payerMsisdn: zMsisdn.optional() }), req.body)
    return changePayMethod(ctx, req.user, parse(zIdParam, req.params).id, b)
  })
  app.post('/v1/rides/:id/ask-payer', auth, async (req) => {
    const { payerMsisdn } = parse(z.object({ payerMsisdn: zMsisdn }), req.body)
    return askPayerAfter(ctx, req.user, parse(zIdParam, req.params).id, payerMsisdn)
  })
  app.post('/v1/rides/:id/sos', auth, async (req) => {
    const b = parse(z.object({ at: zPoint.optional() }), req.body ?? {})
    return sos(ctx, req.user, parse(zIdParam, req.params).id, b.at)
  })
  app.get('/v1/rides/:id/car-photo', auth, async (req, reply) => {
    const uploadId = await carPhotoFor(ctx, req.user, parse(zIdParam, req.params).id)
    const file = uploadId ? await readUpload(ctx.db, uploadId) : null
    if (!file) throw notFound('Photo not found')
    reply.header('content-type', file.contentType).header('cache-control', 'private, max-age=600')
    return reply.send(file.content)
  })
  app.get('/v1/rides/:id/messages', auth, async (req) => rideMessages(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/messages', auth, async (req) => {
    const { text } = parse(z.object({ text: z.string().trim().min(1).max(500) }), req.body)
    return sendRideMessage(ctx, req.user, parse(zIdParam, req.params).id, text)
  })
  app.post('/v1/rides/:id/report', auth, async (req) => {
    const b = parse(z.object({ reason: z.enum(RIDE_REPORT_REASONS), detail: z.string().max(1000).optional() }), req.body)
    return reportRide(ctx, req.user, parse(zIdParam, req.params).id, b.reason, b.detail)
  })
  app.post('/v1/rides/:id/accept', auth, async (req) => acceptRide(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/rides/:id/decline', auth, async (req) => declineRide(ctx, req.user, parse(zIdParam, req.params).id))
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
      nightStartHour: zHour, nightEndHour: zHour,
      commissionPercent: z.number().min(0).max(50),
      types: z.array(z.object({
        id: zType, name: z.string().trim().min(2).max(40), description: z.string().trim().max(120), enabled: z.boolean(),
        base: zMoney(10_000), perKm: zMoney(1_000), perMinute: zMoney(100), minFare: zMoney(10_000),
        seats: z.number().int().min(1).max(14), minYear: z.number().int().min(0).max(2100),
      })).min(1).max(RIDE_TYPES.length),
      offerFareEnabled: z.boolean(),
      busyEnabled: z.boolean(),
      busyMaxMultiplier: z.number().min(1).max(5),
      busyRules: z.array(z.object({
        id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/), label: z.string().trim().min(2).max(60),
        days: z.array(z.number().int().min(0).max(6)).max(7), startHour: zHour, endHour: zHour, multiplier: z.number().min(1).max(5),
      })).max(30),
      radiusKm: z.number().min(0.5).max(100), maxRadiusKm: z.number().min(0.5).max(200),
      acceptSeconds: z.number().int().min(5).max(120), roundsBeforeWiden: z.number().int().min(1).max(20),
      offerMinutes: z.number().int().min(1).max(60),
      waitingGraceMinutes: z.number().int().min(0).max(60), waitingPerMinute: zMoney(100),
      stopFee: zMoney(1_000), maxStops: z.number().int().min(0).max(5),
      cancelGraceMinutes: z.number().int().min(0).max(60), cancelFee: zMoney(1_000),
      payAtEndMinutes: z.number().int().min(1).max(120), driverDebtLimit: zMoney(100_000),
      scheduleLeadMinutes: z.number().int().min(5).max(180), scheduleMaxDays: z.number().int().min(1).max(60),
      deviationKm: z.number().min(0.2).max(50), longStopMinutes: z.number().int().min(1).max(120), tipMax: zMoney(10_000),
      places: z.array(zPlace.extend({ id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/), name: z.string().trim().min(2).max(120) })).max(200),
      geocodeEnabled: z.boolean(), geocodeProvider: z.enum(['nominatim']), geocodeUrl: z.string().trim().url().max(200),
      driverItems: z.array(z.object({
        key: zItemKey(), label: zText2(80), type: z.enum(['photo', 'document', 'text', 'number', 'date', 'select']),
        options: z.array(z.string().trim().min(1).max(60)).max(30).optional(), required: z.boolean(), help: zText2(200).optional(),
        types: z.array(zType).max(4), expires: z.boolean(), requiredSince: z.string().max(40).optional(),
      })).min(1).max(40),
      newItemGraceDays: z.number().int().min(0).max(90), expiryReminderDays: z.number().int().min(0).max(180),
      payerEnabled: z.boolean(), payerMinutes: z.number().int().min(1).max(60), payerCapFactor: z.number().min(1).max(3),
    }), req.body)
    const saved = await setRideSettings(ctx.db, b)
    await audit(ctx.db, req.admin, 'rides.settings', 'rides',
      `day M${b.dayMinFare} · night M${b.nightMinFare} · commission ${b.commissionPercent}% · `
      + `types ${b.types.filter((t) => t.enabled).map((t) => `${t.id} ${t.base}+${t.perKm}/km+${t.perMinute}/min min ${t.minFare}`).join(', ')} · `
      + `busy ${b.busyEnabled ? `on (cap ×${b.busyMaxMultiplier}, ${b.busyRules.length} rules)` : 'off'} · offer fare ${b.offerFareEnabled ? 'on' : 'off'} · `
      + `cancel ${b.cancelGraceMinutes} min/M${b.cancelFee} · waiting ${b.waitingGraceMinutes} min/M${b.waitingPerMinute} · stop M${b.stopFee} · `
      + `driver debt limit M${b.driverDebtLimit} · ${b.places.length} places · driver items ${b.driverItems.map((d) => `${d.key}${d.required ? '*' : ''}${d.types.length ? `[${d.types.join('/')}]` : ''}`).join(', ')} (grace ${b.newItemGraceDays} d, remind ${b.expiryReminderDays} d) · place search ${b.geocodeEnabled ? `on (${b.geocodeProvider}, ${b.geocodeUrl})` : 'off'}`
      + ` · someone else pays ${b.payerEnabled ? `on (${b.payerMinutes} min to approve, cap ×${b.payerCapFactor})` : 'off'}`)
    return saved
  })
  app.get('/admin/v1/rides/drivers', admin, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended', '']).optional() }), req.query)
    return adminDrivers(ctx.db, status || null)
  })
  app.post('/admin/v1/rides/drivers/:id/decision', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const b = parse(z.object({
      status: z.enum(['approved', 'rejected', 'suspended']), note: z.string().trim().max(300).optional(), types: z.array(zType).max(4).optional(),
    }), req.body)
    const d = await decideDriver(ctx, id, b.status, b.note, b.types)
    await audit(ctx.db, req.admin, `rides.driver.${b.status}`, `driver:${d.name} (${d.vehicle.plate})`,
      [b.status === 'approved' ? `types ${d.types.join(', ')}` : '', b.note ?? ''].filter(Boolean).join(' · '))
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
  app.get('/admin/v1/rides/drivers/:id/items/:key/file', admin, async (req, reply) => {
    const { id, key } = parse(z.object({ id: zId, key: zItemKey() }), req.params)
    const uploadId = await adminDriverItemFile(ctx.db, id, key)
    const file = uploadId ? await readUpload(ctx.db, uploadId) : null
    if (!file) throw notFound('File not found')
    reply.header('content-type', file.contentType).header('content-disposition', `inline; filename="${file.fileName}"`).header('cache-control', 'private, no-store')
    return reply.send(file.content)
  })
  app.post('/admin/v1/rides/drivers/:id/items/:key/reject', admin, async (req) => {
    const { id, key } = parse(z.object({ id: zId, key: zItemKey() }), req.params)
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(300) }), req.body)
    const r = await adminRejectDriverItem(ctx, id, key, reason)
    await audit(ctx.db, req.admin, 'rides.driver.item.reject', `driver:${r.driver} · ${r.label}`, reason)
    return { ok: true }
  })
  app.get('/admin/v1/rides/trips', admin, async (req) => {
    const q = parse(z.object({
      status: z.enum(['live', 'awaiting_payer', 'scheduled', 'requested', 'accepted', 'arrived', 'in_trip', 'completed', 'cancelled', 'expired', '']).optional(),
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
  app.post('/admin/v1/rides/trips/:id/refund', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const b = parse(z.object({ amount: z.number().positive(), reason: z.string().trim().min(3).max(200) }), req.body)
    await adminRefundRide(ctx, id, b.amount, b.reason)
    await audit(ctx.db, req.admin, 'rides.trip.refund', `ride:${id}`, `M${b.amount.toFixed(2)} · ${b.reason}`)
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
  app.get('/admin/v1/rides/alerts', admin, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['open', 'closed', '']).optional() }), req.query)
    return adminAlerts(ctx.db, status || null)
  })
  app.post('/admin/v1/rides/alerts/:id/close', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const { resolution } = parse(z.object({ resolution: z.string().trim().min(3).max(500) }), req.body)
    await closeAlert(ctx.db, id, resolution)
    await audit(ctx.db, req.admin, 'rides.alert.close', `alert:${id}`, resolution)
    return { ok: true }
  })
  app.get('/admin/v1/rides/debts', admin, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['open', 'paid', 'waived', '']).optional() }), req.query)
    return adminDebts(ctx.db, status || null)
  })
  app.post('/admin/v1/rides/debts/:id/waive', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const { note } = parse(z.object({ note: z.string().trim().min(3).max(300) }), req.body)
    await waiveDebt(ctx, id, note)
    await audit(ctx.db, req.admin, 'rides.debt.waive', `debt:${id}`, note)
    return { ok: true }
  })
}
