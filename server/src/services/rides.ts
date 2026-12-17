// Rides: ride hailing (ETL BRS "Ride Hailing Application" v1.1).
//
// The passenger picks a pickup and drop-off and offers a fare (not below the day/night minimum). The request goes to
// online, approved drivers near the pickup; the first to accept gets it. EcoCash only, never cash.
//
// Money (a deviation from the BRS wording, to protect drivers): the BRS has the passenger pay with the EcoCash PIN at
// the end of the trip. Here the passenger confirms with the PIN when they request the ride and the fare is HELD
// (escrow, like the marketplace). When the driver completes the trip the fare is released: ETL's commission stays with
// EcoCash and the rest goes to the driver's wallet. Cancelled before the trip starts, or no driver accepted in time:
// the whole fare goes back. Commission is a portal setting, 5% by default: the BRS says 15% in §4 and 5% in §5–7
// (and "the remaining 9%" in §7j), so ETL must confirm.
import type {
  AdminRide, AdminRideDriver, AdminRideReport, Page, Ride, RideDriver, RideDriverBody, RideDriverCard, RideDriverHome, RideDriverStatus,
  RideEarnings, RideHome, RideOffer, RidePlace, RidePoint, RideQuote, RideReportReason, RideRequestBody, RideSettings, RideStatus, RideSummary,
} from '../../../shared/api'
import { markUsed, requireOwnUploads } from '../ecosure/uploads'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, forbidden, notFound, validation } from '../errors'
import { newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import type { Outbox } from '../realtime/outbox'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { getUsers, type UserRow } from './users'

// ---------- settings ----------

/** Placeholders until ETL confirms; all editable in Portal › Rides › Settings. Coordinates are approximate. */
export const DEFAULT_RIDES: RideSettings = {
  enabled: true,
  dayMinFare: 18,
  nightMinFare: 50,
  nightStartHour: 21,
  nightEndHour: 6,
  commissionPercent: 5,
  radiusKm: 5,
  offerMinutes: 3,
  suggestedBase: 12,
  suggestedPerKm: 6,
  places: [
    { id: 'maseru-mall', name: 'Maseru Mall', lat: -29.3297, lng: 27.5063 },
    { id: 'pioneer-mall', name: 'Pioneer Mall', lat: -29.3166, lng: 27.4841 },
    { id: 'kingsway', name: 'Kingsway (town centre)', lat: -29.3120, lng: 27.4800 },
    { id: 'border', name: 'Maseru Bridge border post', lat: -29.3006, lng: 27.4703 },
    { id: 'airport', name: 'Moshoeshoe I International Airport', lat: -29.4623, lng: 27.5525 },
    { id: 'qmmh', name: "Queen 'Mamohato Memorial Hospital", lat: -29.3525, lng: 27.5240 },
    { id: 'nul', name: 'National University of Lesotho, Roma', lat: -29.4469, lng: 27.7183 },
    { id: 'ha-abia', name: 'Ha Abia', lat: -29.3290, lng: 27.4900 },
    { id: 'maputsoe', name: 'Maputsoe town', lat: -28.8830, lng: 27.9030 },
    { id: 'mafeteng', name: 'Mafeteng town', lat: -29.8230, lng: 27.2370 },
  ],
}

export async function getRideSettings(q: Queryable): Promise<RideSettings> {
  const s = await getSetting<Partial<RideSettings>>(q, 'rides')
  return { ...DEFAULT_RIDES, ...(s ?? {}) }
}

export async function setRideSettings(q: Queryable, s: RideSettings): Promise<RideSettings> {
  if (s.nightMinFare < s.dayMinFare) throw validation('The night minimum can’t be lower than the day minimum')
  if (s.nightStartHour === s.nightEndHour) throw validation('Night must start and end at different hours')
  const ids = s.places.map((p) => p.id)
  if (new Set(ids).size !== ids.length) throw validation('Each place needs its own id')
  await setSetting(q, 'rides', s)
  return getRideSettings(q)
}

/** Lesotho is UTC+2 all year. */
const lesothoHour = (at: Date) => (at.getUTCHours() + 2) % 24

export function isNight(s: Pick<RideSettings, 'nightStartHour' | 'nightEndHour'>, at = new Date()): boolean {
  const h = lesothoHour(at)
  return s.nightStartHour > s.nightEndHour ? h >= s.nightStartHour || h < s.nightEndHour : h >= s.nightStartHour && h < s.nightEndHour
}

/** The minimum fare at a moment: M18 by day (06:00–20:59), M50 by night (21:00–05:59), by default. */
export function minFareAt(s: RideSettings, at = new Date()): number {
  return isNight(s, at) ? s.nightMinFare : s.dayMinFare
}

// ---------- geometry ----------

/** Straight-line distance in km (haversine). Road distance is longer; good enough for matching and suggestions. */
export function distanceKm(a: RidePoint, b: RidePoint): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
}
const round2 = (n: number) => Math.round(n * 100) / 100
/** Road distance is roughly 1.3 × the straight line in Maseru. */
const ROAD_FACTOR = 1.3
/** Average speed for ETAs in town. */
const TOWN_KMH = 25
/** A driver's position older than this doesn't count (app closed, no signal). */
const FRESH_MS = 2 * 60_000

export function suggestedFare(s: RideSettings, km: number, at = new Date()): number {
  return Math.max(minFareAt(s, at), Math.ceil(s.suggestedBase + s.suggestedPerKm * km))
}

// ---------- rows ----------

export interface DriverRow {
  user_id: string; status: RideDriverStatus; date_of_birth: string | Date; licence_number: string
  vehicle_make: string; vehicle_model: string; vehicle_colour: string; vehicle_plate: string; vehicle_year: number
  licence_upload: string | null; disc_upload: string | null; note: string | null; online: boolean
  lat: number | null; lng: number | null; located_at: Date | null; created_at: Date
}
interface RideRow {
  id: string; reference: string; client_id: string; passenger_id: string; driver_id: string | null; status: RideStatus
  pickup_name: string; pickup_lat: number; pickup_lng: number; drop_name: string; drop_lat: number; drop_lng: number
  distance_km: string | number; fare_cents: string | number; night: boolean; commission_percent: string | number; commission_cents: string | number
  code: string; code_attempts: number; held_tx: string | null; expires_at: Date
  accepted_at: Date | null; arrived_at: Date | null; started_at: Date | null; completed_at: Date | null; cancelled_at: Date | null
  cancelled_by: 'passenger' | 'driver' | 'admin' | null; cancel_reason: string | null
  driver_stars: number | null; driver_comment: string | null; passenger_stars: number | null; passenger_comment: string | null
  created_at: Date
}

const ACTIVE: RideStatus[] = ['requested', 'accepted', 'arrived', 'in_trip']
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name
const rideUrl = (id: string) => ({ url: `/rides/${id}` })
const pickupOf = (r: RideRow): RidePlace => ({ name: r.pickup_name, lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) })
const dropOf = (r: RideRow): RidePlace => ({ name: r.drop_name, lat: Number(r.drop_lat), lng: Number(r.drop_lng) })
const payoutCents = (r: RideRow) => Number(r.fare_cents) - Number(r.commission_cents)
const vehicleOf = (d: DriverRow) => ({ make: d.vehicle_make, model: d.vehicle_model, colour: d.vehicle_colour, plate: d.vehicle_plate, year: d.vehicle_year })
const dob = (d: string | Date) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10))

export function ageOn(dateOfBirth: string, at = new Date()): number {
  const [y, m, d] = dateOfBirth.split('-').map(Number)
  let age = at.getUTCFullYear() - y
  if (at.getUTCMonth() + 1 < m || (at.getUTCMonth() + 1 === m && at.getUTCDate() < d)) age--
  return age
}

/** Average stars and completed trips: as a driver (stars from passengers) or as a passenger (stars from drivers). */
async function ratings(q: Queryable, ids: string[], as: 'driver' | 'passenger'): Promise<Map<string, { rating: number | null; trips: number }>> {
  if (!ids.length) return new Map()
  const who = as === 'driver' ? 'driver_id' : 'passenger_id'
  const stars = as === 'driver' ? 'driver_stars' : 'passenger_stars'
  const rows = await q.query<{ id: string; avg: string | null; trips: string | number }>(
    `SELECT ${who} AS id, avg(${stars}) AS avg, count(*) FILTER (WHERE status = 'completed') AS trips FROM rides WHERE ${who} = ANY($1) GROUP BY ${who}`,
    [ids],
  )
  const out = new Map(ids.map((id) => [id, { rating: null as number | null, trips: 0 }]))
  for (const r of rows) out.set(r.id, { rating: r.avg == null ? null : Math.round(Number(r.avg) * 10) / 10, trips: Number(r.trips) })
  return out
}

async function driverRow(q: Queryable, userId: string): Promise<DriverRow | null> {
  const [d] = await q.query<DriverRow>('SELECT * FROM ride_drivers WHERE user_id = $1', [userId])
  return d ?? null
}

/** The viewer's view of rides (passenger or driver). */
async function toRides(q: Queryable, rows: RideRow[], viewerId: string): Promise<Ride[]> {
  const driverIds = [...new Set(rows.map((r) => r.driver_id).filter((x): x is string => !!x))]
  const passengerIds = [...new Set(rows.map((r) => r.passenger_id))]
  const users = await getUsers(q, [...driverIds, ...passengerIds])
  const drivers = driverIds.length ? await q.query<DriverRow>('SELECT * FROM ride_drivers WHERE user_id = ANY($1)', [driverIds]) : []
  const driverBy = new Map(drivers.map((d) => [d.user_id, d]))
  const driverStars = await ratings(q, driverIds, 'driver')
  const passengerStars = await ratings(q, passengerIds, 'passenger')
  return rows.map((r) => {
    const as = r.driver_id === viewerId && r.passenger_id !== viewerId ? 'driver' : 'passenger'
    const ride: Ride = {
      id: r.id, reference: r.reference, as, status: r.status, pickup: pickupOf(r), drop: dropOf(r),
      distanceKm: Number(r.distance_km), fare: fromCents(Number(r.fare_cents)), night: r.night,
      expiresAt: iso(r.expires_at), createdAt: iso(r.created_at),
      canRate: r.status === 'completed' && (as === 'passenger' ? r.driver_stars == null : r.passenger_stars == null),
    }
    if (r.completed_at) ride.completedAt = iso(r.completed_at)
    if (r.cancelled_by) ride.cancelledBy = r.cancelled_by
    if (r.cancel_reason) ride.cancelReason = r.cancel_reason
    const stars = as === 'passenger' ? r.driver_stars : r.passenger_stars
    if (stars != null) ride.myStars = stars
    if (as === 'passenger') {
      if (['requested', 'accepted', 'arrived'].includes(r.status)) ride.code = r.code
      const d = r.driver_id ? driverBy.get(r.driver_id) : undefined
      const u = r.driver_id ? users.get(r.driver_id) : undefined
      if (d && u) {
        const st = driverStars.get(d.user_id)
        const card: RideDriverCard = { name: u.name, rating: st?.rating ?? null, trips: st?.trips ?? 0, vehicle: vehicleOf(d) }
        if (u.photo_id) card.photo = `/v1/assets/${u.photo_id}`
        if (ACTIVE.includes(r.status) && d.lat != null && d.lng != null) {
          card.position = { lat: Number(d.lat), lng: Number(d.lng) }
          if (r.status === 'accepted') card.etaMinutes = Math.max(1, Math.round(((distanceKm(card.position, pickupOf(r)) * ROAD_FACTOR) / TOWN_KMH) * 60))
        }
        ride.driver = card
      }
    } else {
      ride.payout = fromCents(payoutCents(r))
      const u = users.get(r.passenger_id)
      // Never the passenger's number (BRS T&C 7i): first name and rating only.
      ride.passenger = { name: firstName(u?.name ?? 'Passenger'), rating: passengerStars.get(r.passenger_id)?.rating ?? null }
    }
    return ride
  })
}

async function rideRow(q: Queryable, id: string, lock = false): Promise<RideRow> {
  const [r] = await q.query<RideRow>(`SELECT * FROM rides WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  if (!r) throw notFound('Ride not found')
  return r
}

export async function rideFor(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  await expireDue(ctx)
  const r = await rideRow(ctx.db, id)
  if (r.passenger_id !== me.id && r.driver_id !== me.id) throw notFound('Ride not found')
  return (await toRides(ctx.db, [r], me.id))[0]
}

// ---------- passenger ----------

export async function rideHome(ctx: Ctx, me: UserRow): Promise<RideHome> {
  await expireDue(ctx)
  const s = await getRideSettings(ctx.db)
  const night = isNight(s)
  const rows = await ctx.db.query<RideRow>('SELECT * FROM rides WHERE passenger_id = $1 ORDER BY created_at DESC LIMIT 10', [me.id])
  const rides = await toRides(ctx.db, rows, me.id)
  const d = await driverRow(ctx.db, me.id)
  return {
    enabled: s.enabled, minFare: night ? s.nightMinFare : s.dayMinFare, night, dayMinFare: s.dayMinFare, nightMinFare: s.nightMinFare,
    nightStartHour: s.nightStartHour, nightEndHour: s.nightEndHour, places: s.places,
    current: rides.find((r) => ACTIVE.includes(r.status)) ?? null,
    recent: rides.filter((r) => !ACTIVE.includes(r.status)),
    driverStatus: d?.status ?? null,
  }
}

/** Approved drivers who are online with a fresh position. Reusable (e.g. deliveries). */
export async function onlineDrivers(q: Queryable): Promise<DriverRow[]> {
  return q.query<DriverRow>(
    `SELECT * FROM ride_drivers WHERE status = 'approved' AND online AND lat IS NOT NULL AND located_at > $1`,
    [new Date(Date.now() - FRESH_MS)],
  )
}

/** Online approved drivers within `radiusKm` of a point, nearest first (with the straight-line distance). Reusable. */
export async function nearbyDrivers(q: Queryable, at: RidePoint, radiusKm: number, exceptUserId?: string): Promise<{ driver: DriverRow; km: number }[]> {
  return (await onlineDrivers(q))
    .filter((d) => d.user_id !== exceptUserId)
    .map((driver) => ({ driver, km: distanceKm(at, { lat: Number(driver.lat), lng: Number(driver.lng) }) }))
    .filter((x) => x.km <= radiusKm)
    .sort((a, b) => a.km - b.km)
}

/** Holds money from a wallet outside the wallets (escrow) under a ledger kind; returns the transaction id. Reusable. */
export async function holdFunds(ctx: Ctx, q: Queryable, out: Outbox, kind: 'ride', fromUserId: string, cents: number, label: string): Promise<string> {
  const held = await ctx.ledger.transfer(q, { kind, fromUserId, toUserId: null, amountCents: cents, label })
  for (const [uid, c] of held.balances) out.balance(uid, c)
  return held.tx.id
}

/** Pays held money out to a wallet (payout to a driver, or a refund). Reusable. */
export async function releaseFunds(ctx: Ctx, q: Queryable, out: Outbox, kind: 'ride_payout' | 'ride_refund', toUserId: string, cents: number, label: string) {
  if (cents <= 0) return
  const r = await ctx.ledger.transfer(q, { kind, fromUserId: null, toUserId, amountCents: cents, label })
  for (const [uid, c] of r.balances) out.balance(uid, c)
}

export async function quoteRide(ctx: Ctx, pickup: RidePoint, drop: RidePoint): Promise<RideQuote> {
  const s = await getRideSettings(ctx.db)
  const km = round2(distanceKm(pickup, drop) * ROAD_FACTOR)
  const near = (await nearbyDrivers(ctx.db, pickup, s.radiusKm)).map((x) => x.driver)
  return {
    distanceKm: km, suggestedFare: suggestedFare(s, km), minFare: minFareAt(s), night: isNight(s),
    // Rounded to about 100 m: passengers see that cars are near, not exactly where a driver is.
    drivers: near.map((d) => ({ lat: Math.round(Number(d.lat) * 1000) / 1000, lng: Math.round(Number(d.lng) * 1000) / 1000 })),
  }
}

function checkPlace(p: RidePlace, what: string) {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) throw validation(`Choose the ${what} again`)
}

export async function requestRide(ctx: Ctx, me: UserRow, b: RideRequestBody): Promise<Ride> {
  const [dup] = await ctx.db.query<{ id: string }>('SELECT id FROM rides WHERE passenger_id = $1 AND client_id = $2', [me.id, b.clientId])
  if (dup) return rideFor(ctx, me, dup.id)
  await expireDue(ctx)
  const s = await getRideSettings(ctx.db)
  if (!s.enabled) throw new AppError('VALIDATION', 'Rides aren’t available right now')
  checkPlace(b.pickup, 'pickup')
  checkPlace(b.drop, 'drop-off')
  const straight = distanceKm(b.pickup, b.drop)
  if (straight < 0.1) throw validation('The pickup and drop-off are the same place')
  if (straight > 400) throw validation('That trip is too long for Rides')
  const fareCents = paymentCents(b.fare, 'fare')
  const min = minFareAt(s)
  // Below the minimum, the request isn't sent (BRS §5): the passenger is asked to offer at least the minimum.
  if (fareCents < Math.round(min * 100)) throw validation(`The minimum fare ${isNight(s) ? 'at night' : 'by day'} is ${formatM(Math.round(min * 100))}. Offer at least that`)
  const [open] = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE passenger_id = $1 AND status = ANY($2) LIMIT 1`, [me.id, ACTIVE])
  if (open) throw conflict('You already have a ride on the way. Finish or cancel it first')
  await checkPin(ctx.db, me, b.pin)

  const id = await ctx.tx(async (q, out) => {
    const rideId = newId()
    const [{ reference }] = await q.query<{ reference: string }>(`SELECT 'RD-' || lpad(nextval('ride_seq')::text, 6, '0') AS reference`)
    const commission = Math.round((fareCents * s.commissionPercent) / 100)
    await q.query(
      `INSERT INTO rides (id, reference, client_id, passenger_id, status, pickup_name, pickup_lat, pickup_lng, drop_name, drop_lat, drop_lng,
         distance_km, fare_cents, night, commission_percent, commission_cents, code, expires_at)
       VALUES ($1, $2, $3, $4, 'requested', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now() + make_interval(mins => $17))`,
      [rideId, reference, b.clientId, me.id, b.pickup.name.trim().slice(0, 120) || 'Pickup', b.pickup.lat, b.pickup.lng,
        b.drop.name.trim().slice(0, 120) || 'Drop-off', b.drop.lat, b.drop.lng, round2(straight * ROAD_FACTOR), fareCents, isNight(s),
        s.commissionPercent, commission, randomDigits(4), s.offerMinutes],
    )
    const heldTx = await holdFunds(ctx, q, out, 'ride', me.id, fareCents,
      `Ride ${reference} · ${b.pickup.name.trim() || 'Pickup'} → ${b.drop.name.trim() || 'Drop-off'} (held until the trip ends)`)
    await q.query('UPDATE rides SET held_tx = $2 WHERE id = $1', [rideId, heldTx])
    // Nearby online drivers get a push; they also see it in their list (polled).
    const near = await nearbyDrivers(q, b.pickup, s.radiusKm, me.id)
    out.notify({
      userIds: near.map((x) => x.driver.user_id), category: 'requests', title: 'New ride request',
      body: `${b.pickup.name.trim() || 'Pickup'} → ${b.drop.name.trim() || 'Drop-off'} · ${formatM(fareCents)}`, data: { url: '/rides/driver' }, channels: ['push'],
    })
    return rideId
  })
  return rideFor(ctx, me, id)
}

/** Gives the held fare back to the passenger. */
async function refund(ctx: Ctx, q: Queryable, out: Outbox, r: RideRow, why: string) {
  await releaseFunds(ctx, q, out, 'ride_refund', r.passenger_id, Number(r.fare_cents), `Ride ${r.reference} · ${why}`)
}

/** Passenger raises the fare on a request nobody has taken yet: the extra is held too, and it goes out again. */
export async function raiseFare(ctx: Ctx, me: UserRow, id: string, fare: number, pin: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  const newCents = paymentCents(fare, 'fare')
  await checkPin(ctx.db, me, pin)
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.passenger_id !== me.id) throw notFound('Ride not found')
    if (r.status !== 'requested') throw conflict(r.status === 'expired' ? 'This request has expired. Request a new ride' : 'A driver has already accepted this ride')
    const extra = newCents - Number(r.fare_cents)
    if (extra <= 0) throw validation(`Offer more than ${formatM(Number(r.fare_cents))}`)
    await holdFunds(ctx, q, out, 'ride', me.id, extra, `Ride ${r.reference} · higher fare (held until the trip ends)`)
    await q.query(
      `UPDATE rides SET fare_cents = $2, commission_cents = $3, expires_at = now() + make_interval(mins => $4), updated_at = now() WHERE id = $1`,
      [id, newCents, Math.round((newCents * Number(r.commission_percent)) / 100), s.offerMinutes],
    )
    // Drivers who turned it down may want it at the new fare.
    await q.query('DELETE FROM ride_declines WHERE ride_id = $1', [id])
  })
  return rideFor(ctx, me, id)
}

export async function cancelRide(ctx: Ctx, me: UserRow, id: string, reason?: string): Promise<Ride> {
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    const why = reason?.trim().slice(0, 200) || null
    if (r.passenger_id === me.id) {
      if (!['requested', 'accepted', 'arrived'].includes(r.status)) throw conflict(r.status === 'in_trip' ? 'The trip has started. It can’t be cancelled now' : `This ride is ${r.status}`)
      await refund(ctx, q, out, r, 'cancelled: fare back')
      await q.query(`UPDATE rides SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'passenger', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, why])
      if (r.driver_id) out.notify({ userIds: [r.driver_id], category: 'requests', title: 'Ride cancelled', body: `The passenger cancelled ${r.reference}.`, data: { url: '/rides/driver' } })
      return
    }
    if (r.driver_id === me.id) {
      // A driver who can't make it: the request goes back out to other drivers (the fare stays held).
      if (!['accepted', 'arrived'].includes(r.status)) throw conflict(`This ride is ${r.status}`)
      const s = await getRideSettings(q)
      await q.query(
        `UPDATE rides SET status = 'requested', driver_id = NULL, accepted_at = NULL, arrived_at = NULL, expires_at = now() + make_interval(mins => $2), updated_at = now() WHERE id = $1`,
        [id, s.offerMinutes],
      )
      await q.query('INSERT INTO ride_declines (ride_id, driver_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, me.id])
      out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'Finding another driver', body: `Your driver can’t make it${why ? ` (${why})` : ''}. We’re asking other drivers near you.`, data: rideUrl(id) })
      return
    }
    throw notFound('Ride not found')
  })
  return rideFor(ctx, me, id)
}

export async function rateRide(ctx: Ctx, me: UserRow, id: string, stars: number, comment?: string): Promise<Ride> {
  const r = await rideRow(ctx.db, id)
  if (r.status !== 'completed') throw conflict('You can rate a ride when it’s complete')
  const text = comment?.trim().slice(0, 300) || null
  if (r.passenger_id === me.id) {
    if (r.driver_stars != null) throw conflict('You already rated this ride')
    await ctx.db.query('UPDATE rides SET driver_stars = $2, driver_comment = $3, updated_at = now() WHERE id = $1', [id, stars, text])
  } else if (r.driver_id === me.id) {
    if (r.passenger_stars != null) throw conflict('You already rated this ride')
    await ctx.db.query('UPDATE rides SET passenger_stars = $2, passenger_comment = $3, updated_at = now() WHERE id = $1', [id, stars, text])
  } else throw notFound('Ride not found')
  return rideFor(ctx, me, id)
}

export async function reportRide(ctx: Ctx, me: UserRow, id: string, reason: RideReportReason, detail?: string): Promise<{ ok: true }> {
  const r = await rideRow(ctx.db, id)
  const role = r.passenger_id === me.id ? 'passenger' : r.driver_id === me.id ? 'driver' : null
  if (!role) throw notFound('Ride not found')
  await ctx.db.query(
    'INSERT INTO ride_reports (id, ride_id, reporter_id, reporter_role, reason, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [newId(), id, me.id, role, reason, detail?.trim().slice(0, 1000) || null],
  )
  return { ok: true }
}

// ---------- drivers ----------

async function toDriver(q: Queryable, d: DriverRow): Promise<RideDriver> {
  const st = (await ratings(q, [d.user_id], 'driver')).get(d.user_id)
  const out: RideDriver = {
    status: d.status, online: d.online && d.status === 'approved', licenceNumber: d.licence_number, vehicle: vehicleOf(d),
    rating: st?.rating ?? null, trips: st?.trips ?? 0, createdAt: iso(d.created_at),
  }
  if (d.note) out.note = d.note
  return out
}

export async function registerDriver(q: Queryable, me: UserRow, b: RideDriverBody): Promise<RideDriver> {
  if (me.kind !== 'person') throw forbidden('Only personal wallets can drive')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.dateOfBirth) || Number.isNaN(Date.parse(b.dateOfBirth))) throw validation('Enter your date of birth')
  // BRS §6b: drivers must be 21 or older.
  if (ageOn(b.dateOfBirth) < 21) throw validation('Drivers must be 21 or older')
  const year = new Date().getUTCFullYear()
  if (b.vehicle.year < 1980 || b.vehicle.year > year + 1) throw validation('Enter the vehicle’s year')
  await requireOwnUploads(q, me.id, [{ label: 'Driver’s licence', uploadId: b.licenceUploadId }, { label: 'Vehicle disc', uploadId: b.discUploadId }])
  const existing = await driverRow(q, me.id)
  if (existing && (existing.status === 'approved' || existing.status === 'suspended')) throw conflict(existing.status === 'approved' ? 'You’re already an approved driver' : 'Your driver account is suspended. Contact EcoCash')
  const plate = b.vehicle.plate.trim().toUpperCase()
  await q.query(
    `INSERT INTO ride_drivers (user_id, status, date_of_birth, licence_number, vehicle_make, vehicle_model, vehicle_colour, vehicle_plate, vehicle_year, licence_upload, disc_upload)
     VALUES ($1, 'pending', $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (user_id) DO UPDATE SET status = 'pending', date_of_birth = $2, licence_number = $3, vehicle_make = $4, vehicle_model = $5,
       vehicle_colour = $6, vehicle_plate = $7, vehicle_year = $8, licence_upload = $9, disc_upload = $10, note = NULL, decided_at = NULL, updated_at = now()`,
    [me.id, b.dateOfBirth, b.licenceNumber.trim(), b.vehicle.make.trim(), b.vehicle.model.trim(), b.vehicle.colour.trim(), plate, b.vehicle.year, b.licenceUploadId, b.discUploadId],
  )
  await markUsed(q, [b.licenceUploadId, b.discUploadId])
  return toDriver(q, (await driverRow(q, me.id))!)
}

async function requireApproved(q: Queryable, me: UserRow): Promise<DriverRow> {
  const d = await driverRow(q, me.id)
  if (!d) throw forbidden('Register as a driver first')
  if (d.status !== 'approved') throw forbidden(d.status === 'pending' ? 'EcoCash is still checking your documents' : d.status === 'suspended' ? 'Your driver account is suspended' : 'Your driver application was not approved')
  return d
}

async function earnings(q: Queryable, userId: string): Promise<RideEarnings> {
  // Lesotho midnight, start of the week (Monday) and month, as UTC instants.
  const now = new Date(Date.now() + 2 * 3_600_000)
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 2 * 3_600_000
  const week = day - ((now.getUTCDay() + 6) % 7) * 86_400_000
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 2 * 3_600_000
  const [r] = await q.query<Record<string, string | number | null>>(
    `SELECT
       sum(fare_cents - commission_cents) FILTER (WHERE completed_at >= $2) AS today, count(*) FILTER (WHERE completed_at >= $2) AS trips_today,
       sum(fare_cents - commission_cents) FILTER (WHERE completed_at >= $3) AS week, count(*) FILTER (WHERE completed_at >= $3) AS trips_week,
       sum(fare_cents - commission_cents) FILTER (WHERE completed_at >= $4) AS month, count(*) FILTER (WHERE completed_at >= $4) AS trips_month
     FROM rides WHERE driver_id = $1 AND status = 'completed' AND completed_at >= $5`,
    [userId, new Date(day), new Date(week), new Date(month), new Date(Math.min(week, month))],
  )
  return {
    today: fromCents(Number(r?.today ?? 0)), week: fromCents(Number(r?.week ?? 0)), month: fromCents(Number(r?.month ?? 0)),
    tripsToday: Number(r?.trips_today ?? 0), tripsWeek: Number(r?.trips_week ?? 0), tripsMonth: Number(r?.trips_month ?? 0),
  }
}

export async function driverHome(ctx: Ctx, me: UserRow): Promise<RideDriverHome> {
  await expireDue(ctx)
  const s = await getRideSettings(ctx.db)
  const d = await driverRow(ctx.db, me.id)
  const rows = d ? await ctx.db.query<RideRow>('SELECT * FROM rides WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 20', [me.id]) : []
  const rides = await toRides(ctx.db, rows, me.id)
  return {
    driver: d ? await toDriver(ctx.db, d) : null,
    earnings: d ? await earnings(ctx.db, me.id) : { today: 0, week: 0, month: 0, tripsToday: 0, tripsWeek: 0, tripsMonth: 0 },
    current: rides.find((r) => ACTIVE.includes(r.status)) ?? null,
    recent: rides.filter((r) => !ACTIVE.includes(r.status)),
    commissionPercent: s.commissionPercent,
  }
}

export async function setOnline(q: Queryable, me: UserRow, online: boolean, at?: RidePoint): Promise<RideDriver> {
  await requireApproved(q, me)
  if (at) checkPlace({ ...at, name: '' }, 'location')
  await q.query(
    `UPDATE ride_drivers SET online = $2, lat = COALESCE($3, lat), lng = COALESCE($4, lng), located_at = CASE WHEN $3::float8 IS NULL THEN located_at ELSE now() END, updated_at = now() WHERE user_id = $1`,
    [me.id, online, at?.lat ?? null, at?.lng ?? null],
  )
  return toDriver(q, (await driverRow(q, me.id))!)
}

export async function updateLocation(q: Queryable, me: UserRow, at: RidePoint): Promise<{ ok: true }> {
  await requireApproved(q, me)
  checkPlace({ ...at, name: '' }, 'location')
  await q.query('UPDATE ride_drivers SET lat = $2, lng = $3, located_at = now() WHERE user_id = $1', [me.id, at.lat, at.lng])
  return { ok: true }
}

/** Open requests an online driver can take: near their position, not turned down, while they have no other ride. */
export async function driverOffers(ctx: Ctx, me: UserRow): Promise<RideOffer[]> {
  await expireDue(ctx)
  const d = await requireApproved(ctx.db, me)
  if (!d.online || d.lat == null || d.lng == null) return []
  const [busy] = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE driver_id = $1 AND status = ANY($2) LIMIT 1`, [me.id, ['accepted', 'arrived', 'in_trip']])
  if (busy) return []
  const s = await getRideSettings(ctx.db)
  const here = { lat: Number(d.lat), lng: Number(d.lng) }
  const rows = await ctx.db.query<RideRow>(
    `SELECT * FROM rides r WHERE status = 'requested' AND expires_at > now() AND passenger_id <> $1
       AND NOT EXISTS (SELECT 1 FROM ride_declines x WHERE x.ride_id = r.id AND x.driver_id = $1)
     ORDER BY created_at LIMIT 50`,
    [me.id],
  )
  const near = rows.map((r) => ({ r, km: distanceKm(here, pickupOf(r)) })).filter((x) => x.km <= s.radiusKm).sort((a, b) => a.km - b.km)
  const users = await getUsers(ctx.db, near.map((x) => x.r.passenger_id))
  const stars = await ratings(ctx.db, near.map((x) => x.r.passenger_id), 'passenger')
  return near.map(({ r, km }) => ({
    id: r.id, reference: r.reference, pickup: pickupOf(r), drop: dropOf(r), distanceKm: Number(r.distance_km), toPickupKm: round2(km * ROAD_FACTOR),
    fare: fromCents(Number(r.fare_cents)), payout: fromCents(payoutCents(r)), expiresAt: iso(r.expires_at),
    passenger: { name: firstName(users.get(r.passenger_id)?.name ?? 'Passenger'), rating: stars.get(r.passenger_id)?.rating ?? null },
  }))
}

export async function declineRide(q: Queryable, me: UserRow, id: string): Promise<{ ok: true }> {
  await requireApproved(q, me)
  await rideRow(q, id)
  await q.query('INSERT INTO ride_declines (ride_id, driver_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, me.id])
  return { ok: true }
}

export async function acceptRide(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  await expireDue(ctx)
  await ctx.tx(async (q, out) => {
    const d = await requireApproved(q, me)
    if (!d.online) throw conflict('Go online to take rides')
    const [busy] = await q.query<{ id: string }>(`SELECT id FROM rides WHERE driver_id = $1 AND status = ANY($2) LIMIT 1`, [me.id, ['accepted', 'arrived', 'in_trip']])
    if (busy) throw conflict('Finish your current ride first')
    // A courier carrying (or about to collect) a food order can't take a ride until it's delivered.
    const [delivering] = await q.query<{ id: string }>(`SELECT id FROM food_orders WHERE courier_id = $1 AND status IN ('accepted', 'preparing', 'ready', 'picked_up') LIMIT 1`, [me.id])
    if (delivering) throw conflict('Deliver your food order first')
    // Atomic: the first driver to accept wins; everyone else gets "taken".
    const [r] = await q.query<RideRow>(
      `UPDATE rides SET driver_id = $2, status = 'accepted', accepted_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'requested' AND expires_at > now() AND passenger_id <> $2 RETURNING *`,
      [id, me.id],
    )
    if (!r) {
      const cur = await rideRow(q, id)
      throw conflict(cur.status === 'requested' ? 'This request has expired' : 'Another driver already took this ride')
    }
    out.notify({
      userIds: [r.passenger_id], category: 'requests', title: 'Driver on the way',
      body: `${me.name} is coming in a ${d.vehicle_colour} ${d.vehicle_make} ${d.vehicle_model} (${d.vehicle_plate}). Your ride code is ${r.code}.`, data: rideUrl(id),
    })
  })
  return rideFor(ctx, me, id)
}

async function driverRide(q: Queryable, me: UserRow, id: string): Promise<RideRow> {
  const r = await rideRow(q, id, true)
  if (r.driver_id !== me.id) throw notFound('Ride not found')
  return r
}

export async function arrived(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  await ctx.tx(async (q, out) => {
    const r = await driverRide(q, me, id)
    if (r.status !== 'accepted') throw conflict(`This ride is ${r.status}`)
    await q.query(`UPDATE rides SET status = 'arrived', arrived_at = now(), updated_at = now() WHERE id = $1`, [id])
    out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'Your driver is here', body: `Meet your driver at ${r.pickup_name}. Give them your ride code ${r.code}.`, data: rideUrl(id) })
  })
  return rideFor(ctx, me, id)
}

/** The driver enters the passenger's 4-digit code to start the trip (confirms it's the right passenger). */
export async function startTrip(ctx: Ctx, me: UserRow, id: string, code: string): Promise<Ride> {
  const wrong = await ctx.tx(async (q) => {
    const r = await driverRide(q, me, id)
    if (!['accepted', 'arrived'].includes(r.status)) throw conflict(`This ride is ${r.status}`)
    if (r.code_attempts >= 5) throw conflict('Too many wrong codes. Ask the passenger to cancel and request again')
    if (code.trim() !== r.code) return true
    await q.query(`UPDATE rides SET status = 'in_trip', started_at = now(), arrived_at = COALESCE(arrived_at, now()), updated_at = now() WHERE id = $1`, [id])
    return false
  })
  if (wrong) {
    await ctx.db.query('UPDATE rides SET code_attempts = code_attempts + 1 WHERE id = $1', [id])
    throw validation('That isn’t the passenger’s ride code')
  }
  return rideFor(ctx, me, id)
}

export async function completeTrip(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  await ctx.tx(async (q, out) => {
    const r = await driverRide(q, me, id)
    if (r.status !== 'in_trip') throw conflict(r.status === 'completed' ? 'This trip is already complete' : 'Start the trip with the passenger’s code first')
    const payout = payoutCents(r)
    await releaseFunds(ctx, q, out, 'ride_payout', me.id, payout,
      `Ride ${r.reference} · ${r.pickup_name} → ${r.drop_name} (fare ${formatM(Number(r.fare_cents))} less ${Number(r.commission_percent)}% commission)`)
    await q.query(`UPDATE rides SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1`, [id])
    out.notify({ userIds: [r.passenger_id], category: 'money', title: 'Trip complete', body: `You paid ${formatM(Number(r.fare_cents))} for ${r.reference} (${r.pickup_name} → ${r.drop_name}). Rate your driver.`, data: rideUrl(id) })
    out.notify({ userIds: [me.id], category: 'money', title: 'Fare received', body: `${formatM(payout)} for ${r.reference} is in your EcoCash wallet.`, data: rideUrl(id), channels: ['push'] })
  })
  return rideFor(ctx, me, id)
}

// ---------- expiry ----------

/** Requests no driver accepted in time: the fare goes back to the passenger. */
export async function expireDue(ctx: Ctx): Promise<number> {
  const due = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE status = 'requested' AND expires_at <= now() ORDER BY expires_at LIMIT 200`)
  let n = 0
  for (const { id } of due) {
    try {
      await ctx.tx(async (q, out) => {
        const r = await rideRow(q, id, true)
        if (r.status !== 'requested' || new Date(r.expires_at).getTime() > Date.now()) return
        await refund(ctx, q, out, r, 'no driver accepted: fare back')
        await q.query(`UPDATE rides SET status = 'expired', updated_at = now() WHERE id = $1`, [id])
        out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'No driver yet', body: `No driver took ${r.reference}. ${formatM(Number(r.fare_cents))} is back in your wallet. Try again, maybe with a higher fare.`, data: rideUrl(id) })
        n++
      })
    } catch (err) {
      ctx.log.warn({ err: (err as Error).message, ride: id }, 'ride expiry failed')
    }
  }
  return n
}

export function createRideSweeper(ctx: Ctx, everyMs = 30_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => expireDue(ctx).catch((err) => { ctx.log.warn({ err: (err as Error).message }, 'ride sweep failed'); return 0 })
  return {
    run,
    start() {
      if (timer) return
      timer = setInterval(() => void run(), everyMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}

// ---------- demo ----------

/** A demo driver (Thabo, approved, online near Ha Abia) so the flow can be tried locally. Seeded databases only. */
export async function ensureDemoDriver(q: Queryable) {
  const [u] = await q.query<{ id: string }>(`SELECT id FROM users WHERE msisdn = '+26662555010' AND kind = 'person'`)
  if (!u) return
  await q.query(
    `INSERT INTO ride_drivers (user_id, status, date_of_birth, licence_number, vehicle_make, vehicle_model, vehicle_colour, vehicle_plate, vehicle_year, online, lat, lng, located_at, decided_at)
     VALUES ($1, 'approved', '1990-04-12', 'LS-DL-204518', 'Toyota', 'Corolla', 'Silver', 'A 1234 B', 2016, false, -29.3290, 27.4900, now(), now())
     ON CONFLICT (user_id) DO NOTHING`,
    [u.id],
  )
}

// ---------- portal ----------

async function toAdminDrivers(q: Queryable, rows: DriverRow[]): Promise<AdminRideDriver[]> {
  const users = await getUsers(q, rows.map((d) => d.user_id))
  const st = await ratings(q, rows.map((d) => d.user_id), 'driver')
  return rows.map((d) => {
    const u = users.get(d.user_id)
    const birth = dob(d.date_of_birth)
    const out: AdminRideDriver = {
      userId: d.user_id, name: u?.name ?? '', msisdn: u?.msisdn ?? '', dateOfBirth: birth, age: ageOn(birth),
      status: d.status, online: d.online && d.status === 'approved', licenceNumber: d.licence_number, vehicle: vehicleOf(d),
      rating: st.get(d.user_id)?.rating ?? null, trips: st.get(d.user_id)?.trips ?? 0, createdAt: iso(d.created_at),
      hasLicencePhoto: !!d.licence_upload, hasDiscPhoto: !!d.disc_upload,
    }
    if (d.note) out.note = d.note
    if (d.lat != null && d.lng != null && d.located_at) out.located = { lat: Number(d.lat), lng: Number(d.lng), at: iso(d.located_at) }
    return out
  })
}

export async function adminDrivers(q: Queryable, status: RideDriverStatus | null): Promise<{ items: AdminRideDriver[]; counts: Record<string, number> }> {
  const rows = await q.query<DriverRow>(
    `SELECT * FROM ride_drivers WHERE ($1::text IS NULL OR status = $1) ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 500`,
    [status],
  )
  const counts = await q.query<{ status: string; n: string | number }>('SELECT status, count(*) AS n FROM ride_drivers GROUP BY status')
  return { items: await toAdminDrivers(q, rows), counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) }
}

export async function decideDriver(ctx: Ctx, userId: string, status: 'approved' | 'rejected' | 'suspended', note?: string): Promise<AdminRideDriver> {
  const why = note?.trim() || null
  if (status !== 'approved' && !why) throw validation('Say why, so the driver knows')
  await ctx.tx(async (q, out) => {
    const d = await driverRow(q, userId)
    if (!d) throw notFound('Driver not found')
    await q.query(
      `UPDATE ride_drivers SET status = $2, note = $3, online = CASE WHEN $2 = 'approved' THEN online ELSE false END, decided_at = now(), updated_at = now() WHERE user_id = $1`,
      [userId, status, status === 'approved' ? null : why],
    )
    const text = status === 'approved' ? 'You’re approved to drive with EcoCash Rides. Open Rides › Driver and go online to take trips.'
      : status === 'rejected' ? `Your driver application wasn’t approved: ${why}`
        : `Your driver account is suspended: ${why}`
    out.notify({ userIds: [userId], category: 'requests', title: status === 'approved' ? 'Driver approved' : status === 'rejected' ? 'Driver application' : 'Driver account suspended', body: text, data: { url: '/rides/driver' } })
  })
  return (await toAdminDrivers(ctx.db, [(await driverRow(ctx.db, userId))!]))[0]
}

export async function driverFile(q: Queryable, userId: string, which: 'licence' | 'disc'): Promise<string | null> {
  const d = await driverRow(q, userId)
  return (which === 'licence' ? d?.licence_upload : d?.disc_upload) ?? null
}

export async function adminRides(q: Queryable, status: RideStatus | null, page: number, pageSize: number): Promise<Page<AdminRide> & { counts: Record<string, number> }> {
  const [{ n }] = await q.query<{ n: string | number }>('SELECT count(*) AS n FROM rides WHERE ($1::text IS NULL OR status = $1)', [status])
  const rows = await q.query<RideRow>(
    'SELECT * FROM rides WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT $2 OFFSET $3',
    [status, pageSize, (page - 1) * pageSize],
  )
  const users = await getUsers(q, rows.flatMap((r) => [r.passenger_id, r.driver_id]).filter((x): x is string => !!x))
  const counts = await q.query<{ status: string; n: string | number }>('SELECT status, count(*) AS n FROM rides GROUP BY status')
  return {
    items: rows.map((r) => {
      const a: AdminRide = {
        id: r.id, reference: r.reference, status: r.status, passengerName: users.get(r.passenger_id)?.name ?? '',
        pickup: pickupOf(r), drop: dropOf(r), distanceKm: Number(r.distance_km), fare: fromCents(Number(r.fare_cents)),
        commission: r.status === 'completed' ? fromCents(Number(r.commission_cents)) : 0, night: r.night, createdAt: iso(r.created_at),
      }
      if (r.driver_id) a.driverName = users.get(r.driver_id)?.name ?? ''
      if (r.completed_at) a.completedAt = iso(r.completed_at)
      if (r.cancelled_by) a.cancelledBy = r.cancelled_by
      if (r.cancel_reason) a.cancelReason = r.cancel_reason
      if (r.driver_stars != null) a.driverStars = r.driver_stars
      if (r.passenger_stars != null) a.passengerStars = r.passenger_stars
      return a
    }),
    total: Number(n), page, pageSize, counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
  }
}

/** Admin cancels an open ride (e.g. after a complaint): the held fare goes back to the passenger. */
export async function adminCancelRide(ctx: Ctx, id: string, reason: string): Promise<void> {
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (!ACTIVE.includes(r.status)) throw conflict(`This ride is ${r.status}`)
    await refund(ctx, q, out, r, 'cancelled by EcoCash: fare back')
    await q.query(`UPDATE rides SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, reason])
    out.notify({ userIds: [r.passenger_id, ...(r.driver_id ? [r.driver_id] : [])], category: 'requests', title: 'Ride cancelled', body: `EcoCash cancelled ${r.reference}: ${reason}. The fare went back to the passenger.`, data: rideUrl(id) })
  })
}

export async function adminReports(q: Queryable, status: 'open' | 'closed' | null): Promise<AdminRideReport[]> {
  const rows = await q.query<{ id: string; ride_id: string; reference: string; reporter_id: string; reporter_role: 'passenger' | 'driver'; reason: RideReportReason; detail: string | null; status: 'open' | 'closed'; resolution: string | null; created_at: Date }>(
    `SELECT x.*, r.reference FROM ride_reports x JOIN rides r ON r.id = x.ride_id WHERE ($1::text IS NULL OR x.status = $1) ORDER BY x.created_at DESC LIMIT 200`,
    [status],
  )
  const users = await getUsers(q, rows.map((r) => r.reporter_id))
  return rows.map((r) => {
    const a: AdminRideReport = {
      id: r.id, rideId: r.ride_id, rideReference: r.reference, reporterName: users.get(r.reporter_id)?.name ?? '', reporterRole: r.reporter_role,
      reason: r.reason, status: r.status, createdAt: iso(r.created_at),
    }
    if (r.detail) a.detail = r.detail
    if (r.resolution) a.resolution = r.resolution
    return a
  })
}

export async function closeReport(q: Queryable, id: string, resolution: string): Promise<void> {
  const r = await q.query<{ id: string }>(`UPDATE ride_reports SET status = 'closed', resolution = $2, closed_at = now() WHERE id = $1 RETURNING id`, [id, resolution])
  if (!r.length) throw notFound('Report not found')
}

/** The nearest named place within 1.5 km, else rounded coordinates: for "top routes". */
function areaName(s: RideSettings, p: RidePoint): string {
  let best: { name: string; km: number } | null = null
  for (const place of s.places) {
    const km = distanceKm(p, place)
    if (km <= 1.5 && (!best || km < best.km)) best = { name: place.name, km }
  }
  return best?.name ?? `${p.lat.toFixed(2)}, ${p.lng.toFixed(2)}`
}

export async function rideSummary(q: Queryable): Promise<RideSummary> {
  const s = await getRideSettings(q)
  const now = new Date(Date.now() + 2 * 3_600_000)
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 2 * 3_600_000)
  const week = new Date(day.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000)
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 2 * 3_600_000)
  const [k] = await q.query<Record<string, string | number | null>>(
    `SELECT
       count(*) FILTER (WHERE status = 'completed' AND completed_at >= $1) AS today,
       count(*) FILTER (WHERE status = 'completed' AND completed_at >= $2) AS week,
       count(*) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS month,
       sum(fare_cents) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS fare_month,
       sum(commission_cents) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS commission_month,
       count(*) FILTER (WHERE status = 'requested' AND expires_at > now()) AS open,
       count(*) FILTER (WHERE status IN ('accepted', 'arrived', 'in_trip')) AS active
     FROM rides`,
    [day, week, month],
  )
  const [dr] = await q.query<Record<string, string | number>>(
    `SELECT count(*) FILTER (WHERE status = 'approved') AS approved, count(*) FILTER (WHERE status = 'pending') AS pending,
       count(*) FILTER (WHERE status = 'approved' AND online AND located_at > $1) AS online FROM ride_drivers`,
    [new Date(Date.now() - FRESH_MS)],
  )
  const [rep] = await q.query<{ n: string | number }>(`SELECT count(*) AS n FROM ride_reports WHERE status = 'open'`)
  const done = await q.query<{ pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number; fare_cents: string | number }>(
    `SELECT pickup_lat, pickup_lng, drop_lat, drop_lng, fare_cents FROM rides WHERE status = 'completed' AND completed_at >= $1 LIMIT 5000`,
    [new Date(Date.now() - 90 * 86_400_000)],
  )
  const routes = new Map<string, { from: string; to: string; trips: number; cents: number }>()
  for (const r of done) {
    const from = areaName(s, { lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) })
    const to = areaName(s, { lat: Number(r.drop_lat), lng: Number(r.drop_lng) })
    const key = `${from}→${to}`
    const cur = routes.get(key) ?? { from, to, trips: 0, cents: 0 }
    cur.trips++
    cur.cents += Number(r.fare_cents)
    routes.set(key, cur)
  }
  return {
    tripsToday: Number(k.today ?? 0), tripsWeek: Number(k.week ?? 0), tripsMonth: Number(k.month ?? 0),
    fareMonth: fromCents(Number(k.fare_month ?? 0)), commissionMonth: fromCents(Number(k.commission_month ?? 0)),
    onlineDrivers: Number(dr.online ?? 0), approvedDrivers: Number(dr.approved ?? 0), pendingDrivers: Number(dr.pending ?? 0),
    openRequests: Number(k.open ?? 0), activeTrips: Number(k.active ?? 0), openReports: Number(rep.n ?? 0),
    topRoutes: [...routes.values()].sort((a, b) => b.trips - a.trips).slice(0, 10).map((r) => ({ from: r.from, to: r.to, trips: r.trips, fares: fromCents(r.cents) })),
  }
}
