// Rides: ride hailing that works like the big ride apps (ETL BRS "Ride Hailing Application" v1.1, reworked).
//
// Booking: pickup, drop-off (and up to two extra stops), a ride type (Express, Comfort, XL, Women drivers), then either
//   - fixed: EcoCash's upfront price ((base + km + minutes) × busy-time multiplier, never below the minimums). The
//     request goes to the nearest suitable driver, who has `acceptSeconds` (15) to accept; then the next one. After
//     `roundsBeforeWiden` drivers, the search widens (up to maxRadiusKm). Or
//   - offer: the passenger's own fare (not below the minimum), shown to every suitable driver nearby (the v1 flow).
// Payment happens AT THE END of the trip; nothing is taken at booking:
//   - wallet_auto: the passenger confirms with the PIN at booking (consent; the balance is checked). When the driver
//     ends the trip the total is taken from the wallet and the driver is paid (less ETL's commission).
//   - wallet_pin: the passenger confirms with the PIN on their phone when the trip ends (payAtEndMinutes to do it).
//   - cash: the driver collects; ETL's commission is taken from the driver's wallet, or added to what they owe (over
//     driverDebtLimit they can't go online, for rides or deliveries, until they pay it).
// Short of money at the end (or no PIN in time): the driver is paid anyway, the passenger owes it (ride_debts) and
// can't book again until it's paid. Final total = upfront price (or offer) + extra stops + waiting beyond the grace.
// Tips go 100% to the driver. Late cancellation (after the grace) pays the driver a fee.
// Safety: share-trip link (no numbers), SOS (portal staff + the passenger's trusted contact), and trip watch alerts
// (car far off the straight route, or standing still too long). Passenger and driver message each other in the ride,
// never seeing each other's number.
//
// Commission is a portal setting, 5% by default: the BRS says 15% in §4 and 5% in §5–7, so ETL must confirm.
// v1 rides (fare held at booking) are marked `prepaid` and settle the old way.
import type {
  AdminRide, AdminRideAlert, AdminRideDebt, AdminRideDriver, AdminRideReport, Page, Ride, RideDebt, RideDriver, RideDriverBody, RideDriverCard,
  RideDriverHome, RideDriverStatus, RideEarnings, RideHome, RideMessage, RideOffer, RidePayMethod, RidePayMethodBody, RidePaymentStatus,
  RidePayRequestInfo, RidePayRequestStatus, RidePayRequestView, RidePlace, RidePoint,
  RidePricing, RideQuote, RideReportReason, RideRequestBody, RideSettings, RideShareView, RideStatus, RideSummary, RideType, RideTypeSettings,
} from '../../../shared/api'
import { randomBytes } from 'node:crypto'
import { RIDE_TYPES } from '../../../shared/api'
import {
  adminDriverItems, approveDriverItems, CAR_PHOTO_KEY, carPhotoOwners, DEFAULT_DRIVER_ITEMS, driverItemUpload, neededItems,
  rejectDriverItem, remindExpiringItems, saveDriverItems, stampItemDefs,
} from './rideDriverItems'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, forbidden, notFound, validation } from '../errors'
import { newId, randomDigits } from '../lib/crypto'
import { normalizeMsisdn } from '../lib/msisdn'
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
  types: [
    { id: 'express', name: 'Express', description: 'Everyday rides at a low price', enabled: true, base: 10, perKm: 6, perMinute: 0.5, minFare: 18, seats: 4, minYear: 0 },
    { id: 'comfort', name: 'Comfort', description: 'Newer cars with more room', enabled: true, base: 15, perKm: 8, perMinute: 0.7, minFare: 30, seats: 4, minYear: 2015 },
    { id: 'xl', name: 'XL', description: 'Up to 6 passengers', enabled: true, base: 18, perKm: 9, perMinute: 0.8, minFare: 40, seats: 6, minYear: 0 },
    { id: 'women', name: 'Women drivers', description: 'A woman driver, for passengers who prefer one', enabled: true, base: 10, perKm: 6, perMinute: 0.5, minFare: 18, seats: 4, minYear: 0 },
  ],
  offerFareEnabled: true,
  busyEnabled: true,
  busyMaxMultiplier: 1.5,
  busyRules: [
    { id: 'morning', label: 'Weekday mornings', days: [1, 2, 3, 4, 5], startHour: 6, endHour: 9, multiplier: 1.2 },
    { id: 'evening', label: 'Weekday evenings', days: [1, 2, 3, 4, 5], startHour: 16, endHour: 19, multiplier: 1.2 },
    { id: 'weekend-night', label: 'Friday and Saturday nights', days: [5, 6], startHour: 21, endHour: 2, multiplier: 1.3 },
  ],
  radiusKm: 5,
  maxRadiusKm: 12,
  acceptSeconds: 15,
  roundsBeforeWiden: 3,
  offerMinutes: 5,
  waitingGraceMinutes: 5,
  waitingPerMinute: 1,
  stopFee: 5,
  maxStops: 2,
  cancelGraceMinutes: 2,
  cancelFee: 10,
  payAtEndMinutes: 10,
  driverDebtLimit: 200,
  scheduleLeadMinutes: 15,
  scheduleMaxDays: 7,
  deviationKm: 2,
  longStopMinutes: 10,
  tipMax: 100,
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
  // Off until ETL agrees (Nominatim's usage policy; heavy use needs a paid/self-hosted provider).
  geocodeEnabled: false,
  geocodeProvider: 'nominatim',
  geocodeUrl: 'https://nominatim.openstreetmap.org/search',
  driverItems: DEFAULT_DRIVER_ITEMS,
  newItemGraceDays: 7,
  expiryReminderDays: 30,
  // "Ask someone to pay": placeholders until ETL confirms.
  payerEnabled: true,
  payerMinutes: 5,
  payerCapFactor: 1.3,
}

const SETTING_KEYS = Object.keys(DEFAULT_RIDES) as (keyof RideSettings)[]

export async function getRideSettings(q: Queryable): Promise<RideSettings> {
  const stored = (await getSetting<Partial<RideSettings>>(q, 'rides')) ?? {}
  const out = { ...DEFAULT_RIDES }
  // Only known keys (v1 settings had suggestedBase/suggestedPerKm, now part of each ride type).
  for (const k of SETTING_KEYS) if (stored[k] !== undefined) (out as Record<string, unknown>)[k] = stored[k]
  // Every ride type is always there, in the standard order.
  const byId = new Map((Array.isArray(stored.types) ? stored.types : []).map((t) => [t.id, t]))
  out.types = DEFAULT_RIDES.types.map((d) => ({ ...d, ...(byId.get(d.id) ?? {}) }))
  return out
}

export async function setRideSettings(q: Queryable, s: RideSettings): Promise<RideSettings> {
  if (s.nightMinFare < s.dayMinFare) throw validation('The night minimum can’t be lower than the day minimum')
  if (s.nightStartHour === s.nightEndHour) throw validation('Night must start and end at different hours')
  const ids = s.places.map((p) => p.id)
  if (new Set(ids).size !== ids.length) throw validation('Each place needs its own id')
  const typeIds = s.types.map((t) => t.id)
  if (new Set(typeIds).size !== typeIds.length || typeIds.some((t) => !RIDE_TYPES.includes(t))) throw validation('Each ride type once')
  if (!s.types.some((t) => t.enabled)) throw validation('Keep at least one ride type on')
  if (s.maxRadiusKm < s.radiusKm) throw validation('The widest search can’t be smaller than the first one')
  if (s.busyMaxMultiplier < 1) throw validation('The busy-time cap must be 1 or more')
  if (s.payerCapFactor < 1) throw validation('The payer’s cap must be at least the upfront price (factor 1 or more)')
  if (!/^https:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/.test(s.geocodeUrl)) throw validation('The place search address must start with https://')
  s = { ...s, driverItems: stampItemDefs(s.driverItems, (await getRideSettings(q)).driverItems) }
  for (const r of s.busyRules) {
    if (r.multiplier < 1 || r.multiplier > s.busyMaxMultiplier) throw validation(`Busy time “${r.label}”: the multiplier must be between 1 and ${s.busyMaxMultiplier}`)
    if (r.startHour === r.endHour) throw validation(`Busy time “${r.label}”: start and end at different hours`)
    if (!r.days.length) throw validation(`Busy time “${r.label}”: choose at least one day`)
  }
  await setSetting(q, 'rides', s)
  return getRideSettings(q)
}

/** Lesotho is UTC+2 all year. */
const lesotho = (at: Date) => new Date(at.getTime() + 2 * 3_600_000)
const lesothoHour = (at: Date) => lesotho(at).getUTCHours()

export function isNight(s: Pick<RideSettings, 'nightStartHour' | 'nightEndHour'>, at = new Date()): boolean {
  const h = lesothoHour(at)
  return s.nightStartHour > s.nightEndHour ? h >= s.nightStartHour || h < s.nightEndHour : h >= s.nightStartHour && h < s.nightEndHour
}

/** The minimum fare at a moment: M18 by day (06:00–20:59), M50 by night (21:00–05:59), by default. */
export function minFareAt(s: Pick<RideSettings, 'dayMinFare' | 'nightMinFare' | 'nightStartHour' | 'nightEndHour'>, at = new Date()): number {
  return isNight(s, at) ? s.nightMinFare : s.dayMinFare
}

/** The busy-time multiplier at a moment (1 = normal), capped. A rule past midnight belongs to the day it started. */
export function busyMultiplier(s: Pick<RideSettings, 'busyEnabled' | 'busyMaxMultiplier' | 'busyRules'>, at = new Date()): number {
  if (!s.busyEnabled) return 1
  const local = lesotho(at)
  const day = local.getUTCDay()
  const h = local.getUTCHours()
  let m = 1
  for (const r of s.busyRules) {
    const wraps = r.startHour > r.endHour
    const inHours = wraps ? h >= r.startHour || h < r.endHour : h >= r.startHour && h < r.endHour
    const ruleDay = wraps && h < r.endHour ? (day + 6) % 7 : day
    if (inHours && r.days.includes(ruleDay)) m = Math.max(m, r.multiplier)
  }
  return Math.round(Math.min(m, Math.max(1, s.busyMaxMultiplier)) * 100) / 100
}

const typeOf = (s: RideSettings, id: string): RideTypeSettings => s.types.find((t) => t.id === id) ?? s.types[0]

/** The upfront price in cents: (base + per km + per minute) × busy multiplier, rounded up to whole Maloti, never below the minimums. */
export function upfrontPrice(s: RideSettings, t: RideTypeSettings, km: number, minutes: number, at = new Date()): { cents: number; surge: number } {
  const surge = busyMultiplier(s, at)
  const raw = Math.ceil((t.base + t.perKm * km + t.perMinute * minutes) * surge)
  return { cents: Math.round(Math.max(raw, t.minFare, minFareAt(s, at)) * 100), surge }
}

/** The lowest fare a passenger may offer for a type at a moment. */
const minOfferCents = (s: RideSettings, t: RideTypeSettings, at = new Date()) => Math.round(Math.max(t.minFare, minFareAt(s, at)) * 100)

// ---------- geometry ----------

/** Straight-line distance in km (haversine). Road distance is longer; good enough for matching and prices. */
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
/** Average speed for ETAs and trip minutes in town. */
const TOWN_KMH = 25
/** A driver's position older than this doesn't count (app closed, no signal). */
const FRESH_MS = 2 * 60_000
/** Destination mode lasts this long. */
const DESTINATION_HOURS = 3
/** Passenger and driver can still message about a lost item this long after the trip. */
const MESSAGE_AFTER_MS = 2 * 3_600_000
/** The share link shows the trip until this long after it ends. */
const SHARE_AFTER_MS = 24 * 3_600_000

/** Road km along pickup → stops → drop. */
export function routeKm(points: RidePoint[]): number {
  let km = 0
  for (let i = 1; i < points.length; i++) km += distanceKm(points[i - 1], points[i])
  return round2(km * ROAD_FACTOR)
}
const tripMinutes = (km: number) => Math.max(1, Math.round((km / TOWN_KMH) * 60))
const etaMinutes = (straightKm: number) => Math.max(1, Math.round(((straightKm * ROAD_FACTOR) / TOWN_KMH) * 60))

/** Shortest distance (km) from a point to the segment a–b (flat-earth approximation, fine for a few km). */
function segmentKm(p: RidePoint, a: RidePoint, b: RidePoint): number {
  const kx = 111.32 * Math.cos((p.lat * Math.PI) / 180)
  const ky = 110.57
  const ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky, bx = (b.lng - p.lng) * kx, by = (b.lat - p.lat) * ky
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0
  return Math.hypot(ax + t * dx, ay + t * dy)
}
/** How far the car is from the straight route through every point. */
export function offRouteKm(p: RidePoint, route: RidePoint[]): number {
  let best = Infinity
  for (let i = 1; i < route.length; i++) best = Math.min(best, segmentKm(p, route[i - 1], route[i]))
  return best
}

// ---------- rows ----------

export interface DriverRow {
  user_id: string; status: RideDriverStatus; date_of_birth: string | Date; licence_number: string
  vehicle_make: string; vehicle_model: string; vehicle_colour: string; vehicle_plate: string; vehicle_year: number
  licence_upload: string | null; disc_upload: string | null; note: string | null; online: boolean
  lat: number | null; lng: number | null; located_at: Date | null; created_at: Date
  gender: 'female' | 'male' | null; seats: number; wanted_types: string[] | string; types: string[] | string
  commission_owed_cents: string | number; dest_name: string | null; dest_lat: number | null; dest_lng: number | null; dest_until: Date | null
  items_since: Date; decided_at: Date | null
}
interface RideRow {
  id: string; reference: string; client_id: string; passenger_id: string; driver_id: string | null; status: RideStatus
  pickup_name: string; pickup_lat: number; pickup_lng: number; drop_name: string; drop_lat: number; drop_lng: number
  distance_km: string | number; fare_cents: string | number; night: boolean; commission_percent: string | number; commission_cents: string | number
  code: string; code_attempts: number; held_tx: string | null; expires_at: Date
  accepted_at: Date | null; arrived_at: Date | null; started_at: Date | null; completed_at: Date | null; cancelled_at: Date | null
  cancelled_by: 'passenger' | 'driver' | 'admin' | null; cancel_reason: string | null
  driver_stars: number | null; driver_comment: string | null; passenger_stars: number | null; passenger_comment: string | null
  created_at: Date; updated_at: Date
  ride_type: RideType; pricing: RidePricing; pay_method: RidePayMethod; prepaid: boolean; consent_at: Date | null
  surge: string | number; duration_min: number | null; stops: RidePlace[] | string; rider_name: string | null; scheduled_for: Date | null
  waiting_cents: string | number; stops_cents: string | number; final_cents: string | number | null; tip_cents: string | number
  cancel_fee_cents: string | number; payment_status: RidePaymentStatus; pay_due_at: Date | null; refunded_cents: string | number
  offered_driver_id: string | null; offered_at: Date | null; offer_round: number; share_token: string | null
  track_lat: number | null; track_lng: number | null; track_moved_at: Date | null; deviation_alerted_at: Date | null; stop_alerted_at: Date | null
  rider_msisdn: string | null; rider_user_id: string | null; payer_id: string | null; payer_paid_cents: string | number
}
interface PayRequestRow {
  id: string; ride_id: string; token: string; kind: 'booking' | 'after'; payer_id: string; asked_by: string; cap_cents: string | number
  status: RidePayRequestStatus; expires_at: Date; decided_at: Date | null; paid_cents: string | number; paid_tx: string | null; created_at: Date
}

/** Waiting for a payer or a driver, or with one. 'scheduled' isn't active yet. */
const ACTIVE: RideStatus[] = ['awaiting_payer', 'requested', 'accepted', 'arrived', 'in_trip']
const WITH_DRIVER: RideStatus[] = ['accepted', 'arrived', 'in_trip']
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name
const rideUrl = (id: string) => ({ url: `/rides/${id}` })
const pickupOf = (r: RideRow): RidePlace => ({ name: r.pickup_name, lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) })
const dropOf = (r: RideRow): RidePlace => ({ name: r.drop_name, lat: Number(r.drop_lat), lng: Number(r.drop_lng) })
const stopsOf = (r: RideRow): RidePlace[] => {
  const v = typeof r.stops === 'string' ? (JSON.parse(r.stops) as RidePlace[]) : r.stops
  return Array.isArray(v) ? v.map((p) => ({ name: String(p.name), lat: Number(p.lat), lng: Number(p.lng) })) : []
}
const routeOf = (r: RideRow): RidePoint[] => [pickupOf(r), ...stopsOf(r), dropOf(r)]
/** What the trip costs: the final total once complete, else fare + stops. */
const totalCents = (r: RideRow) => (r.final_cents != null ? Number(r.final_cents) : Number(r.fare_cents) + Number(r.stops_cents))
/** The driver's share of the fare (total less commission), without tip. */
const payoutCents = (r: RideRow) => totalCents(r) - Number(r.commission_cents)
const vehicleOf = (d: DriverRow) => ({ make: d.vehicle_make, model: d.vehicle_model, colour: d.vehicle_colour, plate: d.vehicle_plate, year: d.vehicle_year })
const dob = (d: string | Date) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10))
const routeText = (r: RideRow) => `${r.pickup_name} → ${r.drop_name}`
function pgArray(v: string[] | string | null | undefined): string[] {
  if (Array.isArray(v)) return v
  if (typeof v === 'string') return v.replace(/^\{|\}$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')).filter(Boolean)
  return []
}
const typesOf = (d: DriverRow) => pgArray(d.types).filter((t): t is RideType => (RIDE_TYPES as readonly string[]).includes(t))

export function ageOn(dateOfBirth: string, at = new Date()): number {
  const [y, m, d] = dateOfBirth.split('-').map(Number)
  let age = at.getUTCFullYear() - y
  if (at.getUTCMonth() + 1 < m || (at.getUTCMonth() + 1 === m && at.getUTCDate() < d)) age--
  return age
}

/** Ride types a driver's vehicle and profile could be approved for. */
export function eligibleTypes(s: RideSettings, d: { gender: string | null; seats: number; vehicle_year: number }): RideType[] {
  return s.types.filter((t) => d.seats >= t.seats && (!t.minYear || d.vehicle_year >= t.minYear) && (t.id !== 'women' || d.gender === 'female')).map((t) => t.id)
}

/** Over the cash debt limit: no rides or deliveries until it's paid (shared with Food delivery). */
export async function driverOverCashLimit(q: Queryable, userId: string): Promise<boolean> {
  const [d] = await q.query<{ owed: string | number }>('SELECT commission_owed_cents AS owed FROM ride_drivers WHERE user_id = $1', [userId])
  if (!d) return false
  return Number(d.owed) > Math.round((await getRideSettings(q)).driverDebtLimit * 100)
}

/** Can this driver be offered a trip of this type right now (approved for it, not over the cash limit)? */
function driverFits(s: RideSettings, d: DriverRow, type: RideType): boolean {
  if (!typesOf(d).includes(type)) return false
  if (type === 'women' && d.gender !== 'female') return false
  return Number(d.commission_owed_cents) <= Math.round(s.driverDebtLimit * 100)
}
/** Destination mode: only trips that end closer to where the driver is heading than they start. */
function headingOk(d: DriverRow, pickup: RidePoint, drop: RidePoint): boolean {
  if (d.dest_lat == null || d.dest_lng == null || !d.dest_until || new Date(d.dest_until).getTime() < Date.now()) return true
  const dest = { lat: Number(d.dest_lat), lng: Number(d.dest_lng) }
  return distanceKm(drop, dest) < distanceKm(pickup, dest)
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

/** What cancelling costs the passenger right now (cents). Free before a driver accepts and within the grace. */
function cancelCostCents(s: RideSettings, r: RideRow, now = Date.now()): number {
  if (r.status === 'arrived') return Math.round(s.cancelFee * 100)
  if (r.status === 'accepted' && r.accepted_at && now - new Date(r.accepted_at).getTime() > s.cancelGraceMinutes * 60_000) return Math.round(s.cancelFee * 100)
  return 0
}

/** The viewer's view of rides (passenger or driver). */
async function toRides(q: Queryable, rows: RideRow[], viewerId: string, s: RideSettings): Promise<Ride[]> {
  const driverIds = [...new Set(rows.map((r) => r.driver_id).filter((x): x is string => !!x))]
  const passengerIds = [...new Set(rows.map((r) => r.passenger_id))]
  // "Someone else pays": the latest request on each of the viewer's own bookings (never loaded for a driver's view).
  const ownIds = rows.filter((r) => r.passenger_id === viewerId).map((r) => r.id)
  const reqs = ownIds.length
    ? await q.query<PayRequestRow>('SELECT DISTINCT ON (ride_id) * FROM ride_pay_requests WHERE ride_id = ANY($1) ORDER BY ride_id, created_at DESC', [ownIds])
    : []
  const reqBy = new Map(reqs.map((x) => [x.ride_id, x]))
  const payerIds = [...reqs.map((x) => x.payer_id), ...rows.filter((r) => r.passenger_id === viewerId).map((r) => r.payer_id).filter((x): x is string => !!x)]
  const users = await getUsers(q, [...driverIds, ...passengerIds, ...payerIds])
  const drivers = driverIds.length ? await q.query<DriverRow>('SELECT * FROM ride_drivers WHERE user_id = ANY($1)', [driverIds]) : []
  const driverBy = new Map(drivers.map((d) => [d.user_id, d]))
  const driverStars = await ratings(q, driverIds, 'driver')
  const withCarPhoto = await carPhotoOwners(q, driverIds)
  const passengerStars = await ratings(q, passengerIds, 'passenger')
  return rows.map((r) => {
    const as = r.driver_id === viewerId && r.passenger_id !== viewerId ? 'driver' : 'passenger'
    const ride: Ride = {
      // The driver is never told someone else pays (to them it's an EcoCash wallet trip).
      id: r.id, reference: r.reference, as, status: r.status, rideType: r.ride_type, pricing: r.pricing,
      payMethod: as === 'driver' && r.pay_method === 'payer' ? 'wallet_auto' : r.pay_method,
      paymentStatus: r.payment_status, pickup: pickupOf(r), drop: dropOf(r), stops: stopsOf(r),
      distanceKm: Number(r.distance_km), fare: fromCents(Number(r.fare_cents)), surge: Number(r.surge), night: r.night,
      stopsFee: fromCents(Number(r.stops_cents)), waiting: fromCents(Number(r.waiting_cents)), total: fromCents(totalCents(r)),
      tip: fromCents(Number(r.tip_cents)), cancelFee: fromCents(Number(r.cancel_fee_cents)), refunded: fromCents(Number(r.refunded_cents)),
      expiresAt: iso(r.expires_at), createdAt: iso(r.created_at),
      canRate: r.status === 'completed' && !!r.driver_id && (as === 'passenger' ? r.driver_stars == null : r.passenger_stars == null),
      canTip: as === 'passenger' && r.status === 'completed' && !!r.driver_id && Number(r.tip_cents) === 0 && r.payment_status !== 'debt',
    }
    if (r.duration_min != null) ride.durationMin = r.duration_min
    if (r.rider_name) ride.riderName = r.rider_name
    if (r.scheduled_for) ride.scheduledFor = iso(r.scheduled_for)
    if (r.completed_at) ride.completedAt = iso(r.completed_at)
    if (r.cancelled_by) ride.cancelledBy = r.cancelled_by
    if (r.cancel_reason) ride.cancelReason = r.cancel_reason
    if (r.pay_due_at && r.payment_status === 'awaiting_pin') ride.payDueAt = iso(r.pay_due_at)
    const stars = as === 'passenger' ? r.driver_stars : r.passenger_stars
    if (stars != null) ride.myStars = stars
    const d = r.driver_id ? driverBy.get(r.driver_id) : undefined
    if (as === 'passenger') {
      if (['awaiting_payer', 'scheduled', 'requested', 'accepted', 'arrived'].includes(r.status)) ride.code = r.code
      if (r.rider_msisdn) ride.riderMsisdn = r.rider_msisdn
      const x = reqBy.get(r.id)
      if (x) ride.payRequest = payRequestInfo(x, users.get(x.payer_id)?.name ?? '')
      if (r.payer_id && Number(r.payer_paid_cents) > 0) ride.paidBy = { name: firstName(users.get(r.payer_id)?.name ?? ''), amount: fromCents(Number(r.payer_paid_cents)) }
      if (r.share_token && r.status !== 'cancelled' && r.status !== 'expired') ride.sharePath = `/r/${r.share_token}`
      if (r.status === 'accepted' || r.status === 'arrived') ride.cancelCostNow = fromCents(cancelCostCents(s, r))
      const u = r.driver_id ? users.get(r.driver_id) : undefined
      if (d && u) {
        const st = driverStars.get(d.user_id)
        const card: RideDriverCard = { name: u.name, rating: st?.rating ?? null, trips: st?.trips ?? 0, vehicle: vehicleOf(d) }
        if (u.photo_id) card.photo = `/v1/assets/${u.photo_id}`
        // Only the car's front photo, through this ride (never the driver's documents or selfie).
        if (withCarPhoto.has(d.user_id)) card.carPhoto = `/v1/rides/${r.id}/car-photo`
        if (WITH_DRIVER.includes(r.status) && d.lat != null && d.lng != null) {
          card.position = { lat: Number(d.lat), lng: Number(d.lng) }
          if (r.status === 'accepted') card.etaMinutes = etaMinutes(distanceKm(card.position, pickupOf(r)))
          if (r.status === 'in_trip') card.etaMinutes = etaMinutes(distanceKm(card.position, dropOf(r)))
        }
        ride.driver = card
      }
    } else {
      ride.commission = fromCents(Number(r.commission_cents))
      ride.payout = fromCents(payoutCents(r) + Number(r.tip_cents) + Number(r.cancel_fee_cents))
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
  await sweep(ctx)
  const r = await rideRow(ctx.db, id)
  if (r.passenger_id !== me.id && r.driver_id !== me.id) throw notFound('Ride not found')
  return (await toRides(ctx.db, [r], me.id, await getRideSettings(ctx.db)))[0]
}

// ---------- money ----------

/** Holds money from a wallet outside the wallets (escrow) under a ledger kind; returns the transaction id. Reusable. */
export async function holdFunds(ctx: Ctx, q: Queryable, out: Outbox, kind: 'ride', fromUserId: string, cents: number, label: string): Promise<string> {
  const held = await ctx.ledger.transfer(q, { kind, fromUserId, toUserId: null, amountCents: cents, label })
  for (const [uid, c] of held.balances) out.balance(uid, c)
  return held.tx.id
}

/** Pays money out to a wallet from outside the wallets (payout to a driver, or a refund). Reusable. */
export async function releaseFunds(ctx: Ctx, q: Queryable, out: Outbox, kind: 'ride_payout' | 'ride_refund', toUserId: string, cents: number, label: string) {
  if (cents <= 0) return
  const r = await ctx.ledger.transfer(q, { kind, fromUserId: null, toUserId, amountCents: cents, label })
  for (const [uid, c] of r.balances) out.balance(uid, c)
}

async function move(ctx: Ctx, q: Queryable, out: Outbox, fromUserId: string, toUserId: string | null, cents: number, label: string) {
  const t = await ctx.ledger.transfer(q, { kind: 'ride', fromUserId, toUserId, amountCents: cents, label })
  for (const [uid, c] of t.balances) out.balance(uid, c)
  return t.tx.id
}

/**
 * Money a driver owes EcoCash from cash they collected (ride commission, or a cash food order's food + service fee):
 * taken from their EcoCash wallet, or, if it's short, added to their cash balance owed (the same balance and limit for
 * Rides and Food delivery: over the limit they can't go online). Returns 'paid' or 'owed'. Reusable.
 */
export async function debitDriverOrOwe(ctx: Ctx, driverId: string, cents: number, label: string, kind: 'ride' | 'market' = 'ride'): Promise<'paid' | 'owed'> {
  if (cents <= 0) return 'paid'
  try {
    await ctx.tx(async (q, out) => {
      const t = await ctx.ledger.transfer(q, { kind, fromUserId: driverId, toUserId: null, amountCents: cents, label })
      for (const [uid, c] of t.balances) out.balance(uid, c)
    })
    return 'paid'
  } catch {
    const s = await getRideSettings(ctx.db)
    const [d] = await ctx.db.query<{ owed: string | number }>(
      'UPDATE ride_drivers SET commission_owed_cents = commission_owed_cents + $2, updated_at = now() WHERE user_id = $1 RETURNING commission_owed_cents AS owed', [driverId, cents])
    const owed = Number(d?.owed ?? cents)
    void ctx.notifier.send({
      userIds: [driverId], category: 'money', title: 'Cash balance owed', data: { url: '/rides/driver' },
      body: `${formatM(cents)} (${label}) couldn’t come from your wallet. You owe EcoCash ${formatM(owed)}${owed > s.driverDebtLimit * 100 ? '. Pay it to go online again' : ''}.`,
    })
    return 'owed'
  }
}

async function openDebtsOf(q: Queryable, userId: string): Promise<RideDebt[]> {
  const rows = await q.query<{ id: string; ride_id: string; reference: string; amount_cents: string | number; reason: string; created_at: Date }>(
    `SELECT d.id, d.ride_id, r.reference, d.amount_cents, d.reason, d.created_at FROM ride_debts d JOIN rides r ON r.id = d.ride_id
     WHERE d.user_id = $1 AND d.status = 'open' ORDER BY d.created_at`,
    [userId],
  )
  return rows.map((d) => ({ id: d.id, rideId: d.ride_id, rideReference: d.reference, amount: fromCents(Number(d.amount_cents)), reason: d.reason, createdAt: iso(d.created_at) }))
}

/**
 * The passenger couldn't pay (short of money, or no PIN in time): the driver is paid anyway from outside the wallets,
 * and the passenger owes the amount. Idempotent: only rides still waiting for payment.
 */
async function payDriverAndRecordDebt(ctx: Ctx, rideId: string, reason: string) {
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, rideId, true)
    if (r.payment_status !== 'pending' && r.payment_status !== 'awaiting_pin') return
    const total = totalCents(r)
    if (r.driver_id) {
      await releaseFunds(ctx, q, out, 'ride_payout', r.driver_id, payoutCents(r),
        `Ride ${r.reference} · ${routeText(r)} (fare ${formatM(total)} less ${Number(r.commission_percent)}% commission)`)
    }
    await q.query(`INSERT INTO ride_debts (id, ride_id, user_id, amount_cents, reason) VALUES ($1, $2, $3, $4, $5)`, [newId(), r.id, r.passenger_id, total, reason])
    await q.query(`UPDATE rides SET payment_status = 'debt', pay_due_at = NULL, updated_at = now() WHERE id = $1`, [r.id])
    out.notify({
      userIds: [r.passenger_id], category: 'money', title: 'You owe for a ride',
      body: `${reason} You owe ${formatM(total)} for ${r.reference} (${routeText(r)}). Pay it in Rides to book your next trip.`, data: { url: '/rides' },
    })
    if (r.driver_id) out.notify({ userIds: [r.driver_id], category: 'money', title: 'Fare received', body: `${formatM(payoutCents(r))} for ${r.reference} is in your EcoCash wallet.`, data: rideUrl(r.id), channels: ['push'] })
  })
}

/** Takes the trip's total from the passenger's wallet and pays the driver. Throws if the wallet is short. */
async function chargeWallet(ctx: Ctx, rideId: string) {
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, rideId, true)
    if (r.payment_status !== 'pending' && r.payment_status !== 'awaiting_pin') return
    const total = totalCents(r)
    await move(ctx, q, out, r.passenger_id, null, total, `Ride ${r.reference} · ${routeText(r)}`)
    if (r.driver_id) {
      await releaseFunds(ctx, q, out, 'ride_payout', r.driver_id, payoutCents(r),
        `Ride ${r.reference} · ${routeText(r)} (fare ${formatM(total)} less ${Number(r.commission_percent)}% commission)`)
    }
    await q.query(`UPDATE rides SET payment_status = 'paid', pay_due_at = NULL, updated_at = now() WHERE id = $1`, [r.id])
    out.notify({ userIds: [r.passenger_id], category: 'money', title: 'Trip paid', body: `You paid ${formatM(total)} for ${r.reference} (${routeText(r)}). Rate your driver.`, data: rideUrl(r.id) })
    if (r.driver_id) out.notify({ userIds: [r.driver_id], category: 'money', title: 'Fare received', body: `${formatM(payoutCents(r))} for ${r.reference} is in your EcoCash wallet.`, data: rideUrl(r.id), channels: ['push'] })
  })
}

/** The passenger pays the driver (a late-cancellation fee) or, if short, the driver is paid and it's owed. */
async function chargeOrOwe(ctx: Ctx, r: RideRow, cents: number, label: string, reason: string): Promise<'paid' | 'debt'> {
  if (!r.driver_id || cents <= 0) return 'paid'
  try {
    await ctx.tx((q, out) => move(ctx, q, out, r.passenger_id, r.driver_id, cents, label))
    return 'paid'
  } catch {
    await ctx.tx(async (q, out) => {
      await releaseFunds(ctx, q, out, 'ride_payout', r.driver_id!, cents, label)
      await q.query(`INSERT INTO ride_debts (id, ride_id, user_id, amount_cents, reason) VALUES ($1, $2, $3, $4, $5)`, [newId(), r.id, r.passenger_id, cents, reason])
      out.notify({ userIds: [r.passenger_id], category: 'money', title: 'You owe for a ride', body: `${reason} You owe ${formatM(cents)} for ${r.reference}. Pay it in Rides to book your next trip.`, data: { url: '/rides' } })
    })
    return 'debt'
  }
}

// ---------- passenger ----------

export async function rideHome(ctx: Ctx, me: UserRow): Promise<RideHome> {
  await sweep(ctx)
  const s = await getRideSettings(ctx.db)
  const night = isNight(s)
  const rows = await ctx.db.query<RideRow>(
    `(SELECT * FROM rides WHERE passenger_id = $1 AND status <> 'scheduled' ORDER BY created_at DESC LIMIT 12)
     UNION ALL (SELECT * FROM rides WHERE passenger_id = $1 AND status = 'scheduled' ORDER BY scheduled_for LIMIT 10)`,
    [me.id],
  )
  const rides = await toRides(ctx.db, rows, me.id, s)
  const d = await driverRow(ctx.db, me.id)
  const saved = await ctx.db.query<{ kind: 'home' | 'work'; name: string; lat: number; lng: number }>('SELECT kind, name, lat, lng FROM ride_saved_places WHERE user_id = $1', [me.id])
  const recentPlaces = await ctx.db.query<{ drop_name: string; drop_lat: number; drop_lng: number }>(
    `SELECT drop_name, drop_lat, drop_lng FROM (
       SELECT DISTINCT ON (drop_name) drop_name, drop_lat, drop_lng, created_at FROM rides WHERE passenger_id = $1 AND status = 'completed' ORDER BY drop_name, created_at DESC
     ) x ORDER BY created_at DESC LIMIT 5`,
    [me.id],
  )
  const [contact] = await ctx.db.query<{ name: string; msisdn: string }>('SELECT name, msisdn FROM ride_trusted_contacts WHERE user_id = $1', [me.id])
  const place = (p: { name: string; lat: number; lng: number }): RidePlace => ({ name: p.name, lat: Number(p.lat), lng: Number(p.lng) })
  const savedOut: RideHome['saved'] = {}
  for (const p of saved) savedOut[p.kind] = place(p)
  return {
    enabled: s.enabled, minFare: night ? s.nightMinFare : s.dayMinFare, night, dayMinFare: s.dayMinFare, nightMinFare: s.nightMinFare,
    nightStartHour: s.nightStartHour, nightEndHour: s.nightEndHour, places: s.places,
    saved: savedOut, recentPlaces: recentPlaces.map((p) => ({ name: p.drop_name, lat: Number(p.drop_lat), lng: Number(p.drop_lng) })),
    types: s.types.filter((t) => t.enabled).map((t) => ({ id: t.id, name: t.name, description: t.description, seats: t.seats })),
    offerFareEnabled: s.offerFareEnabled, maxStops: s.maxStops, scheduleLeadMinutes: s.scheduleLeadMinutes, scheduleMaxDays: s.scheduleMaxDays,
    cancelGraceMinutes: s.cancelGraceMinutes, cancelFee: s.cancelFee, waitingGraceMinutes: s.waitingGraceMinutes, waitingPerMinute: s.waitingPerMinute, tipMax: s.tipMax, payAtEndMinutes: s.payAtEndMinutes,
    payerEnabled: s.payerEnabled, payerMinutes: s.payerMinutes, payerCapFactor: s.payerCapFactor,
    payRequests: await myPayRequests(ctx.db, me.id),
    current: rides.find((r) => ACTIVE.includes(r.status) || r.paymentStatus === 'awaiting_pin') ?? null,
    upcoming: rides.filter((r) => r.status === 'scheduled'),
    recent: rides.filter((r) => !ACTIVE.includes(r.status) && r.status !== 'scheduled'),
    debts: await openDebtsOf(ctx.db, me.id),
    trustedContact: contact ?? null,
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

/** Drivers on a ride or carrying a food order right now. */
async function busyDriverIds(q: Queryable): Promise<Set<string>> {
  const rows = await q.query<{ id: string }>(
    `SELECT driver_id AS id FROM rides WHERE driver_id IS NOT NULL AND status IN ('accepted', 'arrived', 'in_trip')
     UNION SELECT courier_id AS id FROM food_orders WHERE courier_id IS NOT NULL AND status IN ('accepted', 'preparing', 'ready', 'picked_up')`,
  )
  return new Set(rows.map((r) => r.id))
}

function checkPlace(p: RidePoint, what: string) {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) throw validation(`Choose the ${what} again`)
}
const cleanPlace = (p: RidePlace, fallback: string): RidePlace => ({ name: p.name.trim().slice(0, 120) || fallback, lat: p.lat, lng: p.lng })

export async function quoteRide(ctx: Ctx, me: UserRow, b: { pickup: RidePoint; drop: RidePoint; stops?: RidePoint[]; at?: string }): Promise<RideQuote> {
  const s = await getRideSettings(ctx.db)
  const at = b.at ? new Date(b.at) : new Date()
  if (Number.isNaN(at.getTime())) throw validation('Choose the time again')
  const stops = (b.stops ?? []).slice(0, s.maxStops)
  const km = routeKm([b.pickup, ...stops, b.drop])
  const minutes = tripMinutes(km)
  const busy = await busyDriverIds(ctx.db)
  const near = (await nearbyDrivers(ctx.db, b.pickup, s.maxRadiusKm, me.id)).filter((x) => !busy.has(x.driver.user_id))
  const options = s.types.filter((t) => t.enabled).map((t) => {
    const fit = near.filter((x) => driverFits(s, x.driver, t.id))
    const price = upfrontPrice(s, t, km, minutes, at)
    return {
      id: t.id, name: t.name, description: t.description, seats: t.seats, price: fromCents(price.cents),
      etaMinutes: fit.length ? etaMinutes(fit[0].km) : null, drivers: fit.length,
    }
  })
  const express = typeOf(s, 'express')
  return {
    distanceKm: km, durationMin: minutes, minFare: minFareAt(s, at), night: isNight(s, at), surge: busyMultiplier(s, at),
    stopsFee: stops.length * s.stopFee, options,
    suggestedFare: fromCents(upfrontPrice({ ...s, busyEnabled: false }, express, km, minutes, at).cents),
    // Rounded to about 100 m: passengers see that cars are near, not exactly where a driver is.
    drivers: near.filter((x) => x.km <= s.radiusKm).map((x) => ({ lat: Math.round(Number(x.driver.lat) * 1000) / 1000, lng: Math.round(Number(x.driver.lng) * 1000) / 1000 })),
  }
}

async function balanceCents(q: Queryable, userId: string): Promise<number> {
  const [u] = await q.query<{ balance_cents: string | number }>('SELECT balance_cents FROM users WHERE id = $1', [userId])
  return Number(u?.balance_cents ?? 0)
}

export async function requestRide(ctx: Ctx, me: UserRow, b: RideRequestBody): Promise<Ride> {
  const [dup] = await ctx.db.query<{ id: string }>('SELECT id FROM rides WHERE passenger_id = $1 AND client_id = $2', [me.id, b.clientId])
  if (dup) return rideFor(ctx, me, dup.id)
  await sweep(ctx)
  const s = await getRideSettings(ctx.db)
  if (!s.enabled) throw new AppError('VALIDATION', 'Rides aren’t available right now')
  const type = s.types.find((t) => t.id === b.rideType)
  if (!type || !type.enabled) throw validation('That ride type isn’t available')
  if (b.pricing === 'offer' && !s.offerFareEnabled) throw validation('Offering your own fare isn’t available right now')
  checkPlace(b.pickup, 'pickup')
  checkPlace(b.drop, 'drop-off')
  const stops = (b.stops ?? []).map((p, i) => cleanPlace(p, `Stop ${i + 1}`))
  if (stops.length > s.maxStops) throw validation(`Up to ${s.maxStops} extra stops`)
  for (const p of stops) checkPlace(p, 'stop')
  const straight = distanceKm(b.pickup, b.drop)
  if (straight < 0.1 && !stops.length) throw validation('The pickup and drop-off are the same place')
  if (straight > 400) throw validation('That trip is too long for Rides')

  // Owed money first: no new rides until it's paid.
  const debts = await openDebtsOf(ctx.db, me.id)
  if (debts.length) throw conflict(`Pay the ${formatM(Math.round(debts.reduce((n, d) => n + d.amount, 0) * 100))} you owe for ${debts[0].rideReference} first`)
  const [open] = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE passenger_id = $1 AND status = ANY($2) LIMIT 1`, [me.id, ACTIVE])
  if (open) throw conflict('You already have a ride on the way. Finish or cancel it first')

  let scheduledFor: Date | null = null
  if (b.scheduledFor) {
    scheduledFor = new Date(b.scheduledFor)
    const ms = scheduledFor.getTime() - Date.now()
    if (Number.isNaN(ms)) throw validation('Choose the time again')
    if (ms < s.scheduleLeadMinutes * 60_000) throw validation(`Book at least ${s.scheduleLeadMinutes} minutes ahead, or ride now`)
    if (ms > s.scheduleMaxDays * 86_400_000) throw validation(`Book at most ${s.scheduleMaxDays} days ahead`)
  }
  const at = scheduledFor ?? new Date()
  const km = routeKm([b.pickup, ...stops, b.drop])
  const minutes = tripMinutes(km)
  let fareCents: number
  let surge = 1
  if (b.pricing === 'fixed') {
    const p = upfrontPrice(s, type, km, minutes, at)
    fareCents = p.cents
    surge = p.surge
  } else {
    if (b.fare == null) throw validation('Enter your offer')
    fareCents = paymentCents(b.fare, 'fare')
    const min = minOfferCents(s, type, at)
    // Below the minimum, the request isn't sent (BRS §5): the passenger is asked to offer at least the minimum.
    if (fareCents < min) throw validation(`The minimum fare ${isNight(s, at) ? 'at night' : 'by day'} is ${formatM(min)}. Offer at least that`)
  }
  const stopsCents = Math.round(stops.length * s.stopFee * 100)
  const expected = fareCents + stopsCents

  const riderName = b.riderName?.trim().slice(0, 60) || null
  // Booking for someone else: their number gets the driver, car, plate, ETA and ride code by SMS. Drivers never see it.
  let rider: { msisdn: string; userId: string | null } | null = null
  if (b.riderMsisdn?.trim()) {
    const msisdn = normalizeMsisdn(b.riderMsisdn, 'riderMsisdn')
    if (msisdn === me.msisdn) throw validation('That’s your own number. Book without “someone else” to ride yourself')
    if (!riderName || riderName.length < 2) throw validation('Add the rider’s name')
    const [u] = await ctx.db.query<{ id: string }>(`SELECT id FROM users WHERE msisdn = $1 AND kind = 'person' AND status = 'active' LIMIT 1`, [msisdn])
    rider = { msisdn, userId: u?.id ?? null }
  }
  // Someone else pays: they approve first (matching waits), and are charged when the trip ends.
  let payer: UserRow | null = null
  if (b.payMethod === 'payer') {
    if (!s.payerEnabled) throw validation('Asking someone to pay isn’t available right now')
    payer = await findPayer(ctx.db, me, b.payerMsisdn)
  }

  // Nothing is paid now. Wallet: the balance must cover the trip; "automatic" needs the PIN as consent.
  if (b.payMethod === 'wallet_auto') await checkPin(ctx.db, me, b.pin)
  if ((b.payMethod === 'wallet_auto' || b.payMethod === 'wallet_pin') && !scheduledFor && (await balanceCents(ctx.db, me.id)) < expected) {
    throw new AppError('INSUFFICIENT_FUNDS', `This trip costs about ${formatM(expected)}. Top up your wallet or choose cash`)
  }

  let sms: Sms | null = null
  const id = await ctx.tx(async (q, out) => {
    const rideId = newId()
    const [{ reference }] = await q.query<{ reference: string }>(`SELECT 'RD-' || lpad(nextval('ride_seq')::text, 6, '0') AS reference`)
    const commission = Math.round((expected * s.commissionPercent) / 100)
    await q.query(
      `INSERT INTO rides (id, reference, client_id, passenger_id, status, pickup_name, pickup_lat, pickup_lng, drop_name, drop_lat, drop_lng,
         distance_km, fare_cents, night, commission_percent, commission_cents, code, expires_at,
         ride_type, pricing, pay_method, consent_at, surge, duration_min, stops, stops_cents, rider_name, scheduled_for, share_token,
         rider_msisdn, rider_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
         $19, $20, $21, $22, $23, $24, $25::jsonb, $26, $27, $28, $29, $30, $31)`,
      [rideId, reference, b.clientId, me.id, payer ? 'awaiting_payer' : scheduledFor ? 'scheduled' : 'requested',
        b.pickup.name.trim().slice(0, 120) || 'Pickup', b.pickup.lat, b.pickup.lng, b.drop.name.trim().slice(0, 120) || 'Drop-off', b.drop.lat, b.drop.lng,
        km, fareCents, isNight(s, at), s.commissionPercent, commission, randomDigits(4),
        // Waiting for a payer: their minutes, then a few more to choose another way to pay.
        new Date(payer ? Date.now() + (s.payerMinutes + s.offerMinutes) * 60_000 : (scheduledFor ?? new Date()).getTime() + s.offerMinutes * 60_000),
        type.id, b.pricing, b.payMethod, b.payMethod === 'wallet_auto' ? new Date() : null, surge, minutes, JSON.stringify(stops), stopsCents, riderName, scheduledFor,
        newId().replace(/-/g, '').slice(0, 20), rider?.msisdn ?? null, rider?.userId ?? null],
    )
    const r = await rideRow(q, rideId, true)
    if (payer) sms = await createPayRequest(q, out, r, payer, me, 'booking', capCents(s, expected), new Date(Date.now() + s.payerMinutes * 60_000), expected)
    else if (!scheduledFor) await sendOut(ctx, q, out, r, s)
    return rideId
  })
  await sendSms(ctx, sms, 'ride payer sms')
  return rideFor(ctx, me, id)
}

/** A request goes out: fixed price → the nearest suitable driver; offer → every suitable driver nearby. */
async function sendOut(ctx: Ctx, q: Queryable, out: Outbox, r: RideRow, s: RideSettings) {
  if (r.pricing === 'fixed') return dispatchNext(ctx, q, out, r, s)
  const busy = await busyDriverIds(q)
  const near = (await nearbyDrivers(q, pickupOf(r), s.radiusKm, r.passenger_id))
    .filter((x) => !busy.has(x.driver.user_id) && driverFits(s, x.driver, r.ride_type) && headingOk(x.driver, pickupOf(r), dropOf(r)))
  out.notify({
    userIds: near.map((x) => x.driver.user_id), category: 'requests', title: 'New ride request',
    body: `${routeText(r)} · ${formatM(totalCents(r))}`, data: { url: '/rides/driver' }, channels: ['push'],
  })
}

/**
 * Fixed price: offer the trip to the next nearest suitable driver (the previous one ran out of time or said no). After
 * `roundsBeforeWiden` drivers the search radius grows. With nobody to ask, it waits and tries again.
 */
async function dispatchNext(ctx: Ctx, q: Queryable, out: Outbox, r: RideRow, s: RideSettings) {
  if (r.offered_driver_id) await q.query('INSERT INTO ride_declines (ride_id, driver_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [r.id, r.offered_driver_id])
  const round = r.offer_round + 1
  const radius = Math.min(s.maxRadiusKm, s.radiusKm * (1 + Math.floor((round - 1) / Math.max(1, s.roundsBeforeWiden))))
  const busy = await busyDriverIds(q)
  const declined = new Set((await q.query<{ driver_id: string }>('SELECT driver_id FROM ride_declines WHERE ride_id = $1', [r.id])).map((x) => x.driver_id))
  const asked = new Set((await q.query<{ id: string }>(
    `SELECT offered_driver_id AS id FROM rides WHERE status = 'requested' AND offered_driver_id IS NOT NULL AND offered_at > $1 AND id <> $2`,
    [new Date(Date.now() - s.acceptSeconds * 1000), r.id],
  )).map((x) => x.id))
  const next = (await nearbyDrivers(q, pickupOf(r), radius, r.passenger_id)).find((x) =>
    !busy.has(x.driver.user_id) && !declined.has(x.driver.user_id) && !asked.has(x.driver.user_id)
    && driverFits(s, x.driver, r.ride_type) && headingOk(x.driver, pickupOf(r), dropOf(r)))
  await q.query('UPDATE rides SET offered_driver_id = $2, offered_at = now(), offer_round = $3, updated_at = now() WHERE id = $1', [r.id, next?.driver.user_id ?? null, round])
  if (next) {
    out.notify({
      userIds: [next.driver.user_id], category: 'requests', title: 'New trip for you',
      body: `${routeText(r)} · ${formatM(totalCents(r))}. Accept within ${s.acceptSeconds} seconds.`, data: { url: '/rides/driver' }, channels: ['push'],
    })
  }
}

/** Offer pricing: the passenger raises the fare on a request nobody has taken yet. Nothing is taken now. */
export async function raiseFare(ctx: Ctx, me: UserRow, id: string, fare: number, pin?: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  const newCents = paymentCents(fare, 'fare')
  const r0 = await rideRow(ctx.db, id)
  if (r0.passenger_id !== me.id) throw notFound('Ride not found')
  if (r0.pay_method === 'wallet_auto' || r0.prepaid) await checkPin(ctx.db, me, pin)
  // Someone else pays: their cap stays as approved; anything above it is the passenger's at the end.
  if (r0.pay_method !== 'cash' && r0.pay_method !== 'payer' && (await balanceCents(ctx.db, me.id)) < (r0.prepaid ? newCents - Number(r0.fare_cents) : newCents + Number(r0.stops_cents))) {
    throw new AppError('INSUFFICIENT_FUNDS', `Your wallet doesn’t cover ${formatM(newCents + Number(r0.stops_cents))}. Top up or offer less`)
  }
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.pricing !== 'offer') throw conflict('This ride has a fixed price')
    if (r.status !== 'requested') throw conflict(r.status === 'expired' ? 'This request has expired. Request a new ride' : 'A driver has already accepted this ride')
    if (newCents <= Number(r.fare_cents)) throw validation(`Offer more than ${formatM(Number(r.fare_cents))}`)
    if (r.prepaid) await holdFunds(ctx, q, out, 'ride', me.id, newCents - Number(r.fare_cents), `Ride ${r.reference} · higher fare (held until the trip ends)`)
    await q.query(
      `UPDATE rides SET fare_cents = $2, commission_cents = $3, expires_at = now() + make_interval(mins => $4), updated_at = now() WHERE id = $1`,
      [id, newCents, Math.round(((newCents + Number(r.stops_cents)) * Number(r.commission_percent)) / 100), s.offerMinutes],
    )
    // Drivers who turned it down may want it at the new fare.
    await q.query('DELETE FROM ride_declines WHERE ride_id = $1', [id])
    await sendOut(ctx, q, out, await rideRow(q, id), s)
  })
  return rideFor(ctx, me, id)
}

export async function cancelRide(ctx: Ctx, me: UserRow, id: string, reason?: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  const why = reason?.trim().slice(0, 200) || null
  let fee: { ride: RideRow; cents: number } | null = null
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.passenger_id === me.id) {
      if (!['awaiting_payer', 'scheduled', 'requested', 'accepted', 'arrived'].includes(r.status)) throw conflict(r.status === 'in_trip' ? 'The trip has started. It can’t be cancelled now' : `This ride is ${r.status}`)
      const cost = cancelCostCents(s, r)
      if (r.prepaid) await releaseFunds(ctx, q, out, 'ride_refund', r.passenger_id, Number(r.fare_cents), `Ride ${r.reference} · cancelled: fare back`)
      await q.query(
        `UPDATE rides SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'passenger', cancel_reason = $2, cancel_fee_cents = $3, offered_driver_id = NULL, updated_at = now() WHERE id = $1`,
        [id, why, cost],
      )
      await closePayRequests(q, out, r, `${firstName(me.name)} cancelled ride ${r.reference}. Nothing was taken from you.`)
      if (r.driver_id) {
        out.notify({ userIds: [r.driver_id], category: 'requests', title: 'Ride cancelled', body: `The passenger cancelled ${r.reference}.${cost ? ` You get a ${formatM(cost)} cancellation fee.` : ''}`, data: { url: '/rides/driver' } })
      }
      if (cost) fee = { ride: r, cents: cost }
      return
    }
    if (r.driver_id === me.id) {
      // A driver who can't make it: the request goes back out to other drivers.
      if (!['accepted', 'arrived'].includes(r.status)) throw conflict(`This ride is ${r.status}`)
      await q.query(
        `UPDATE rides SET status = 'requested', driver_id = NULL, accepted_at = NULL, arrived_at = NULL, offered_driver_id = NULL, offered_at = NULL,
           expires_at = now() + make_interval(mins => $2), updated_at = now() WHERE id = $1`,
        [id, s.offerMinutes],
      )
      await q.query('INSERT INTO ride_declines (ride_id, driver_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, me.id])
      out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'Finding another driver', body: `Your driver can’t make it${why ? ` (${why})` : ''}. We’re asking other drivers near you.`, data: rideUrl(id) })
      await sendOut(ctx, q, out, await rideRow(q, id), s)
      return
    }
    throw notFound('Ride not found')
  })
  if (fee) {
    const f = fee as { ride: RideRow; cents: number }
    await chargeOrOwe(ctx, f.ride, f.cents, `Ride ${f.ride.reference} · late cancellation fee`, 'You cancelled after the free minutes.')
  }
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

/** A tip after the trip: all of it goes to the driver (no commission). */
export async function tipRide(ctx: Ctx, me: UserRow, id: string, amount: number, pin: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  const cents = paymentCents(amount, 'amount')
  if (cents > Math.round(s.tipMax * 100)) throw validation(`A tip can be up to ${formatM(Math.round(s.tipMax * 100))}`)
  await checkPin(ctx.db, me, pin)
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.passenger_id !== me.id) throw notFound('Ride not found')
    if (r.status !== 'completed' || !r.driver_id) throw conflict('You can tip when the trip is complete')
    if (Number(r.tip_cents) > 0) throw conflict('You already tipped for this trip')
    await move(ctx, q, out, me.id, r.driver_id, cents, `Tip · ride ${r.reference}`)
    await q.query('UPDATE rides SET tip_cents = $2, updated_at = now() WHERE id = $1', [id, cents])
    out.notify({ userIds: [r.driver_id], category: 'money', title: 'You got a tip', body: `${firstName(me.name)} tipped you ${formatM(cents)} for ${r.reference}. Thank you for driving well.`, data: rideUrl(id), channels: ['push'] })
  })
  return rideFor(ctx, me, id)
}

/** "PIN at the end": the passenger confirms the trip's total. Short of money: they can top up and try again until it's due. */
export async function payRide(ctx: Ctx, me: UserRow, id: string, pin: string): Promise<Ride> {
  const r = await rideRow(ctx.db, id)
  if (r.passenger_id !== me.id) throw notFound('Ride not found')
  if (r.payment_status !== 'awaiting_pin') throw conflict(r.payment_status === 'paid' ? 'This trip is already paid' : 'Nothing to pay for this ride')
  await checkPin(ctx.db, me, pin)
  await chargeWallet(ctx, id)
  // Paid it themselves: a request to someone else for this trip isn't needed any more.
  await ctx.db.query(`UPDATE ride_pay_requests SET status = 'cancelled', updated_at = now() WHERE ride_id = $1 AND status = 'asked'`, [id])
  return rideFor(ctx, me, id)
}

// ---------- someone else pays ----------
//
// At booking (pay method 'payer'): the payer gets an in-app request and an SMS with a link, and approves with their
// PIN (consent and a balance check; nothing moves). Matching starts only then. Unanswered after payerMinutes, or
// declined: the passenger picks another way to pay, the trip is kept. When the trip ends the payer is charged up to the
// cap (upfront price × payerCapFactor); anything above comes from the passenger's wallet or is the passenger's debt.
// A payer who is short at the end pays nothing: the driver is paid anyway and the PASSENGER owes it.
// After a "PIN at the end" trip the passenger can also ask someone to pay the exact total within the pay window.
// Privacy: the payer sees the passenger's name and the route; the driver never learns there is a payer.

interface Sms { to: string; text: string }
const APP_PAY_LINK = (token: string) => `moqoqo://rides/pay/${token}`
const shareBase = () => process.env.RIDES_SHARE_BASE_URL?.trim().replace(/\/+$/, '') || ''
const capCents = (s: RideSettings, expectedCents: number) => Math.round(expectedCents * Math.max(1, s.payerCapFactor))

async function sendSms(ctx: Ctx, sms: Sms | null, what: string) {
  if (sms?.to) await ctx.notifier.sms.send(sms.to, sms.text).catch((err: Error) => ctx.log.warn({ err: err.message }, `${what} failed`))
}

/** The payer: an active EcoCash person, not the passenger. */
async function findPayer(q: Queryable, me: UserRow, raw: string | undefined): Promise<UserRow> {
  if (!raw?.trim()) throw validation('Enter the EcoCash number of who should pay')
  const msisdn = normalizeMsisdn(raw, 'payerMsisdn')
  if (msisdn === me.msisdn) throw validation('That’s your own number. Choose another way to pay')
  const [u] = await q.query<UserRow>(`SELECT * FROM users WHERE msisdn = $1 AND kind = 'person' AND status = 'active' LIMIT 1`, [msisdn])
  if (!u) throw validation('That number doesn’t have an EcoCash wallet. Ask someone who uses EcoCash')
  return u
}

function payRequestInfo(x: PayRequestRow, payerName: string): RidePayRequestInfo {
  return {
    token: x.token, kind: x.kind, payerName: firstName(payerName || 'EcoCash user'), status: x.status, cap: fromCents(Number(x.cap_cents)),
    paid: fromCents(Number(x.paid_cents)), expiresAt: iso(x.expires_at), appLink: APP_PAY_LINK(x.token), webPath: `/rp/${x.token}`,
  }
}

/** Creates the request (replacing any open one on the ride), tells the payer in the app, and returns the SMS to send after the transaction. */
async function createPayRequest(
  q: Queryable, out: Outbox, r: RideRow, payer: UserRow, asker: UserRow, kind: 'booking' | 'after', cap: number, expiresAt: Date, estimate: number,
): Promise<Sms> {
  await q.query(`UPDATE ride_pay_requests SET status = 'cancelled', updated_at = now() WHERE ride_id = $1 AND status = 'asked'`, [r.id])
  const token = randomBytes(12).toString('hex')
  await q.query(
    'INSERT INTO ride_pay_requests (id, ride_id, token, kind, payer_id, asked_by, cap_cents, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [newId(), r.id, token, kind, payer.id, asker.id, cap, expiresAt],
  )
  const mins = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 60_000))
  const amount = kind === 'booking' ? `about ${formatM(estimate)}, at most ${formatM(cap)}` : formatM(cap)
  const body = `${asker.name} asks you to pay for an EcoCash ride (${routeText(r)}), ${amount}. ${kind === 'booking' ? 'Approve' : 'Pay'} with your PIN within ${mins} min.`
  out.notify({ userIds: [payer.id], category: 'requests', title: 'Pay for a ride?', body, data: { url: `/rides/pay/${token}` }, channels: ['push'] })
  const base = shareBase()
  return { to: payer.msisdn ?? '', text: `EcoCash Super App: ${body} Open: ${APP_PAY_LINK(token)}${base ? ` or ${base}/rp/${token}` : ''}` }
}

/** The ride ended without a trip (cancelled, no driver): open or approved requests close; payers are told nothing was taken. */
async function closePayRequests(q: Queryable, out: Outbox, r: RideRow, text: string) {
  const closed = await q.query<{ payer_id: string; token: string }>(
    `UPDATE ride_pay_requests SET status = 'cancelled', updated_at = now() WHERE ride_id = $1 AND status IN ('asked', 'approved') RETURNING payer_id, token`, [r.id])
  for (const x of closed) out.notify({ userIds: [x.payer_id], category: 'requests', title: 'Ride cancelled', body: text, data: { url: `/rides/pay/${x.token}` }, channels: ['push'] })
}

async function payRequestRow(q: Queryable, token: string, lock = false): Promise<PayRequestRow | null> {
  const [x] = await q.query<PayRequestRow>(`SELECT * FROM ride_pay_requests WHERE token = $1${lock ? ' FOR UPDATE' : ''}`, [token])
  return x ?? null
}

async function toPayRequestViews(q: Queryable, rows: PayRequestRow[]): Promise<RidePayRequestView[]> {
  if (!rows.length) return []
  const s = await getRideSettings(q)
  const rides = await q.query<RideRow>('SELECT * FROM rides WHERE id = ANY($1)', [[...new Set(rows.map((x) => x.ride_id))]])
  const byId = new Map(rides.map((r) => [r.id, r]))
  const users = await getUsers(q, rows.map((x) => x.asked_by))
  return rows.flatMap((x) => {
    const r = byId.get(x.ride_id)
    if (!r) return []
    const open = x.status === 'asked' && new Date(x.expires_at).getTime() > Date.now()
    const v: RidePayRequestView = {
      token: x.token, kind: x.kind, status: x.status, askedBy: users.get(x.asked_by)?.name ?? '', reference: r.reference, rideStatus: r.status,
      rideType: r.ride_type, rideTypeName: typeOf(s, r.ride_type).name, pricing: r.pricing, pickup: pickupOf(r), drop: dropOf(r), stops: stopsOf(r),
      estimate: fromCents(x.kind === 'booking' ? Number(r.fare_cents) + Number(r.stops_cents) : Number(x.cap_cents)),
      cap: fromCents(Number(x.cap_cents)), paid: fromCents(Number(x.paid_cents)), expiresAt: iso(x.expires_at),
      canDecide: open && (x.kind === 'booking' ? r.status === 'awaiting_payer' : r.payment_status === 'awaiting_pin'),
      createdAt: iso(x.created_at),
    }
    if (r.rider_name) v.riderName = r.rider_name
    // The live trip, once they've agreed to pay (the same no-numbers share page).
    if ((x.status === 'approved' || x.status === 'paid' || x.status === 'short') && r.share_token && r.status !== 'cancelled' && r.status !== 'expired') v.sharePath = `/r/${r.share_token}`
    return [v]
  })
}

/** Rides others asked me to pay for: waiting ones first, then the latest. */
async function myPayRequests(q: Queryable, userId: string): Promise<RidePayRequestView[]> {
  const rows = await q.query<PayRequestRow>(
    `SELECT * FROM ride_pay_requests WHERE payer_id = $1 ORDER BY (status = 'asked' AND expires_at > now()) DESC, created_at DESC LIMIT 10`, [userId])
  return toPayRequestViews(q, rows)
}

/** GET /v1/rides/pay/:token: only the person asked to pay can open it. */
export async function payRequestFor(ctx: Ctx, me: UserRow, token: string): Promise<RidePayRequestView> {
  await sweep(ctx)
  const x = await payRequestRow(ctx.db, token)
  if (!x || x.payer_id !== me.id) throw notFound('This pay request isn’t for you')
  return (await toPayRequestViews(ctx.db, [x]))[0]
}

const requestClosed = (x: PayRequestRow) =>
  conflict(x.status === 'approved' ? 'You already approved this' : x.status === 'paid' ? 'You already paid this' : x.status === 'declined' ? 'You said no to this' : 'This request has ended')

/**
 * The payer says yes with their PIN. At booking: consent and a balance check (nothing moves); matching starts now.
 * After a "PIN at the end" trip: the exact total is paid now (short: top up and try again within the time).
 */
export async function approvePayRequest(ctx: Ctx, me: UserRow, token: string, pin: string): Promise<RidePayRequestView> {
  await sweep(ctx)
  const x0 = await payRequestRow(ctx.db, token)
  if (!x0 || x0.payer_id !== me.id) throw notFound('This pay request isn’t for you')
  await checkPin(ctx.db, me, pin)
  const s = await getRideSettings(ctx.db)
  await ctx.tx(async (q, out) => {
    const x = (await payRequestRow(q, token, true))!
    if (x.status !== 'asked') throw requestClosed(x)
    if (new Date(x.expires_at).getTime() <= Date.now()) throw conflict('This request has expired')
    const r = await rideRow(q, x.ride_id, true)
    const asker = (await getUsers(q, [r.passenger_id])).get(r.passenger_id)
    const askerFirst = firstName(asker?.name ?? 'the passenger')
    if (x.kind === 'after') {
      if (r.payment_status !== 'awaiting_pin') throw conflict(r.payment_status === 'paid' ? 'This trip is already paid' : 'This trip doesn’t need paying any more')
      const total = totalCents(r)
      const tx = await move(ctx, q, out, me.id, null, total, `Ride ${r.reference} for ${askerFirst} · ${routeText(r)}`)
      if (r.driver_id) {
        await releaseFunds(ctx, q, out, 'ride_payout', r.driver_id, payoutCents(r),
          `Ride ${r.reference} · ${routeText(r)} (fare ${formatM(total)} less ${Number(r.commission_percent)}% commission)`)
      }
      await q.query(`UPDATE rides SET payment_status = 'paid', pay_due_at = NULL, payer_id = $2, payer_paid_cents = $3, updated_at = now() WHERE id = $1`, [r.id, me.id, total])
      await q.query(`UPDATE ride_pay_requests SET status = 'paid', paid_cents = $2, paid_tx = $3, decided_at = now(), updated_at = now() WHERE id = $1`, [x.id, total, tx])
      out.notify({ userIds: [r.passenger_id], category: 'money', title: 'Trip paid', body: `${firstName(me.name)} paid ${formatM(total)} for ${r.reference} (${routeText(r)}). Rate your driver.`, data: rideUrl(r.id) })
      out.notify({ userIds: [me.id], category: 'money', title: 'Ride paid', body: `You paid ${formatM(total)} for ${askerFirst}’s ride ${r.reference} (${routeText(r)}).`, data: { url: `/rides/pay/${x.token}` }, channels: ['push'] })
      if (r.driver_id) out.notify({ userIds: [r.driver_id], category: 'money', title: 'Fare received', body: `${formatM(payoutCents(r))} for ${r.reference} is in your EcoCash wallet.`, data: rideUrl(r.id), channels: ['push'] })
      return
    }
    if (r.status !== 'awaiting_payer') throw conflict('This ride doesn’t need you any more')
    const expected = Number(r.fare_cents) + Number(r.stops_cents)
    if ((await balanceCents(q, me.id)) < expected) throw new AppError('INSUFFICIENT_FUNDS', `This trip costs about ${formatM(expected)}. Top up your wallet to approve`)
    await q.query(`UPDATE ride_pay_requests SET status = 'approved', decided_at = now(), updated_at = now() WHERE id = $1`, [x.id])
    const next: RideStatus = r.scheduled_for ? 'scheduled' : 'requested'
    await q.query(
      `UPDATE rides SET status = $2, payer_id = $3, consent_at = now(), expires_at = $4, offered_driver_id = NULL, offered_at = NULL, offer_round = 0, updated_at = now() WHERE id = $1`,
      [r.id, next, me.id, new Date((r.scheduled_for ? new Date(r.scheduled_for).getTime() : Date.now()) + s.offerMinutes * 60_000)],
    )
    out.notify({
      userIds: [r.passenger_id], category: 'requests', title: `${firstName(me.name)} will pay`,
      body: `${firstName(me.name)} agreed to pay for ${r.reference}. ${next === 'requested' ? 'We’re finding your driver.' : 'We’ll find your driver before the time.'}`, data: rideUrl(r.id),
    })
    if (next === 'requested') await sendOut(ctx, q, out, await rideRow(q, r.id), s)
  })
  return payRequestFor(ctx, me, token)
}

/** The payer says no. The passenger is told and can pick another way to pay (the trip is kept). */
export async function declinePayRequest(ctx: Ctx, me: UserRow, token: string): Promise<RidePayRequestView> {
  const s = await getRideSettings(ctx.db)
  await ctx.tx(async (q, out) => {
    const x = await payRequestRow(q, token, true)
    if (!x || x.payer_id !== me.id) throw notFound('This pay request isn’t for you')
    if (x.status !== 'asked') throw requestClosed(x)
    await q.query(`UPDATE ride_pay_requests SET status = 'declined', decided_at = now(), updated_at = now() WHERE id = $1`, [x.id])
    const r = await rideRow(q, x.ride_id, true)
    if (x.kind === 'booking' && r.status === 'awaiting_payer') {
      await q.query(`UPDATE rides SET expires_at = now() + make_interval(mins => $2), updated_at = now() WHERE id = $1`, [r.id, s.offerMinutes])
      out.notify({
        userIds: [r.passenger_id], category: 'requests', title: 'Choose another way to pay',
        body: `${firstName(me.name)} can’t pay for ${r.reference}. Open the ride to choose another way to pay; your trip is kept for ${s.offerMinutes} min.`, data: rideUrl(r.id),
      })
    } else {
      out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'Pay for your trip', body: `${firstName(me.name)} can’t pay for ${r.reference}. Pay it with your PIN before the time is up.`, data: rideUrl(r.id) })
    }
  })
  return (await toPayRequestViews(ctx.db, [(await payRequestRow(ctx.db, token))!]))[0]
}

/** While waiting for a payer (or after they said no or didn't answer): pay another way, or ask someone else. */
export async function changePayMethod(ctx: Ctx, me: UserRow, id: string, b: RidePayMethodBody): Promise<Ride> {
  await sweep(ctx)
  const s = await getRideSettings(ctx.db)
  const r0 = await rideRow(ctx.db, id)
  if (r0.passenger_id !== me.id) throw notFound('Ride not found')
  if (r0.status !== 'awaiting_payer') throw conflict(r0.status === 'expired' ? 'This booking has expired. Book again' : 'You can change how to pay only before a driver is being found')
  const expected = Number(r0.fare_cents) + Number(r0.stops_cents)
  let payer: UserRow | null = null
  if (b.payMethod === 'payer') {
    if (!s.payerEnabled) throw validation('Asking someone to pay isn’t available right now')
    payer = await findPayer(ctx.db, me, b.payerMsisdn)
  }
  if (b.payMethod === 'wallet_auto') await checkPin(ctx.db, me, b.pin)
  if ((b.payMethod === 'wallet_auto' || b.payMethod === 'wallet_pin') && !r0.scheduled_for && (await balanceCents(ctx.db, me.id)) < expected) {
    throw new AppError('INSUFFICIENT_FUNDS', `This trip costs about ${formatM(expected)}. Top up your wallet or choose cash`)
  }
  let sms: Sms | null = null
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'awaiting_payer') throw conflict('You can change how to pay only before a driver is being found')
    await q.query(`UPDATE ride_pay_requests SET status = 'cancelled', updated_at = now() WHERE ride_id = $1 AND status = 'asked'`, [id])
    if (payer) {
      await q.query(`UPDATE rides SET pay_method = 'payer', consent_at = NULL, expires_at = $2, updated_at = now() WHERE id = $1`,
        [id, new Date(Date.now() + (s.payerMinutes + s.offerMinutes) * 60_000)])
      sms = await createPayRequest(q, out, r, payer, me, 'booking', capCents(s, expected), new Date(Date.now() + s.payerMinutes * 60_000), expected)
      return
    }
    const next: RideStatus = r.scheduled_for ? 'scheduled' : 'requested'
    await q.query(
      `UPDATE rides SET pay_method = $2, consent_at = $3, status = $4, expires_at = $5, offered_driver_id = NULL, offered_at = NULL, offer_round = 0, updated_at = now() WHERE id = $1`,
      [id, b.payMethod, b.payMethod === 'wallet_auto' ? new Date() : null, next, new Date((r.scheduled_for ? new Date(r.scheduled_for).getTime() : Date.now()) + s.offerMinutes * 60_000)],
    )
    if (next === 'requested') await sendOut(ctx, q, out, await rideRow(q, id), s)
  })
  await sendSms(ctx, sms, 'ride payer sms')
  return rideFor(ctx, me, id)
}

/** After a "PIN at the end" trip: ask someone else to pay the total (within the same pay window). */
export async function askPayerAfter(ctx: Ctx, me: UserRow, id: string, payerMsisdn: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  if (!s.payerEnabled) throw validation('Asking someone to pay isn’t available right now')
  const r0 = await rideRow(ctx.db, id)
  if (r0.passenger_id !== me.id) throw notFound('Ride not found')
  if (r0.payment_status !== 'awaiting_pin') throw conflict(r0.payment_status === 'paid' ? 'This trip is already paid' : 'Nothing to pay for this ride')
  const payer = await findPayer(ctx.db, me, payerMsisdn)
  let sms: Sms | null = null
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.payment_status !== 'awaiting_pin' || !r.pay_due_at || new Date(r.pay_due_at).getTime() <= Date.now()) throw conflict('The time to pay for this trip is up')
    sms = await createPayRequest(q, out, r, payer, me, 'after', totalCents(r), new Date(r.pay_due_at), totalCents(r))
  })
  await sendSms(ctx, sms, 'ride payer sms')
  return rideFor(ctx, me, id)
}

/**
 * The trip ended and someone else agreed to pay: they're charged up to the cap; anything above it comes from the
 * passenger's wallet, or the passenger owes it. Payer short: they pay nothing, the driver is paid anyway, and the
 * passenger owes the whole trip.
 */
async function chargePayer(ctx: Ctx, rideId: string) {
  const r0 = await rideRow(ctx.db, rideId)
  const [x] = await ctx.db.query<PayRequestRow>(
    `SELECT * FROM ride_pay_requests WHERE ride_id = $1 AND kind = 'booking' AND status = 'approved' ORDER BY created_at DESC LIMIT 1`, [rideId])
  if (!x) {
    // No approved payer (shouldn't happen): the passenger pays, as with the wallet.
    try { await chargeWallet(ctx, rideId) } catch { await payDriverAndRecordDebt(ctx, rideId, 'Your wallet didn’t have enough money when the trip ended.') }
    return
  }
  const users = await getUsers(ctx.db, [x.payer_id, r0.passenger_id])
  const payerFirst = firstName(users.get(x.payer_id)?.name ?? 'Your payer')
  const passengerFirst = firstName(users.get(r0.passenger_id)?.name ?? 'the passenger')
  const total = totalCents(r0)
  const part = Math.min(total, Number(x.cap_cents))
  let settled = false
  try {
    await ctx.tx(async (q, out) => {
      const r = await rideRow(q, rideId, true)
      if (r.payment_status !== 'pending') { settled = true; return }
      const tx = await move(ctx, q, out, x.payer_id, null, part, `Ride ${r.reference} for ${passengerFirst} · ${routeText(r)}`)
      await q.query(`UPDATE ride_pay_requests SET status = 'paid', paid_cents = $2, paid_tx = $3, updated_at = now() WHERE id = $1`, [x.id, part, tx])
      await q.query('UPDATE rides SET payer_paid_cents = $2, updated_at = now() WHERE id = $1', [rideId, part])
      out.notify({
        userIds: [x.payer_id], category: 'money', title: 'Ride paid',
        body: `You paid ${formatM(part)} for ${passengerFirst}’s ride ${r.reference} (${routeText(r)}).`, data: { url: `/rides/pay/${x.token}` }, channels: ['push'],
      })
    })
  } catch (err) {
    ctx.log.info({ err: (err as Error).message, ride: rideId }, 'ride payer short: the passenger owes it')
    await ctx.db.query(`UPDATE ride_pay_requests SET status = 'short', updated_at = now() WHERE id = $1 AND status = 'approved'`, [x.id])
    void ctx.notifier.send({
      userIds: [x.payer_id], category: 'money', title: 'Ride not paid',
      body: `Your wallet didn’t have enough to pay for ${passengerFirst}’s ride ${r0.reference}. Nothing was taken from you; ${passengerFirst} owes it.`,
      data: { url: `/rides/pay/${x.token}` }, channels: ['push'],
    })
    await payDriverAndRecordDebt(ctx, rideId, `${payerFirst}’s wallet didn’t have enough money when the trip ended, so the driver was paid and you owe it.`)
    return
  }
  if (settled) return
  const rest = total - part
  let restPaid = true
  if (rest > 0) {
    try {
      await ctx.tx((q, out) => move(ctx, q, out, r0.passenger_id, null, rest, `Ride ${r0.reference} · above what ${payerFirst} covers`))
    } catch {
      restPaid = false
    }
  }
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, rideId, true)
    if (r.payment_status !== 'pending') return
    if (r.driver_id) {
      await releaseFunds(ctx, q, out, 'ride_payout', r.driver_id, payoutCents(r),
        `Ride ${r.reference} · ${routeText(r)} (fare ${formatM(total)} less ${Number(r.commission_percent)}% commission)`)
    }
    if (!restPaid) {
      await q.query(`INSERT INTO ride_debts (id, ride_id, user_id, amount_cents, reason) VALUES ($1, $2, $3, $4, $5)`,
        [newId(), r.id, r.passenger_id, rest, `Above what ${payerFirst} covers (${formatM(part)}), and your wallet didn’t have enough.`])
    }
    await q.query(`UPDATE rides SET payment_status = $2, pay_due_at = NULL, updated_at = now() WHERE id = $1`, [r.id, restPaid ? 'paid' : 'debt'])
    const body = rest <= 0
      ? `${payerFirst} paid ${formatM(total)} for ${r.reference} (${routeText(r)}). Rate your driver.`
      : restPaid
        ? `${payerFirst} paid ${formatM(part)} (their limit) for ${r.reference}. The other ${formatM(rest)} came from your wallet.`
        : `${payerFirst} paid ${formatM(part)} (their limit) for ${r.reference}. You owe the other ${formatM(rest)}: pay it in Rides to book again.`
    out.notify({ userIds: [r.passenger_id], category: 'money', title: restPaid ? 'Trip paid' : 'You owe for a ride', body, data: rideUrl(r.id) })
    if (r.driver_id) out.notify({ userIds: [r.driver_id], category: 'money', title: 'Fare received', body: `${formatM(payoutCents(r))} for ${r.reference} is in your EcoCash wallet.`, data: rideUrl(r.id), channels: ['push'] })
  })
}

/** The public page behind the link in the payer's SMS: no names or amounts, just a way into the app. */
export function payRequestPage(token: string, open: boolean): string {
  const head = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="robots" content="noindex"><title>EcoCash Rides · pay request</title><style>body{font-family:system-ui,sans-serif;margin:0;background:#f5f3ff;color:#1f2937}'
    + '.c{max-width:480px;margin:0 auto;padding:20px}.card{background:#fff;border-radius:16px;padding:16px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}'
    + 'h1{font-size:20px;margin:0 0 8px}.m{color:#6b7280;font-size:14px}.b{display:inline-block;background:#5b2c9f;color:#fff;border-radius:999px;padding:12px 18px;text-decoration:none;font-weight:700}</style></head>'
  if (!open) return `${head}<body><div class="c"><div class="card"><h1>This pay request has ended</h1><p class="m">It was answered, cancelled or ran out of time.</p></div></div></body></html>`
  return `${head}<body><div class="c"><div class="card"><h1>Someone asked you to pay for an EcoCash ride</h1>
<p class="m">Open it in the EcoCash Super App to see who asked, the trip and the amount, and to approve with your PIN.</p>
<p><a class="b" href="${esc(APP_PAY_LINK(token))}">Open in EcoCash</a></p></div></div></body></html>`
}

/** Is there an open request behind this token (for the public page)? */
export async function payRequestOpen(q: Queryable, token: string): Promise<boolean> {
  const x = await payRequestRow(q, token)
  return !!x && x.status === 'asked' && new Date(x.expires_at).getTime() > Date.now()
}

export async function payDebt(ctx: Ctx, me: UserRow, debtId: string, pin: string): Promise<{ ok: true }> {
  await checkPin(ctx.db, me, pin)
  await ctx.tx(async (q, out) => {
    const [d] = await q.query<{ id: string; user_id: string; ride_id: string; amount_cents: string | number; status: string; reference: string }>(
      'SELECT d.*, r.reference FROM ride_debts d JOIN rides r ON r.id = d.ride_id WHERE d.id = $1 FOR UPDATE OF d', [debtId])
    if (!d || d.user_id !== me.id) throw notFound('Nothing owed here')
    if (d.status !== 'open') throw conflict('This is already settled')
    const tx = await move(ctx, q, out, me.id, null, Number(d.amount_cents), `Ride ${d.reference} · amount owed`)
    await q.query(`UPDATE ride_debts SET status = 'paid', paid_tx = $2, closed_at = now() WHERE id = $1`, [debtId, tx])
    await q.query(`UPDATE rides SET payment_status = 'paid', updated_at = now() WHERE id = $1 AND payment_status = 'debt'
                   AND NOT EXISTS (SELECT 1 FROM ride_debts WHERE ride_id = $1 AND status = 'open')`, [d.ride_id])
  })
  return { ok: true }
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

// ---------- saved places, trusted contact ----------

export async function savePlace(q: Queryable, me: UserRow, kind: 'home' | 'work', p: RidePlace | null): Promise<{ ok: true }> {
  if (!p) {
    await q.query('DELETE FROM ride_saved_places WHERE user_id = $1 AND kind = $2', [me.id, kind])
    return { ok: true }
  }
  checkPlace(p, kind === 'home' ? 'home' : 'work place')
  await q.query(
    `INSERT INTO ride_saved_places (user_id, kind, name, lat, lng) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, kind) DO UPDATE SET name = $3, lat = $4, lng = $5, updated_at = now()`,
    [me.id, kind, p.name.trim().slice(0, 120) || (kind === 'home' ? 'Home' : 'Work'), p.lat, p.lng],
  )
  return { ok: true }
}

export async function setTrustedContact(q: Queryable, me: UserRow, c: { name: string; msisdn: string } | null): Promise<{ ok: true }> {
  if (!c) {
    await q.query('DELETE FROM ride_trusted_contacts WHERE user_id = $1', [me.id])
    return { ok: true }
  }
  const msisdn = normalizeMsisdn(c.msisdn, 'msisdn')
  if (msisdn === me.msisdn) throw validation('Choose someone else’s number')
  await q.query(
    `INSERT INTO ride_trusted_contacts (user_id, name, msisdn) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET name = $2, msisdn = $3, updated_at = now()`,
    [me.id, c.name.trim().slice(0, 60), msisdn],
  )
  return { ok: true }
}

// ---------- in-ride messages ----------

function canMessage(r: RideRow): boolean {
  if (WITH_DRIVER.includes(r.status)) return true
  return r.status === 'completed' && !!r.completed_at && Date.now() - new Date(r.completed_at).getTime() < MESSAGE_AFTER_MS
}

export async function rideMessages(ctx: Ctx, me: UserRow, id: string): Promise<RideMessage[]> {
  const r = await rideRow(ctx.db, id)
  if (r.passenger_id !== me.id && r.driver_id !== me.id) throw notFound('Ride not found')
  const rows = await ctx.db.query<{ id: string; sender_id: string; text: string; created_at: Date }>(
    'SELECT id, sender_id, text, created_at FROM ride_messages WHERE ride_id = $1 ORDER BY created_at LIMIT 200', [id])
  return rows.map((m) => ({ id: m.id, mine: m.sender_id === me.id, text: m.text, createdAt: iso(m.created_at) }))
}

export async function sendRideMessage(ctx: Ctx, me: UserRow, id: string, text: string): Promise<RideMessage[]> {
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id)
    if (r.passenger_id !== me.id && r.driver_id !== me.id) throw notFound('Ride not found')
    if (!r.driver_id || !canMessage(r)) throw conflict('Messages are open while you have a driver, and for 2 hours after the trip')
    await q.query('INSERT INTO ride_messages (id, ride_id, sender_id, text) VALUES ($1, $2, $3, $4)', [newId(), id, me.id, text.trim().slice(0, 500)])
    const other = r.passenger_id === me.id ? r.driver_id : r.passenger_id
    out.notify({ userIds: [other], category: 'chats', title: `${firstName(me.name)} · ${r.reference}`, body: text.trim().slice(0, 140), data: rideUrl(id), channels: ['push'] })
  })
  return rideMessages(ctx, me, id)
}

// ---------- share link, SOS, trip watch ----------

export async function shareView(ctx: Ctx, token: string): Promise<RideShareView | null> {
  const [r] = await ctx.db.query<RideRow>('SELECT * FROM rides WHERE share_token = $1', [token])
  if (!r || r.status === 'cancelled' || r.status === 'expired') return null
  if (r.completed_at && Date.now() - new Date(r.completed_at).getTime() > SHARE_AFTER_MS) return null
  const view: RideShareView = { reference: r.reference, status: r.status, pickup: pickupOf(r), drop: dropOf(r), stops: stopsOf(r), updatedAt: iso(r.updated_at) }
  if (r.driver_id) {
    const d = await driverRow(ctx.db, r.driver_id)
    const u = (await getUsers(ctx.db, [r.driver_id])).get(r.driver_id)
    if (d && u) {
      view.driver = { name: firstName(u.name), vehicle: vehicleOf(d) }
      if (WITH_DRIVER.includes(r.status) && d.lat != null && d.lng != null) {
        view.driver.position = { lat: Number(d.lat), lng: Number(d.lng) }
        view.driver.etaMinutes = etaMinutes(distanceKm(view.driver.position, r.status === 'in_trip' ? dropOf(r) : pickupOf(r)))
      }
    }
  }
  return view
}

const STATUS_TEXT: Record<RideStatus, string> = {
  awaiting_payer: 'Waiting for the payer to approve', scheduled: 'Booked for later', requested: 'Finding a driver', accepted: 'Driver on the way to the pickup', arrived: 'Driver at the pickup',
  in_trip: 'On the way', completed: 'Arrived', cancelled: 'Cancelled', expired: 'No driver',
}
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** The share-trip page: plain HTML that refreshes itself, with a map link. No phone numbers. */
export function sharePage(v: RideShareView | null): string {
  const head = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="robots" content="noindex"><title>EcoCash Rides · trip</title><style>body{font-family:system-ui,sans-serif;margin:0;background:#f5f3ff;color:#1f2937}'
    + '.c{max-width:480px;margin:0 auto;padding:20px}.card{background:#fff;border-radius:16px;padding:16px;margin:12px 0;box-shadow:0 1px 3px rgba(0,0,0,.08)}'
    + 'h1{font-size:20px;margin:0 0 4px}.m{color:#6b7280;font-size:14px}.b{display:inline-block;background:#5b2c9f;color:#fff;border-radius:999px;padding:10px 16px;text-decoration:none;font-weight:700}'
    + '.plate{border:2px solid #1f2937;border-radius:6px;padding:2px 8px;font-weight:800}</style>'
  if (!v) return `${head}</head><body><div class="c"><div class="card"><h1>This trip link has ended</h1><p class="m">The trip is over or was cancelled.</p></div></div></body></html>`
  const live = WITH_DRIVER.includes(v.status) || v.status === 'requested'
  const pos = v.driver?.position
  const map = pos ? `https://www.openstreetmap.org/?mlat=${pos.lat}&amp;mlon=${pos.lng}#map=16/${pos.lat}/${pos.lng}` : null
  return `${head}${live ? '<meta http-equiv="refresh" content="20">' : ''}</head><body><div class="c">
<div class="card"><div class="m">EcoCash Rides · ${esc(v.reference)}</div><h1>${esc(STATUS_TEXT[v.status])}</h1>
<p class="m">${esc(v.pickup.name)} → ${v.stops.map((s) => esc(s.name) + ' → ').join('')}${esc(v.drop.name)}</p>
${v.driver?.etaMinutes && live ? `<p><b>About ${v.driver.etaMinutes} min</b> ${v.status === 'in_trip' ? 'to the drop-off' : 'to the pickup'}</p>` : ''}</div>
${v.driver ? `<div class="card"><b>${esc(v.driver.name)}</b><p class="m">${esc(`${v.driver.vehicle.colour} ${v.driver.vehicle.make} ${v.driver.vehicle.model}`)} · <span class="plate">${esc(v.driver.vehicle.plate)}</span></p>
${map ? `<a class="b" href="${map}">See the car on a map</a>` : ''}</div>` : ''}
<p class="m">Updated ${esc(new Date(v.updatedAt).toLocaleString('en-GB', { timeZone: 'Africa/Maseru' }))}. This page refreshes by itself.</p></div></body></html>`
}

async function raiseAlert(q: Queryable, r: RideRow, kind: 'sos' | 'deviation' | 'long_stop', by: { id: string; role: 'passenger' | 'driver' } | null, at?: RidePoint) {
  await q.query(
    'INSERT INTO ride_alerts (id, ride_id, kind, raised_by, role, lat, lng) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [newId(), r.id, kind, by?.id ?? null, by?.role ?? null, at?.lat ?? null, at?.lng ?? null],
  )
}

/** SOS: an urgent alert for EcoCash staff, and a message to the passenger's trusted contact (if set). */
export async function sos(ctx: Ctx, me: UserRow, id: string, at?: RidePoint): Promise<{ ok: true; contactTold: boolean }> {
  let contactTold = false
  let sms: { to: string; text: string } | null = null
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id)
    const role = r.passenger_id === me.id ? 'passenger' : r.driver_id === me.id ? 'driver' : null
    if (!role) throw notFound('Ride not found')
    if (at) checkPlace(at, 'location')
    await raiseAlert(q, r, 'sos', { id: me.id, role }, at)
    if (role !== 'passenger') return
    const [c] = await q.query<{ name: string; msisdn: string }>('SELECT name, msisdn FROM ride_trusted_contacts WHERE user_id = $1', [me.id])
    if (!c) return
    const d = r.driver_id ? await driverRow(q, r.driver_id) : null
    const car = d ? ` in a ${d.vehicle_colour} ${d.vehicle_make} ${d.vehicle_model}, plate ${d.vehicle_plate}` : ''
    const where = at ? ` Last location: https://www.openstreetmap.org/?mlat=${at.lat}&mlon=${at.lng}` : ''
    const base = process.env.RIDES_SHARE_BASE_URL?.trim().replace(/\/+$/, '')
    const link = base && r.share_token ? ` Follow the trip: ${base}/r/${r.share_token}` : ''
    const text = `${firstName(me.name)} pressed SOS on EcoCash Rides trip ${r.reference} (${routeText(r)})${car}.${where}${link} Call them, or the police on 123 if you can't reach them.`
    const [u] = await q.query<{ id: string }>(`SELECT id FROM users WHERE msisdn = $1 AND kind = 'person' AND status = 'active'`, [c.msisdn])
    if (u) out.notify({ userIds: [u.id], category: 'security', title: `SOS from ${firstName(me.name)}`, body: text, data: { url: '/rides' }, channels: ['push', 'sms'] })
    else sms = { to: c.msisdn, text: `EcoCash Super App: ${text}` }
    contactTold = true
  })
  const pending = sms as { to: string; text: string } | null
  if (pending) await ctx.notifier.sms.send(pending.to, pending.text).catch((err: Error) => ctx.log.warn({ err: err.message }, 'ride SOS sms failed'))
  return { ok: true, contactTold }
}

/** While a trip runs: note when the car moves, and alert once if it goes far off the straight route. */
async function watchTrip(ctx: Ctx, driverId: string, at: RidePoint) {
  const [r] = await ctx.db.query<RideRow>(`SELECT * FROM rides WHERE driver_id = $1 AND status = 'in_trip' LIMIT 1`, [driverId])
  if (!r) return
  if (r.track_lat == null || r.track_lng == null || distanceKm({ lat: Number(r.track_lat), lng: Number(r.track_lng) }, at) > 0.05) {
    await ctx.db.query('UPDATE rides SET track_lat = $2, track_lng = $3, track_moved_at = now() WHERE id = $1', [r.id, at.lat, at.lng])
  }
  if (r.deviation_alerted_at) return
  const s = await getRideSettings(ctx.db)
  if (offRouteKm(at, routeOf(r)) <= s.deviationKm) return
  await ctx.tx(async (q, out) => {
    const cur = await rideRow(q, r.id, true)
    if (cur.deviation_alerted_at) return
    await q.query('UPDATE rides SET deviation_alerted_at = now() WHERE id = $1', [r.id])
    await raiseAlert(q, cur, 'deviation', null, at)
    out.notify({
      userIds: [cur.passenger_id], category: 'security', title: 'Is everything OK?',
      body: `Your car seems to be off the usual route for ${cur.reference}. If you feel unsafe, open the ride and press SOS.`, data: rideUrl(cur.id), channels: ['push'],
    })
  })
}

// ---------- drivers ----------

async function toDriver(q: Queryable, d: DriverRow): Promise<RideDriver> {
  const st = (await ratings(q, [d.user_id], 'driver')).get(d.user_id)
  const out: RideDriver = {
    status: d.status, online: d.online && d.status === 'approved', licenceNumber: d.licence_number, vehicle: vehicleOf(d),
    seats: d.seats, wantedTypes: pgArray(d.wanted_types) as RideType[], types: typesOf(d),
    rating: st?.rating ?? null, trips: st?.trips ?? 0, commissionOwed: fromCents(Number(d.commission_owed_cents)), createdAt: iso(d.created_at),
  }
  if (d.gender) out.gender = d.gender
  if (d.note) out.note = d.note
  if (d.dest_lat != null && d.dest_lng != null && d.dest_until && new Date(d.dest_until).getTime() > Date.now()) {
    out.destination = { name: d.dest_name ?? '', lat: Number(d.dest_lat), lng: Number(d.dest_lng), until: iso(d.dest_until) }
  }
  return out
}

export async function registerDriver(q: Queryable, me: UserRow, b: RideDriverBody): Promise<RideDriver> {
  if (me.kind !== 'person') throw forbidden('Only personal wallets can drive')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.dateOfBirth) || Number.isNaN(Date.parse(b.dateOfBirth))) throw validation('Enter your date of birth')
  // BRS §6b: drivers must be 21 or older.
  if (ageOn(b.dateOfBirth) < 21) throw validation('Drivers must be 21 or older')
  const year = new Date().getUTCFullYear()
  if (b.vehicle.year < 1980 || b.vehicle.year > year + 1) throw validation('Enter the vehicle’s year')
  if (b.seats < 1 || b.seats > 14) throw validation('Enter the number of passenger seats')
  const wanted = [...new Set(b.wantedTypes)].filter((t) => (RIDE_TYPES as readonly string[]).includes(t))
  if (!wanted.length) throw validation('Choose at least one ride type')
  if (wanted.includes('women') && b.gender !== 'female') throw validation('Women drivers is for women drivers only')
  const existing = await driverRow(q, me.id)
  if (existing && (existing.status === 'approved' || existing.status === 'suspended')) throw conflict(existing.status === 'approved' ? 'You’re already an approved driver' : 'Your driver account is suspended. Contact EcoCash')
  const s = await getRideSettings(q)
  const given = new Map(b.items.map((x) => [x.key, x]))
  const licenceUpload = given.get('licence_front')?.uploadId ?? null
  const discUpload = given.get('disc')?.uploadId ?? null
  const plate = b.vehicle.plate.trim().toUpperCase()
  await q.query(
    `INSERT INTO ride_drivers (user_id, status, date_of_birth, licence_number, vehicle_make, vehicle_model, vehicle_colour, vehicle_plate, vehicle_year,
       licence_upload, disc_upload, gender, seats, wanted_types, types)
     VALUES ($1, 'pending', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, '{}')
     ON CONFLICT (user_id) DO UPDATE SET status = 'pending', date_of_birth = $2, licence_number = $3, vehicle_make = $4, vehicle_model = $5,
       vehicle_colour = $6, vehicle_plate = $7, vehicle_year = $8, licence_upload = $9, disc_upload = $10, gender = $11, seats = $12, wanted_types = $13,
       types = '{}', note = NULL, decided_at = NULL, updated_at = now()`,
    [me.id, b.dateOfBirth, b.licenceNumber.trim(), b.vehicle.make.trim(), b.vehicle.model.trim(), b.vehicle.colour.trim(), plate, b.vehicle.year,
      licenceUpload, discUpload, b.gender, b.seats, wanted],
  )
  // A new application gives everything again; items from an earlier, rejected application are replaced.
  await q.query('DELETE FROM ride_driver_items WHERE user_id = $1', [me.id])
  await saveDriverItems(q, me.id, s.driverItems, wanted, b.items, 'register')
  await q.query('UPDATE ride_drivers SET items_since = now() WHERE user_id = $1', [me.id])
  return toDriver(q, (await driverRow(q, me.id))!)
}

async function requireApproved(q: Queryable, me: UserRow): Promise<DriverRow> {
  const d = await driverRow(q, me.id)
  if (!d) throw forbidden('Register as a driver first')
  if (d.status !== 'approved') throw forbidden(d.status === 'pending' ? 'EcoCash is still checking your documents' : d.status === 'suspended' ? 'Your driver account is suspended' : 'Your driver application was not approved')
  return d
}

/** The driver's ride types for item rules: approved types once approved, else the types they asked for. */
const itemTypesOf = (d: DriverRow): RideType[] => (d.status === 'approved' && typesOf(d).length ? typesOf(d) : (pgArray(d.wanted_types) as RideType[]))

async function driverNeeds(q: Queryable, d: DriverRow, s: RideSettings) {
  return neededItems(q, d, s.driverItems, itemTypesOf(d), s.newItemGraceDays, s.expiryReminderDays)
}

/** The driver gives or replaces items (newly required, rejected, renewed documents) without a new application. */
export async function updateDriverItems(q: Queryable, me: UserRow, items: RideDriverBody['items']): Promise<RideDriverHome['needed']> {
  const d = await driverRow(q, me.id)
  if (!d) throw forbidden('Register as a driver first')
  if (!items.length) throw validation('Add the item')
  const s = await getRideSettings(q)
  await saveDriverItems(q, me.id, s.driverItems, itemTypesOf(d), items, 'update')
  const lic = items.find((x) => x.key === 'licence_front')?.uploadId
  const disc = items.find((x) => x.key === 'disc')?.uploadId
  if (lic) await q.query('UPDATE ride_drivers SET licence_upload = $2 WHERE user_id = $1', [me.id, lic])
  if (disc) await q.query('UPDATE ride_drivers SET disc_upload = $2 WHERE user_id = $1', [me.id, disc])
  return driverNeeds(q, (await driverRow(q, me.id))!, s)
}

/** The car's front photo, for the passenger and driver of a ride with a driver. Nothing else of the driver's is served. */
export async function carPhotoFor(ctx: Ctx, me: UserRow, rideId: string): Promise<string | null> {
  const r = await rideRow(ctx.db, rideId)
  if ((r.passenger_id !== me.id && r.driver_id !== me.id) || !r.driver_id) throw notFound('Photo not found')
  return driverItemUpload(ctx.db, r.driver_id, CAR_PHOTO_KEY)
}

/** Portal: one item's file (licence, disc, selfie, car photos…). */
export async function adminDriverItemFile(q: Queryable, userId: string, key: string): Promise<string | null> {
  return driverItemUpload(q, userId, key)
}

/** Portal: reject one item with a reason; the driver replaces just that one (approved drivers get the grace period). */
export async function adminRejectDriverItem(ctx: Ctx, userId: string, key: string, reason: string): Promise<{ label: string; driver: string }> {
  const s = await getRideSettings(ctx.db)
  const def = s.driverItems.find((x) => x.key === key)
  const label = def?.label.en ?? key
  await ctx.tx(async (q, out) => {
    await rejectDriverItem(q, userId, key, reason)
    out.notify({
      userIds: [userId], category: 'requests', title: 'Replace a driver document', data: { url: '/rides/driver' },
      body: `EcoCash couldn’t accept your ${label.toLowerCase()}: ${reason}. Upload a new one in Rides › Driver${s.newItemGraceDays ? ` within ${s.newItemGraceDays} days` : ''}.`,
    })
  })
  const u = (await getUsers(ctx.db, [userId])).get(userId)
  return { label, driver: u?.name ?? userId }
}

/** A driver's earnings: fares less commission, plus tips and late-cancellation fees. */
async function earnings(q: Queryable, userId: string): Promise<RideEarnings> {
  // Lesotho midnight, start of the week (Monday) and month, as UTC instants.
  const now = lesotho(new Date())
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 2 * 3_600_000
  const week = day - ((now.getUTCDay() + 6) % 7) * 86_400_000
  const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 2 * 3_600_000
  const earned = `CASE WHEN status = 'completed' THEN COALESCE(final_cents, fare_cents + stops_cents) - commission_cents + tip_cents ELSE cancel_fee_cents END`
  const at = `COALESCE(completed_at, cancelled_at)`
  const [r] = await q.query<Record<string, string | number | null>>(
    `SELECT
       sum(${earned}) FILTER (WHERE ${at} >= $2) AS today, count(*) FILTER (WHERE status = 'completed' AND completed_at >= $2) AS trips_today,
       sum(${earned}) FILTER (WHERE ${at} >= $3) AS week, count(*) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS trips_week,
       sum(${earned}) FILTER (WHERE ${at} >= $4) AS month, count(*) FILTER (WHERE status = 'completed' AND completed_at >= $4) AS trips_month,
       sum(tip_cents) FILTER (WHERE completed_at >= $3) AS tips_week
     FROM rides WHERE driver_id = $1 AND (status = 'completed' OR (status = 'cancelled' AND cancel_fee_cents > 0)) AND ${at} >= $5`,
    [userId, new Date(day), new Date(week), new Date(month), new Date(Math.min(week, month))],
  )
  return {
    today: fromCents(Number(r?.today ?? 0)), week: fromCents(Number(r?.week ?? 0)), month: fromCents(Number(r?.month ?? 0)),
    tripsToday: Number(r?.trips_today ?? 0), tripsWeek: Number(r?.trips_week ?? 0), tripsMonth: Number(r?.trips_month ?? 0),
    tipsWeek: fromCents(Number(r?.tips_week ?? 0)),
  }
}

export async function driverHome(ctx: Ctx, me: UserRow): Promise<RideDriverHome> {
  await sweep(ctx)
  const s = await getRideSettings(ctx.db)
  const d = await driverRow(ctx.db, me.id)
  const rows = d ? await ctx.db.query<RideRow>('SELECT * FROM rides WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 20', [me.id]) : []
  const rides = await toRides(ctx.db, rows, me.id, s)
  const limit = Math.round(s.driverDebtLimit * 100)
  const needed = d && d.status === 'approved' ? await driverNeeds(ctx.db, d, s) : []
  return {
    needed,
    itemDefs: s.driverItems,
    driver: d ? await toDriver(ctx.db, d) : null,
    earnings: d ? await earnings(ctx.db, me.id) : { today: 0, week: 0, month: 0, tripsToday: 0, tripsWeek: 0, tripsMonth: 0, tipsWeek: 0 },
    current: rides.find((r) => WITH_DRIVER.includes(r.status) || r.paymentStatus === 'awaiting_pin') ?? null,
    recent: rides.filter((r) => !WITH_DRIVER.includes(r.status)),
    commissionPercent: s.commissionPercent,
    debtLimit: s.driverDebtLimit,
    canGoOnline: !d || (Number(d.commission_owed_cents) <= limit && !needed.some((n) => n.blocking)),
    acceptSeconds: s.acceptSeconds,
  }
}

export async function setOnline(q: Queryable, me: UserRow, online: boolean, at?: RidePoint): Promise<RideDriver> {
  const d = await requireApproved(q, me)
  if (online) {
    const s = await getRideSettings(q)
    if (Number(d.commission_owed_cents) > Math.round(s.driverDebtLimit * 100)) {
      throw forbidden(`Pay the ${formatM(Number(d.commission_owed_cents))} you owe EcoCash from cash trips to go online`)
    }
    const blocking = (await driverNeeds(q, d, s)).filter((n) => n.blocking)
    if (blocking.length) throw forbidden(`To go online, give EcoCash: ${blocking.map((n) => n.label.en.toLowerCase() + (n.why === 'expired' ? ' (expired)' : n.why === 'rejected' ? ' (replace it)' : '')).join(', ')}`)
  }
  if (at) checkPlace(at, 'location')
  await q.query(
    `UPDATE ride_drivers SET online = $2, lat = COALESCE($3, lat), lng = COALESCE($4, lng), located_at = CASE WHEN $3::float8 IS NULL THEN located_at ELSE now() END, updated_at = now() WHERE user_id = $1`,
    [me.id, online, at?.lat ?? null, at?.lng ?? null],
  )
  return toDriver(q, (await driverRow(q, me.id))!)
}

export async function updateLocation(ctx: Ctx, me: UserRow, at: RidePoint): Promise<{ ok: true }> {
  await requireApproved(ctx.db, me)
  checkPlace(at, 'location')
  await ctx.db.query('UPDATE ride_drivers SET lat = $2, lng = $3, located_at = now() WHERE user_id = $1', [me.id, at.lat, at.lng])
  await watchTrip(ctx, me.id, at).catch((err: Error) => ctx.log.warn({ err: err.message }, 'ride trip watch failed'))
  return { ok: true }
}

/** Destination mode: only trips heading towards a place, for a few hours. null switches it off. */
export async function setDestination(q: Queryable, me: UserRow, p: RidePlace | null): Promise<RideDriver> {
  await requireApproved(q, me)
  if (p) checkPlace(p, 'destination')
  await q.query(
    `UPDATE ride_drivers SET dest_name = $2, dest_lat = $3, dest_lng = $4, dest_until = $5, updated_at = now() WHERE user_id = $1`,
    [me.id, p ? p.name.trim().slice(0, 120) || 'Destination' : null, p?.lat ?? null, p?.lng ?? null, p ? new Date(Date.now() + DESTINATION_HOURS * 3_600_000) : null],
  )
  return toDriver(q, (await driverRow(q, me.id))!)
}

/** Pays what the driver owes EcoCash from cash trips and cash deliveries, from their wallet. */
export async function settleCommission(ctx: Ctx, me: UserRow, pin: string): Promise<RideDriver> {
  await checkPin(ctx.db, me, pin)
  await ctx.tx(async (q, out) => {
    const [d] = await q.query<DriverRow>('SELECT * FROM ride_drivers WHERE user_id = $1 FOR UPDATE', [me.id])
    if (!d) throw forbidden('Register as a driver first')
    const owed = Number(d.commission_owed_cents)
    if (owed <= 0) throw conflict('You don’t owe EcoCash anything')
    await move(ctx, q, out, me.id, null, owed, 'Rides · cash balance owed (commission and cash orders)')
    await q.query('UPDATE ride_drivers SET commission_owed_cents = 0, updated_at = now() WHERE user_id = $1', [me.id])
  })
  return toDriver(ctx.db, (await driverRow(ctx.db, me.id))!)
}

/** Trips this online driver can take: the one EcoCash is asking them about (fixed price), and offers near them. */
export async function driverOffers(ctx: Ctx, me: UserRow): Promise<RideOffer[]> {
  await sweep(ctx)
  const d = await requireApproved(ctx.db, me)
  if (!d.online || d.lat == null || d.lng == null) return []
  if ((await busyDriverIds(ctx.db)).has(me.id)) return []
  const s = await getRideSettings(ctx.db)
  const here = { lat: Number(d.lat), lng: Number(d.lng) }
  const cutoff = new Date(Date.now() - s.acceptSeconds * 1000)
  const rows = await ctx.db.query<RideRow>(
    `SELECT * FROM rides r WHERE status = 'requested' AND expires_at > now() AND passenger_id <> $1
       AND ((pricing = 'fixed' AND offered_driver_id = $1 AND offered_at > $2)
         OR (pricing = 'offer' AND NOT EXISTS (SELECT 1 FROM ride_declines x WHERE x.ride_id = r.id AND x.driver_id = $1)))
     ORDER BY created_at LIMIT 50`,
    [me.id, cutoff],
  )
  const near = rows
    .map((r) => ({ r, km: distanceKm(here, pickupOf(r)) }))
    .filter((x) => x.r.pricing === 'fixed' || (x.km <= s.radiusKm && driverFits(s, d, x.r.ride_type) && headingOk(d, pickupOf(x.r), dropOf(x.r))))
    .sort((a, b) => (a.r.pricing === b.r.pricing ? a.km - b.km : a.r.pricing === 'fixed' ? -1 : 1))
  const users = await getUsers(ctx.db, near.map((x) => x.r.passenger_id))
  const stars = await ratings(ctx.db, near.map((x) => x.r.passenger_id), 'passenger')
  return near.map(({ r, km }) => {
    const o: RideOffer = {
      // Never tells the driver someone else pays.
      id: r.id, reference: r.reference, rideType: r.ride_type, pricing: r.pricing, payMethod: r.pay_method === 'payer' ? 'wallet_auto' : r.pay_method,
      pickup: pickupOf(r), drop: dropOf(r), stops: stopsOf(r).length, distanceKm: Number(r.distance_km), toPickupKm: round2(km * ROAD_FACTOR),
      fare: fromCents(totalCents(r)), payout: fromCents(payoutCents(r)), expiresAt: iso(r.expires_at),
      passenger: { name: firstName(users.get(r.passenger_id)?.name ?? 'Passenger'), rating: stars.get(r.passenger_id)?.rating ?? null },
    }
    if (r.rider_name) o.riderName = r.rider_name
    if (r.pricing === 'fixed' && r.offered_at) o.acceptBy = iso(new Date(new Date(r.offered_at).getTime() + s.acceptSeconds * 1000))
    return o
  })
}

export async function declineRide(ctx: Ctx, me: UserRow, id: string): Promise<{ ok: true }> {
  await requireApproved(ctx.db, me)
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    await q.query('INSERT INTO ride_declines (ride_id, driver_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, me.id])
    // Asked about a fixed-price trip: go straight to the next driver.
    if (r.status === 'requested' && r.pricing === 'fixed' && r.offered_driver_id === me.id) await dispatchNext(ctx, q, out, r, await getRideSettings(q))
  })
  return { ok: true }
}

export async function acceptRide(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  await sweep(ctx)
  const s = await getRideSettings(ctx.db)
  let riderSms: Sms | null = null
  await ctx.tx(async (q, out) => {
    const d = await requireApproved(q, me)
    if (!d.online) throw conflict('Go online to take rides')
    const [busy] = await q.query<{ id: string }>(`SELECT id FROM rides WHERE driver_id = $1 AND status = ANY($2) LIMIT 1`, [me.id, WITH_DRIVER])
    if (busy) throw conflict('Finish your current ride first')
    // A courier carrying (or about to collect) a food order can't take a ride until it's delivered.
    const [delivering] = await q.query<{ id: string }>(`SELECT id FROM food_orders WHERE courier_id = $1 AND status IN ('accepted', 'preparing', 'ready', 'picked_up') LIMIT 1`, [me.id])
    if (delivering) throw conflict('Deliver your food order first')
    const cur = await rideRow(q, id)
    if (cur.status === 'requested' && !driverFits(s, d, cur.ride_type)) throw forbidden(`This trip needs a ${typeOf(s, cur.ride_type).name} driver`)
    // Atomic: fixed price — only the driver being asked, within the countdown; offer — the first driver to accept wins.
    const [r] = await q.query<RideRow>(
      `UPDATE rides SET driver_id = $2, status = 'accepted', accepted_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'requested' AND expires_at > now() AND passenger_id <> $2
         AND (pricing = 'offer' OR (offered_driver_id = $2 AND offered_at > $3)) RETURNING *`,
      [id, me.id, new Date(Date.now() - s.acceptSeconds * 1000)],
    )
    if (!r) {
      const now = await rideRow(q, id)
      throw conflict(now.status === 'requested' ? (now.pricing === 'fixed' ? 'Too late: this trip went to another driver' : 'This request has expired') : 'Another driver already took this ride')
    }
    const car = `${d.vehicle_colour} ${d.vehicle_make} ${d.vehicle_model} (${d.vehicle_plate})`
    out.notify({
      userIds: [r.passenger_id], category: 'requests', title: 'Driver on the way',
      body: r.rider_msisdn
        ? `${me.name} is coming for ${r.rider_name ?? 'your rider'} in a ${car}. We sent ${r.rider_name ?? 'them'} the ride code ${r.code} by SMS.`
        : `${me.name} is coming in a ${car}. Your ride code is ${r.code}.`,
      data: rideUrl(id),
    })
    // Booked for someone else: the rider gets the driver, car, plate, ETA, ride code and the trip link by SMS (and in
    // the app if they use EcoCash). Their number is never shown to the driver.
    if (r.rider_msisdn) {
      const booker = (await getUsers(q, [r.passenger_id])).get(r.passenger_id)
      const eta = d.lat != null && d.lng != null ? etaMinutes(distanceKm({ lat: Number(d.lat), lng: Number(d.lng) }, pickupOf(r))) : null
      const base = shareBase()
      const text = `${firstName(booker?.name ?? 'Someone')} booked you an EcoCash ride, ${r.reference} (${routeText(r)}). Driver ${firstName(me.name)}, ${car}`
        + `${eta ? `, about ${eta} min away` : ''}. Your ride code is ${r.code}: tell the driver when you get in.${base && r.share_token ? ` Follow the trip: ${base}/r/${r.share_token}` : ''}`
      riderSms = { to: r.rider_msisdn, text: `EcoCash Super App: ${text}` }
      if (r.rider_user_id && r.rider_user_id !== r.passenger_id) {
        out.notify({ userIds: [r.rider_user_id], category: 'requests', title: 'Your driver is on the way', body: text, data: { url: '/rides' }, channels: ['push'] })
      }
    }
  })
  await sendSms(ctx, riderSms, 'ride rider sms')
  return rideFor(ctx, me, id)
}

async function driverRide(q: Queryable, me: UserRow, id: string): Promise<RideRow> {
  const r = await rideRow(q, id, true)
  if (r.driver_id !== me.id) throw notFound('Ride not found')
  return r
}

export async function arrived(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  await ctx.tx(async (q, out) => {
    const r = await driverRide(q, me, id)
    if (r.status !== 'accepted') throw conflict(`This ride is ${r.status}`)
    await q.query(`UPDATE rides SET status = 'arrived', arrived_at = now(), updated_at = now() WHERE id = $1`, [id])
    out.notify({
      userIds: [r.passenger_id], category: 'requests', title: 'Your driver is here',
      body: `Meet your driver at ${r.pickup_name}. Give them your ride code ${r.code}. Waiting is free for ${s.waitingGraceMinutes} minutes.`, data: rideUrl(id),
    })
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
    const d = await driverRow(q, me.id)
    await q.query(
      `UPDATE rides SET status = 'in_trip', started_at = now(), arrived_at = COALESCE(arrived_at, now()),
         track_lat = $2, track_lng = $3, track_moved_at = now(), updated_at = now() WHERE id = $1`,
      [id, d?.lat ?? null, d?.lng ?? null],
    )
    return false
  })
  if (wrong) {
    await ctx.db.query('UPDATE rides SET code_attempts = code_attempts + 1 WHERE id = $1', [id])
    throw validation('That isn’t the passenger’s ride code')
  }
  return rideFor(ctx, me, id)
}

/**
 * The driver ends the trip. Total = fare + stops + waiting beyond the free minutes. Then payment, by the passenger's
 * choice: taken from the wallet now, the passenger's PIN on their phone, or cash (commission from the driver).
 */
export async function completeTrip(ctx: Ctx, me: UserRow, id: string): Promise<Ride> {
  const s = await getRideSettings(ctx.db)
  const method = await ctx.tx(async (q, out) => {
    const r = await driverRide(q, me, id)
    if (r.status !== 'in_trip') throw conflict(r.status === 'completed' ? 'This trip is already complete' : 'Start the trip with the passenger’s code first')
    if (r.prepaid) {
      // v1 ride: the fare was held at booking. Settle it the old way.
      const payout = Number(r.fare_cents) - Number(r.commission_cents)
      await releaseFunds(ctx, q, out, 'ride_payout', me.id, payout,
        `Ride ${r.reference} · ${routeText(r)} (fare ${formatM(Number(r.fare_cents))} less ${Number(r.commission_percent)}% commission)`)
      await q.query(`UPDATE rides SET status = 'completed', completed_at = now(), final_cents = fare_cents, stops_cents = 0, payment_status = 'paid', updated_at = now() WHERE id = $1`, [id])
      out.notify({ userIds: [r.passenger_id], category: 'money', title: 'Trip complete', body: `You paid ${formatM(Number(r.fare_cents))} for ${r.reference} (${routeText(r)}). Rate your driver.`, data: rideUrl(id) })
      return 'prepaid' as const
    }
    const waitedMin = r.arrived_at && r.started_at ? Math.floor((new Date(r.started_at).getTime() - new Date(r.arrived_at).getTime()) / 60_000) : 0
    const waiting = Math.max(0, waitedMin - s.waitingGraceMinutes) * Math.round(s.waitingPerMinute * 100)
    const total = Number(r.fare_cents) + Number(r.stops_cents) + waiting
    const commission = Math.round((total * Number(r.commission_percent)) / 100)
    // wallet_auto and payer: 'pending' until taken just below.
    const status: RidePaymentStatus = r.pay_method === 'cash' ? 'cash' : r.pay_method === 'wallet_pin' ? 'awaiting_pin' : 'pending'
    await q.query(
      `UPDATE rides SET status = 'completed', completed_at = now(), waiting_cents = $2, final_cents = $3, commission_cents = $4, payment_status = $5,
         pay_due_at = $6, updated_at = now() WHERE id = $1`,
      [id, waiting, total, commission, status, status === 'awaiting_pin' ? new Date(Date.now() + s.payAtEndMinutes * 60_000) : null],
    )
    if (r.pay_method === 'wallet_pin') {
      out.notify({
        userIds: [r.passenger_id], category: 'money', title: 'Confirm your trip payment',
        body: `${r.reference} cost ${formatM(total)}. Open the ride and confirm with your PIN within ${s.payAtEndMinutes} minutes.`, data: rideUrl(id),
      })
    }
    if (r.pay_method === 'cash') {
      out.notify({ userIds: [r.passenger_id], category: 'money', title: 'Pay your driver', body: `${r.reference} cost ${formatM(total)}. Pay your driver in cash. Rate your trip in the app.`, data: rideUrl(id) })
    }
    return r.pay_method
  })
  if (method === 'wallet_auto') {
    try {
      await chargeWallet(ctx, id)
    } catch (err) {
      ctx.log.info({ err: (err as Error).message, ride: id }, 'ride wallet payment failed: recorded as owed')
      await payDriverAndRecordDebt(ctx, id, 'Your wallet didn’t have enough money when the trip ended.')
    }
  }
  if (method === 'payer') await chargePayer(ctx, id)
  if (method === 'cash') {
    const r = await rideRow(ctx.db, id)
    await debitDriverOrOwe(ctx, me.id, Number(r.commission_cents), `${Number(r.commission_percent)}% commission on cash trip ${r.reference}`)
  }
  return rideFor(ctx, me, id)
}

// ---------- the sweep (every few seconds, and on every poll) ----------

let sweeping: Promise<void> | null = null
/** Moves time-based things along: matching, scheduled rides, expiries, overdue PINs, debt reminders, long stops. */
export function sweep(ctx: Ctx): Promise<void> {
  // One sweep at a time; callers that arrive meanwhile share it.
  sweeping ??= runSweep(ctx).finally(() => { sweeping = null })
  return sweeping
}

async function each(ctx: Ctx, ids: { id: string }[], what: string, fn: (id: string) => Promise<void>) {
  for (const { id } of ids) {
    try {
      await fn(id)
    } catch (err) {
      ctx.log.warn({ err: (err as Error).message, ride: id }, `ride ${what} failed`)
    }
  }
}

async function runSweep(ctx: Ctx): Promise<void> {
  const s = await getRideSettings(ctx.db)
  const now = new Date()
  // Scheduled rides whose time is near: they go out now.
  const due = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE status = 'scheduled' AND scheduled_for <= $1 LIMIT 100`, [new Date(now.getTime() + s.scheduleLeadMinutes * 60_000)])
  await each(ctx, due, 'schedule', (id) => ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'scheduled') return
    await q.query(`UPDATE rides SET status = 'requested', expires_at = $2, offered_driver_id = NULL, offered_at = NULL, offer_round = 0, updated_at = now() WHERE id = $1`,
      [id, new Date(Math.max(Date.now(), new Date(r.scheduled_for ?? Date.now()).getTime()) + s.offerMinutes * 60_000)])
    out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'Finding your driver', body: `We’re finding a driver for your booked ride ${r.reference} (${routeText(r)}).`, data: rideUrl(id) })
    await sendOut(ctx, q, out, await rideRow(q, id), s)
  }))
  // Fixed price: the driver being asked ran out of time (or nobody was free): ask the next one.
  const stale = await ctx.db.query<{ id: string }>(
    `SELECT id FROM rides WHERE status = 'requested' AND pricing = 'fixed' AND expires_at > now() AND (offered_at IS NULL OR offered_at <= $1) LIMIT 200`,
    [new Date(now.getTime() - s.acceptSeconds * 1000)],
  )
  await each(ctx, stale, 'dispatch', (id) => ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'requested' || (r.offered_at && new Date(r.offered_at).getTime() > Date.now() - s.acceptSeconds * 1000)) return
    await dispatchNext(ctx, q, out, r, s)
  }))
  // "Someone else pays": requests the payer didn't answer in time. At booking the passenger picks another way to pay.
  const unanswered = await ctx.db.query<{ id: string }>(`SELECT id FROM ride_pay_requests WHERE status = 'asked' AND expires_at <= now() LIMIT 100`)
  await each(ctx, unanswered, 'pay request expiry', (id) => ctx.tx(async (q, out) => {
    const [x] = await q.query<PayRequestRow>('SELECT * FROM ride_pay_requests WHERE id = $1 FOR UPDATE', [id])
    if (!x || x.status !== 'asked' || new Date(x.expires_at).getTime() > Date.now()) return
    await q.query(`UPDATE ride_pay_requests SET status = 'expired', updated_at = now() WHERE id = $1`, [id])
    const r = await rideRow(q, x.ride_id, true)
    if (x.kind !== 'booking' || r.status !== 'awaiting_payer') return
    await q.query(`UPDATE rides SET expires_at = now() + make_interval(mins => $2), updated_at = now() WHERE id = $1`, [r.id, s.offerMinutes])
    const payerName = firstName((await getUsers(q, [x.payer_id])).get(x.payer_id)?.name ?? 'They')
    out.notify({
      userIds: [r.passenger_id], category: 'requests', title: 'Choose another way to pay',
      body: `${payerName} didn’t answer in time for ${r.reference}. Open the ride to choose another way to pay; your trip is kept for ${s.offerMinutes} min.`, data: rideUrl(r.id),
    })
  }))
  // Waiting for a payer, and no other way to pay was chosen in time: the booking ends (nothing was paid).
  const noPayer = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE status = 'awaiting_payer' AND expires_at <= now() LIMIT 100`)
  await each(ctx, noPayer, 'payer expiry', (id) => ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'awaiting_payer' || new Date(r.expires_at).getTime() > Date.now()) return
    await q.query(`UPDATE rides SET status = 'expired', updated_at = now() WHERE id = $1`, [id])
    await closePayRequests(q, out, r, `The ride ${r.reference} wasn’t booked. Nothing was taken from you.`)
    out.notify({ userIds: [r.passenger_id], category: 'requests', title: 'Ride not booked', body: `Nobody agreed to pay for ${r.reference} in time. Nothing was paid. Book again when you’re ready.`, data: rideUrl(id) })
  }))
  // Requests nobody took in time.
  const expired = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE status = 'requested' AND expires_at <= now() ORDER BY expires_at LIMIT 200`)
  await each(ctx, expired, 'expiry', (id) => ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'requested' || new Date(r.expires_at).getTime() > Date.now()) return
    if (r.prepaid) await releaseFunds(ctx, q, out, 'ride_refund', r.passenger_id, Number(r.fare_cents), `Ride ${r.reference} · no driver accepted: fare back`)
    await q.query(`UPDATE rides SET status = 'expired', offered_driver_id = NULL, updated_at = now() WHERE id = $1`, [id])
    await closePayRequests(q, out, r, `No driver took ride ${r.reference}. Nothing was taken from you.`)
    out.notify({
      userIds: [r.passenger_id], category: 'requests', title: 'No driver yet',
      body: `No driver took ${r.reference}. ${r.prepaid ? `${formatM(Number(r.fare_cents))} is back in your wallet` : 'Nothing was paid'}. Try again${r.pricing === 'offer' ? ', maybe with a higher fare' : ''}.`, data: rideUrl(id),
    })
  }))
  // PIN at the end, not given in time: the driver is paid and the passenger owes it.
  const overdue = await ctx.db.query<{ id: string }>(`SELECT id FROM rides WHERE payment_status = 'awaiting_pin' AND pay_due_at <= now() LIMIT 100`)
  await each(ctx, overdue, 'overdue payment', (id) => payDriverAndRecordDebt(ctx, id, 'You didn’t confirm the payment in time.'))
  // A reminder a day after a debt.
  const remind = await ctx.db.query<{ id: string; user_id: string; amount_cents: string | number; reference: string }>(
    `SELECT d.id, d.user_id, d.amount_cents, r.reference FROM ride_debts d JOIN rides r ON r.id = d.ride_id
     WHERE d.status = 'open' AND d.reminded_at IS NULL AND d.created_at <= $1 LIMIT 100`,
    [new Date(now.getTime() - 86_400_000)],
  )
  for (const d of remind) {
    await ctx.tx(async (q, out) => {
      await q.query('UPDATE ride_debts SET reminded_at = now() WHERE id = $1', [d.id])
      out.notify({ userIds: [d.user_id], category: 'money', title: 'Reminder: you owe for a ride', body: `You still owe ${formatM(Number(d.amount_cents))} for ${d.reference}. Pay it in Rides to book again.`, data: { url: '/rides' } })
    }).catch(() => {})
  }
  // Driver documents about to expire: one reminder each.
  await remindExpiringItems(ctx, s.driverItems, s.expiryReminderDays).catch((err: Error) => ctx.log.warn({ err: err.message }, 'ride item reminders failed'))
  // Trip watch: a car standing still too long during a trip.
  const still = await ctx.db.query<{ id: string }>(
    `SELECT id FROM rides WHERE status = 'in_trip' AND stop_alerted_at IS NULL AND track_moved_at <= $1 LIMIT 100`,
    [new Date(now.getTime() - s.longStopMinutes * 60_000)],
  )
  await each(ctx, still, 'long stop', (id) => ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'in_trip' || r.stop_alerted_at) return
    await q.query('UPDATE rides SET stop_alerted_at = now() WHERE id = $1', [id])
    await raiseAlert(q, r, 'long_stop', null, r.track_lat != null && r.track_lng != null ? { lat: Number(r.track_lat), lng: Number(r.track_lng) } : undefined)
    out.notify({
      userIds: [r.passenger_id], category: 'security', title: 'Is everything OK?',
      body: `Your car hasn’t moved for ${s.longStopMinutes} minutes on ${r.reference}. If you feel unsafe, open the ride and press SOS.`, data: rideUrl(id), channels: ['push'],
    })
  }))
}

/** Kept for callers of v1: runs the sweep. */
export async function expireDue(ctx: Ctx): Promise<number> {
  await sweep(ctx)
  return 0
}

export function createRideSweeper(ctx: Ctx, everyMs = 5_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => sweep(ctx).catch((err) => { ctx.log.warn({ err: (err as Error).message }, 'ride sweep failed') })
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

/** A demo driver (Thabo, approved for Express and Comfort, offline near Ha Abia) so the flow can be tried locally. */
export async function ensureDemoDriver(q: Queryable) {
  const [u] = await q.query<{ id: string }>(`SELECT id FROM users WHERE msisdn = '+26662555010' AND kind = 'person'`)
  if (!u) return
  await q.query(
    `INSERT INTO ride_drivers (user_id, status, date_of_birth, licence_number, vehicle_make, vehicle_model, vehicle_colour, vehicle_plate, vehicle_year,
       online, lat, lng, located_at, decided_at, gender, seats, wanted_types, types)
     VALUES ($1, 'approved', '1990-04-12', 'LS-DL-204518', 'Toyota', 'Corolla', 'Silver', 'A 1234 B', 2016, false, -29.3290, 27.4900, now(), now(),
       'male', 4, '{express,comfort}', '{express,comfort}')
     ON CONFLICT (user_id) DO NOTHING`,
    [u.id],
  )
  // A v1 demo row: give it the v2 profile once.
  await q.query(`UPDATE ride_drivers SET gender = 'male', wanted_types = '{express,comfort}', types = '{express,comfort}' WHERE user_id = $1 AND gender IS NULL AND vehicle_plate = 'A 1234 B'`, [u.id])
}

// ---------- portal ----------

async function toAdminDrivers(q: Queryable, rows: DriverRow[]): Promise<AdminRideDriver[]> {
  const users = await getUsers(q, rows.map((d) => d.user_id))
  const s = await getRideSettings(q)
  const out: AdminRideDriver[] = []
  for (const d of rows) {
    const u = users.get(d.user_id)
    const birth = dob(d.date_of_birth)
    const base = await toDriver(q, d)
    const a: AdminRideDriver = {
      ...base, userId: d.user_id, name: u?.name ?? '', msisdn: u?.msisdn ?? '', dateOfBirth: birth, age: ageOn(birth),
      hasLicencePhoto: !!d.licence_upload, hasDiscPhoto: !!d.disc_upload,
      items: await adminDriverItems(q, d.user_id, s.driverItems, itemTypesOf(d)),
    }
    if (d.lat != null && d.lng != null && d.located_at) a.located = { lat: Number(d.lat), lng: Number(d.lng), at: iso(d.located_at) }
    out.push(a)
  }
  return out
}

export async function adminDrivers(q: Queryable, status: RideDriverStatus | null): Promise<{ items: AdminRideDriver[]; counts: Record<string, number> }> {
  const rows = await q.query<DriverRow>(
    `SELECT * FROM ride_drivers WHERE ($1::text IS NULL OR status = $1) ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 500`,
    [status],
  )
  const counts = await q.query<{ status: string; n: string | number }>('SELECT status, count(*) AS n FROM ride_drivers GROUP BY status')
  return { items: await toAdminDrivers(q, rows), counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) }
}

/** Approve (for some ride types), reject, suspend. Approving without types gives every type the driver asked for and fits. */
export async function decideDriver(ctx: Ctx, userId: string, status: 'approved' | 'rejected' | 'suspended', note?: string, types?: RideType[]): Promise<AdminRideDriver> {
  const why = note?.trim() || null
  if (status !== 'approved' && !why) throw validation('Say why, so the driver knows')
  const s = await getRideSettings(ctx.db)
  await ctx.tx(async (q, out) => {
    const d = await driverRow(q, userId)
    if (!d) throw notFound('Driver not found')
    const fits = eligibleTypes(s, d)
    let approvedTypes = typesOf(d)
    if (status === 'approved') {
      approvedTypes = types?.length ? [...new Set(types)] : pgArray(d.wanted_types).filter((t): t is RideType => fits.includes(t as RideType))
      const bad = approvedTypes.filter((t) => !fits.includes(t))
      if (bad.length) throw validation(`This driver doesn’t fit ${bad.map((t) => typeOf(s, t).name).join(', ')} (seats, vehicle year or gender)`)
      if (!approvedTypes.length) throw validation('Choose at least one ride type this driver fits')
      // Everything required for those types must be there and not rejected (e.g. Comfort's interior photo).
      const missing = (await neededItems(q, { user_id: userId, items_since: new Date(0) }, s.driverItems, approvedTypes, 0, 0))
        .filter((n) => n.why !== 'expiring')
      if (missing.length) throw validation(`This driver still needs: ${missing.map((n) => `${n.label.en.toLowerCase()} (${n.why})`).join(', ')}`)
      await approveDriverItems(q, userId)
    }
    await q.query(
      `UPDATE ride_drivers SET status = $2, note = $3, types = $4, online = CASE WHEN $2 = 'approved' THEN online ELSE false END, decided_at = now(), updated_at = now() WHERE user_id = $1`,
      [userId, status, status === 'approved' ? null : why, approvedTypes],
    )
    const names = approvedTypes.map((t) => typeOf(s, t).name).join(', ')
    const text = status === 'approved' ? `You’re approved to drive with EcoCash Rides (${names}). Open Rides › Driver and go online to take trips.`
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

export async function adminRides(q: Queryable, status: RideStatus | 'live' | null, page: number, pageSize: number): Promise<Page<AdminRide> & { counts: Record<string, number> }> {
  const where = status === 'live' ? `status IN ('awaiting_payer', 'requested', 'accepted', 'arrived', 'in_trip')` : '($1::text IS NULL OR status = $1)'
  const params: unknown[] = status === 'live' ? [] : [status]
  const [{ n }] = await q.query<{ n: string | number }>(`SELECT count(*) AS n FROM rides WHERE ${where}`, params)
  const rows = await q.query<RideRow>(
    `SELECT * FROM rides WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, (page - 1) * pageSize],
  )
  const reqs = rows.length
    ? await q.query<PayRequestRow>('SELECT DISTINCT ON (ride_id) * FROM ride_pay_requests WHERE ride_id = ANY($1) ORDER BY ride_id, created_at DESC', [rows.map((r) => r.id)])
    : []
  const reqBy = new Map(reqs.map((x) => [x.ride_id, x]))
  const users = await getUsers(q, [...rows.flatMap((r) => [r.passenger_id, r.driver_id, r.payer_id]), ...reqs.map((x) => x.payer_id)].filter((x): x is string => !!x))
  const counts = await q.query<{ status: string; n: string | number }>('SELECT status, count(*) AS n FROM rides GROUP BY status')
  return {
    items: rows.map((r) => {
      const a: AdminRide = {
        id: r.id, reference: r.reference, status: r.status, rideType: r.ride_type, pricing: r.pricing, payMethod: r.pay_method, paymentStatus: r.payment_status,
        passengerName: users.get(r.passenger_id)?.name ?? '', pickup: pickupOf(r), drop: dropOf(r), distanceKm: Number(r.distance_km),
        fare: fromCents(Number(r.fare_cents)), total: fromCents(totalCents(r)), tip: fromCents(Number(r.tip_cents)),
        commission: r.status === 'completed' ? fromCents(Number(r.commission_cents)) : 0, refunded: fromCents(Number(r.refunded_cents)),
        night: r.night, createdAt: iso(r.created_at),
      }
      if (r.driver_id) a.driverName = users.get(r.driver_id)?.name ?? ''
      if (r.rider_name) a.riderName = r.rider_name
      const x = reqBy.get(r.id)
      const payerId = r.payer_id ?? x?.payer_id
      if (payerId) {
        a.payerName = users.get(payerId)?.name ?? ''
        if (x) a.payerStatus = x.status
        a.payerPaid = fromCents(Number(r.payer_paid_cents))
      }
      if (r.scheduled_for) a.scheduledFor = iso(r.scheduled_for)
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

/** Admin cancels an open ride (e.g. after a complaint). Nothing was paid (v1 prepaid rides get their fare back). */
export async function adminCancelRide(ctx: Ctx, id: string, reason: string): Promise<void> {
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (!ACTIVE.includes(r.status) && r.status !== 'scheduled') throw conflict(`This ride is ${r.status}`)
    if (r.prepaid) await releaseFunds(ctx, q, out, 'ride_refund', r.passenger_id, Number(r.fare_cents), `Ride ${r.reference} · cancelled by EcoCash: fare back`)
    await q.query(`UPDATE rides SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', cancel_reason = $2, offered_driver_id = NULL, updated_at = now() WHERE id = $1`, [id, reason])
    await closePayRequests(q, out, r, `EcoCash cancelled ride ${r.reference}. Nothing was taken from you.`)
    out.notify({ userIds: [r.passenger_id, ...(r.driver_id ? [r.driver_id] : [])], category: 'requests', title: 'Ride cancelled', body: `EcoCash cancelled ${r.reference}: ${reason}. Nothing was charged.`, data: rideUrl(id) })
  })
}

/** Admin refunds part or all of a paid trip to the passenger (complaints). EcoCash pays it; the driver keeps their share. */
export async function adminRefundRide(ctx: Ctx, id: string, amount: number, reason: string): Promise<void> {
  const cents = paymentCents(amount, 'amount')
  await ctx.tx(async (q, out) => {
    const r = await rideRow(q, id, true)
    if (r.status !== 'completed') throw conflict('Only completed trips can be refunded. Cancel open ones instead')
    if (r.payment_status === 'debt') throw conflict('The passenger hasn’t paid this trip. Waive the amount owed instead')
    const left = totalCents(r) - Number(r.refunded_cents)
    if (cents > left) throw validation(`At most ${formatM(left)} can still be refunded`)
    await releaseFunds(ctx, q, out, 'ride_refund', r.passenger_id, cents, `Ride ${r.reference} · refund: ${reason}`)
    await q.query(
      `UPDATE rides SET refunded_cents = refunded_cents + $2, payment_status = CASE WHEN refunded_cents + $2 >= $3 THEN 'refunded' ELSE payment_status END, updated_at = now() WHERE id = $1`,
      [id, cents, totalCents(r)],
    )
    out.notify({ userIds: [r.passenger_id], category: 'money', title: 'Ride refund', body: `EcoCash refunded ${formatM(cents)} for ${r.reference}: ${reason}.`, data: rideUrl(id) })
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

export async function adminAlerts(q: Queryable, status: 'open' | 'closed' | null): Promise<AdminRideAlert[]> {
  const rows = await q.query<{ id: string; ride_id: string; kind: AdminRideAlert['kind']; raised_by: string | null; role: 'passenger' | 'driver' | null; lat: number | null; lng: number | null; status: 'open' | 'closed'; resolution: string | null; created_at: Date; reference: string; ride_status: RideStatus; passenger_id: string; driver_id: string | null }>(
    `SELECT a.*, r.reference, r.status AS ride_status, r.passenger_id, r.driver_id FROM ride_alerts a JOIN rides r ON r.id = a.ride_id
     WHERE ($1::text IS NULL OR a.status = $1) ORDER BY (a.kind = 'sos') DESC, a.created_at DESC LIMIT 200`,
    [status],
  )
  const users = await getUsers(q, rows.flatMap((r) => [r.passenger_id, r.driver_id, r.raised_by]).filter((x): x is string => !!x))
  const driverIds = [...new Set(rows.map((r) => r.driver_id).filter((x): x is string => !!x))]
  const plates = new Map((driverIds.length ? await q.query<{ user_id: string; vehicle_plate: string }>('SELECT user_id, vehicle_plate FROM ride_drivers WHERE user_id = ANY($1)', [driverIds]) : []).map((d) => [d.user_id, d.vehicle_plate]))
  return rows.map((r) => {
    const p = users.get(r.passenger_id)
    const a: AdminRideAlert = {
      id: r.id, rideId: r.ride_id, rideReference: r.reference, rideStatus: r.ride_status, kind: r.kind,
      passengerName: p?.name ?? '', passengerMsisdn: p?.msisdn ?? '', status: r.status, createdAt: iso(r.created_at),
    }
    if (r.raised_by) a.raisedBy = users.get(r.raised_by)?.name ?? ''
    if (r.role) a.role = r.role
    if (r.lat != null && r.lng != null) a.position = { lat: Number(r.lat), lng: Number(r.lng) }
    if (r.driver_id) {
      const d = users.get(r.driver_id)
      a.driverName = d?.name ?? ''
      a.driverMsisdn = d?.msisdn ?? ''
      const plate = plates.get(r.driver_id)
      if (plate) a.plate = plate
    }
    if (r.resolution) a.resolution = r.resolution
    return a
  })
}

export async function closeAlert(q: Queryable, id: string, resolution: string): Promise<void> {
  const r = await q.query<{ id: string }>(`UPDATE ride_alerts SET status = 'closed', resolution = $2, closed_at = now() WHERE id = $1 AND status = 'open' RETURNING id`, [id, resolution])
  if (!r.length) throw notFound('Open alert not found')
}

export async function adminDebts(q: Queryable, status: 'open' | 'paid' | 'waived' | null): Promise<AdminRideDebt[]> {
  const rows = await q.query<{ id: string; ride_id: string; reference: string; user_id: string; amount_cents: string | number; reason: string; status: AdminRideDebt['status']; note: string | null; created_at: Date; closed_at: Date | null }>(
    `SELECT d.*, r.reference FROM ride_debts d JOIN rides r ON r.id = d.ride_id WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.created_at DESC LIMIT 300`,
    [status],
  )
  const users = await getUsers(q, rows.map((r) => r.user_id))
  return rows.map((d) => {
    const u = users.get(d.user_id)
    const a: AdminRideDebt = {
      id: d.id, rideId: d.ride_id, rideReference: d.reference, userName: u?.name ?? '', msisdn: u?.msisdn ?? '',
      amount: fromCents(Number(d.amount_cents)), reason: d.reason, status: d.status, createdAt: iso(d.created_at),
    }
    if (d.note) a.note = d.note
    if (d.closed_at) a.closedAt = iso(d.closed_at)
    return a
  })
}

/** Writes off what a passenger owes (e.g. after a complaint). The driver keeps what they were paid. */
export async function waiveDebt(ctx: Ctx, id: string, note: string): Promise<void> {
  await ctx.tx(async (q, out) => {
    const [d] = await q.query<{ id: string; user_id: string; ride_id: string; amount_cents: string | number }>(
      `UPDATE ride_debts SET status = 'waived', note = $2, closed_at = now() WHERE id = $1 AND status = 'open' RETURNING id, user_id, ride_id, amount_cents`, [id, note])
    if (!d) throw notFound('Open debt not found')
    const r = await rideRow(q, d.ride_id)
    out.notify({ userIds: [d.user_id], category: 'money', title: 'Nothing to pay', body: `EcoCash cleared the ${formatM(Number(d.amount_cents))} you owed for ${r.reference}.`, data: { url: '/rides' } })
  })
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
  const now = lesotho(new Date())
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 2 * 3_600_000)
  const week = new Date(day.getTime() - ((now.getUTCDay() + 6) % 7) * 86_400_000)
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 2 * 3_600_000)
  const [k] = await q.query<Record<string, string | number | null>>(
    `SELECT
       count(*) FILTER (WHERE status = 'completed' AND completed_at >= $1) AS today,
       count(*) FILTER (WHERE status = 'completed' AND completed_at >= $2) AS week,
       count(*) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS month,
       sum(COALESCE(final_cents, fare_cents)) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS fare_month,
       sum(commission_cents) FILTER (WHERE status = 'completed' AND completed_at >= $3) AS commission_month,
       count(*) FILTER (WHERE status = 'requested' AND expires_at > now()) AS open,
       count(*) FILTER (WHERE status IN ('accepted', 'arrived', 'in_trip')) AS active,
       count(*) FILTER (WHERE status = 'scheduled') AS scheduled
     FROM rides`,
    [day, week, month],
  )
  const [dr] = await q.query<Record<string, string | number | null>>(
    `SELECT count(*) FILTER (WHERE status = 'approved') AS approved, count(*) FILTER (WHERE status = 'pending') AS pending,
       count(*) FILTER (WHERE status = 'approved' AND online AND located_at > $1) AS online, sum(commission_owed_cents) AS owed FROM ride_drivers`,
    [new Date(Date.now() - FRESH_MS)],
  )
  const [rep] = await q.query<{ n: string | number }>(`SELECT count(*) AS n FROM ride_reports WHERE status = 'open'`)
  const [al] = await q.query<{ n: string | number }>(`SELECT count(*) AS n FROM ride_alerts WHERE status = 'open'`)
  const [db] = await q.query<{ n: string | number; c: string | number | null }>(`SELECT count(*) AS n, sum(amount_cents) AS c FROM ride_debts WHERE status = 'open'`)
  const done = await q.query<{ pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number; fare_cents: string | number; final_cents: string | number | null }>(
    `SELECT pickup_lat, pickup_lng, drop_lat, drop_lng, fare_cents, final_cents FROM rides WHERE status = 'completed' AND completed_at >= $1 LIMIT 5000`,
    [new Date(Date.now() - 90 * 86_400_000)],
  )
  const routes = new Map<string, { from: string; to: string; trips: number; cents: number }>()
  for (const r of done) {
    const from = areaName(s, { lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) })
    const to = areaName(s, { lat: Number(r.drop_lat), lng: Number(r.drop_lng) })
    const key = `${from}→${to}`
    const cur = routes.get(key) ?? { from, to, trips: 0, cents: 0 }
    cur.trips++
    cur.cents += Number(r.final_cents ?? r.fare_cents)
    routes.set(key, cur)
  }
  return {
    tripsToday: Number(k.today ?? 0), tripsWeek: Number(k.week ?? 0), tripsMonth: Number(k.month ?? 0),
    fareMonth: fromCents(Number(k.fare_month ?? 0)), commissionMonth: fromCents(Number(k.commission_month ?? 0)),
    onlineDrivers: Number(dr.online ?? 0), approvedDrivers: Number(dr.approved ?? 0), pendingDrivers: Number(dr.pending ?? 0),
    openRequests: Number(k.open ?? 0), activeTrips: Number(k.active ?? 0), scheduled: Number(k.scheduled ?? 0), openReports: Number(rep.n ?? 0),
    openAlerts: Number(al.n ?? 0), openDebts: Number(db.n ?? 0), owedByPassengers: fromCents(Number(db.c ?? 0)), commissionOwedByDrivers: fromCents(Number(dr.owed ?? 0)),
    topRoutes: [...routes.values()].sort((a, b) => b.trips - a.trips).slice(0, 10).map((r) => ({ from: r.from, to: r.to, trips: r.trips, fares: fromCents(r.cents) })),
  }
}
