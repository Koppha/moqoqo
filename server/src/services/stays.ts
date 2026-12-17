// Hotels & stays (mini app). Contract: shared/api.ts "Hotels & stays". Properties (hotels, guest houses, lodges, B&Bs)
// belong to EcoCash merchants and are managed in the portal; guests search by district and dates, book a room type and
// pay the whole stay with the PIN. The money is held outside the wallets (ledger kind 'market', like marketplace escrow)
// and released to the property less ETL's commission when the property checks the guest in with their code, or by the
// sweeper after the auto-release days. Free cancellation until N days before check-in; after that the portal's
// late-cancel share is kept (paid to the property less commission) and the rest goes back.
// Future: a partner / channel-manager adapter could sync real hotels' rooms and prices into these tables.
import type {
  Page, StayAdminProperty, StayAmenity, StayBlock, StayBooking, StayBookingBody, StayBookingStatus, StayHost, StayProperty,
  StayPropertyBody, StayPropertyDetail, StayPropertyType, StayPublicSettings, StayReview, StayRoom, StayRoomBody, StaySearch, StaySettings,
  StaySummary, StayTrips,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, forbidden, notFound, validation } from '../errors'
import { hashSecret, newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import type { Outbox } from '../realtime/outbox'
import { getSetting, setSetting } from './maintenance'
import { requireMerchant as merchantByCode } from './money'
import { checkPin } from './pins'
import { getUsers, toPublicUser, type UserRow } from './users'

// ---------- settings ----------

/** PLACEHOLDERS until ETL confirms commission, fees and the cancellation policy. */
export const DEFAULT_STAYS: StaySettings = {
  enabled: true,
  commissionPercent: 10,
  serviceFee: 0,
  freeCancelDays: 2,
  lateCancelKeptPercent: 100,
  autoReleaseDays: 1,
  maxNights: 30,
  maxRooms: 5,
}

export async function getStaySettings(q: Queryable): Promise<StaySettings> {
  return { ...DEFAULT_STAYS, ...((await getSetting<Partial<StaySettings>>(q, 'stays')) ?? {}) }
}

export async function setStaySettings(q: Queryable, s: StaySettings): Promise<StaySettings> {
  await setSetting(q, 'stays', s)
  return getStaySettings(q)
}

const publicSettings = (s: StaySettings): StayPublicSettings => ({
  enabled: s.enabled, serviceFee: s.serviceFee, lateCancelKeptPercent: s.lateCancelKeptPercent, maxNights: s.maxNights, maxRooms: s.maxRooms,
})

// ---------- dates (Lesotho, UTC+2 all year) ----------

const DAY = 86_400_000
/** Today's date in Lesotho. */
export const maseruToday = (now = new Date()) => new Date(now.getTime() + 2 * 3_600_000).toISOString().slice(0, 10)
const toUtc = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
const addDays = (d: string, n: number) => new Date(toUtc(d) + n * DAY).toISOString().slice(0, 10)
const daysBetween = (a: string, b: string) => Math.round((toUtc(b) - toUtc(a)) / DAY)
const dateStr = (v: Date | string) => (typeof v === 'string' ? v.slice(0, 10) : new Date(v.getTime() - v.getTimezoneOffset() * 60_000).toISOString().slice(0, 10))
/** The nights of a stay: check-in up to the night before check-out. */
const nightsOf = (checkIn: string, checkOut: string) => Array.from({ length: daysBetween(checkIn, checkOut) }, (_, i) => addDays(checkIn, i))
/** Friday and Saturday nights use the weekend price. */
const isWeekendNight = (d: string) => [5, 6].includes(new Date(toUtc(d)).getUTCDay())

const DATE = /^\d{4}-\d{2}-\d{2}$/
function checkDates(checkIn: string, checkOut: string, s: StaySettings, now = new Date()) {
  if (!DATE.test(checkIn) || !DATE.test(checkOut) || Number.isNaN(toUtc(checkIn)) || Number.isNaN(toUtc(checkOut))) throw validation('Choose check-in and check-out dates')
  const n = daysBetween(checkIn, checkOut)
  if (n < 1) throw validation('Check-out must be after check-in')
  if (checkIn < maseruToday(now)) throw validation('Check-in can’t be in the past')
  if (n > s.maxNights) throw validation(`Book up to ${s.maxNights} nights at a time`)
  if (daysBetween(maseruToday(now), checkIn) > 365) throw validation('Book up to a year ahead')
  return n
}

// ---------- rows ----------

interface PropertyRow {
  id: string; owner_id: string; name: string; type: StayPropertyType; district: string; town: string; address: string; lat: number | null; lng: number | null
  phone: string | null; description: string; photos: string[]; amenities: StayAmenity[]; check_in_time: string; check_out_time: string
  free_cancel_days: number | null; published: boolean; created_at: Date
}
interface RoomRow {
  id: string; property_id: string; name: string; adults: number; children: number; beds: string; price_cents: string; weekend_price_cents: string | null
  quantity: number; photos: string[]; enabled: boolean; sort: number
}
interface BookingRow {
  id: string; reference: string; client_id: string; guest_id: string; owner_id: string; property_id: string; room_id: string; property_name: string; room_name: string
  rooms: number; check_in: Date | string; check_out: Date | string; nights: number; adults: number; children: number; guest_name: string; guest_phone: string | null
  requests: string | null; room_total_cents: string; fee_cents: string; total_cents: string; commission_cents: string; free_cancel_days: number; late_kept_percent: number
  status: StayBookingStatus; code: string; code_attempts: number; released: boolean; refunded_cents: string; dispute_reason: string | null; resolution: string | null
  review_rating: number | null; review_comment: string | null; review_hidden: boolean; reviewed_at: Date | null; created_at: Date
}

const toRoom = (r: RoomRow): StayRoom => {
  const room: StayRoom = {
    id: r.id, propertyId: r.property_id, name: r.name, adults: r.adults, children: r.children, beds: r.beds, price: fromCents(Number(r.price_cents)),
    quantity: r.quantity, photos: r.photos ?? [], enabled: r.enabled, sort: r.sort,
  }
  if (r.weekend_price_cents) room.weekendPrice = fromCents(Number(r.weekend_price_cents))
  return room
}

/** One room of this type for these nights, in cents. */
const stayCents = (r: RoomRow, nights: string[]) =>
  nights.reduce((sum, d) => sum + Number(isWeekendNight(d) && r.weekend_price_cents ? r.weekend_price_cents : r.price_cents), 0)

async function ratingsOf(q: Queryable, ids: string[]) {
  const m = new Map<string, { rating: number; n: number }>()
  if (!ids.length) return m
  for (const r of await q.query<{ property_id: string; avg: string | number; n: string | number }>(
    `SELECT property_id, avg(review_rating) AS avg, count(*) AS n FROM stay_bookings
     WHERE property_id = ANY($1) AND review_rating IS NOT NULL AND NOT review_hidden GROUP BY property_id`, [ids],
  )) m.set(r.property_id, { rating: Math.round(Number(r.avg) * 10) / 10, n: Number(r.n) })
  return m
}

async function toProperties(q: Queryable, rows: PropertyRow[], s: StaySettings, withOwner = false): Promise<StayProperty[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const rates = await ratingsOf(q, ids)
  const from = new Map((await q.query<{ property_id: string; min: string }>(
    'SELECT property_id, min(price_cents) AS min FROM stay_rooms WHERE property_id = ANY($1) AND enabled AND quantity > 0 GROUP BY property_id', [ids],
  )).map((r) => [r.property_id, fromCents(Number(r.min))]))
  const owners = withOwner ? await getUsers(q, rows.map((r) => r.owner_id)) : new Map<string, UserRow>()
  return rows.map((r) => {
    const p: StayProperty = {
      id: r.id, name: r.name, type: r.type, district: r.district, town: r.town, address: r.address, description: r.description,
      photos: r.photos ?? [], amenities: r.amenities ?? [], checkInTime: r.check_in_time, checkOutTime: r.check_out_time,
      freeCancelDays: r.free_cancel_days ?? s.freeCancelDays, rating: rates.get(r.id)?.rating ?? null, reviews: rates.get(r.id)?.n ?? 0,
      fromPrice: from.get(r.id) ?? null, published: r.published,
    }
    if (r.lat != null && r.lng != null) { p.lat = Number(r.lat); p.lng = Number(r.lng) }
    if (r.phone) p.phone = r.phone
    const o = owners.get(r.owner_id)
    if (o) p.owner = { id: o.id, name: o.business_name ?? o.name, ...(o.code ? { code: o.code } : {}) }
    return p
  })
}

/** Rooms of each type free on every night of the stay (blocked dates count as none free). */
async function availability(q: Queryable, rooms: RoomRow[], nights: string[], exceptBooking?: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!rooms.length || !nights.length) return out
  const first = nights[0]
  const end = addDays(nights[nights.length - 1], 1)
  const booked = await q.query<{ room_id: string; rooms: number; check_in: Date | string; check_out: Date | string }>(
    `SELECT room_id, rooms, check_in, check_out FROM stay_bookings
     WHERE room_id = ANY($1) AND status <> 'cancelled' AND check_in < $3 AND check_out > $2 AND ($4::text IS NULL OR id <> $4)`,
    [rooms.map((r) => r.id), first, end, exceptBooking ?? null],
  )
  const blocks = await q.query<{ property_id: string; room_id: string | null; from_date: Date | string; to_date: Date | string }>(
    'SELECT property_id, room_id, from_date, to_date FROM stay_blocks WHERE property_id = ANY($1) AND from_date < $3 AND to_date > $2',
    [[...new Set(rooms.map((r) => r.property_id))], first, end],
  )
  for (const r of rooms) {
    if (!r.enabled) { out.set(r.id, 0); continue }
    let free = r.quantity
    for (const d of nights) {
      const blocked = blocks.some((b) => b.property_id === r.property_id && (b.room_id === null || b.room_id === r.id) && dateStr(b.from_date) <= d && dateStr(b.to_date) > d)
      if (blocked) { free = 0; break }
      const taken = booked.filter((b) => b.room_id === r.id && dateStr(b.check_in) <= d && dateStr(b.check_out) > d).reduce((a, b) => a + b.rooms, 0)
      free = Math.min(free, r.quantity - taken)
    }
    out.set(r.id, Math.max(0, free))
  }
  return out
}

const fits = (r: RoomRow, adults: number, children: number, rooms: number) => r.adults * rooms >= adults && (r.adults + r.children) * rooms >= adults + children

// ---------- guests: search and book ----------

export interface StaySearchQuery { district?: string; q?: string; type?: StayPropertyType; checkIn?: string; checkOut?: string; adults?: number; children?: number; rooms?: number; maxPrice?: number; amenities?: StayAmenity[] }

export async function searchStays(q: Queryable, f: StaySearchQuery): Promise<StaySearch> {
  const s = await getStaySettings(q)
  const params: unknown[] = []
  let where = `p.published AND u.status = 'active'`
  if (f.district) { params.push(f.district); where += ` AND p.district = $${params.length}` }
  if (f.type) { params.push(f.type); where += ` AND p.type = $${params.length}` }
  if (f.q?.trim()) { params.push(`%${f.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`); where += ` AND (p.name ILIKE $${params.length} OR p.town ILIKE $${params.length})` }
  const rows = await q.query<PropertyRow>(`SELECT p.* FROM stay_properties p JOIN users u ON u.id = p.owner_id WHERE ${where} ORDER BY p.name LIMIT 200`, params)
  const props = (await toProperties(q, rows, s)).filter((p) => !f.amenities?.length || f.amenities.every((a) => p.amenities.includes(a)))
  const dated = !!(f.checkIn && f.checkOut)
  const nights = dated ? nightsOf(f.checkIn!, f.checkOut!) : []
  if (dated) checkDates(f.checkIn!, f.checkOut!, s)
  const adults = f.adults ?? 1
  const children = f.children ?? 0
  const roomsWanted = f.rooms ?? 1
  const allRooms = props.length ? await q.query<RoomRow>('SELECT * FROM stay_rooms WHERE property_id = ANY($1) AND enabled ORDER BY sort, price_cents', [props.map((p) => p.id)]) : []
  const free = dated ? await availability(q, allRooms, nights) : new Map<string, number>()
  const results = []
  for (const p of props) {
    const rooms = allRooms.filter((r) => r.property_id === p.id && fits(r, adults, children, roomsWanted))
    if (!dated) {
      if (!rooms.length) continue
      if (f.maxPrice && (p.fromPrice ?? Infinity) > f.maxPrice) continue
      results.push({ property: p })
      continue
    }
    const options = rooms.filter((r) => (free.get(r.id) ?? 0) >= roomsWanted).map((r) => ({ r, total: stayCents(r, nights) }))
    if (!options.length) continue
    const best = options.sort((a, b) => a.total - b.total)[0]
    const perNight = fromCents(Math.round(best.total / nights.length))
    if (f.maxPrice && perNight > f.maxPrice) continue
    results.push({ property: p, roomName: best.r.name, perNight, total: fromCents(best.total * roomsWanted), roomsLeft: free.get(best.r.id) ?? 0 })
  }
  results.sort((a, b) => (a.perNight ?? a.property.fromPrice ?? 0) - (b.perNight ?? b.property.fromPrice ?? 0))
  return { results, nights: dated ? nights.length : null, settings: publicSettings(s) }
}

async function propertyRow(q: Queryable, id: string, lock = false): Promise<PropertyRow> {
  const [p] = await q.query<PropertyRow>(`SELECT * FROM stay_properties WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  if (!p) throw notFound('Property not found')
  return p
}

async function reviewsFor(q: Queryable, propertyId: string | null, includeHidden = false, limit = 20): Promise<StayReview[]> {
  const rows = await q.query<BookingRow>(
    `SELECT * FROM stay_bookings WHERE review_rating IS NOT NULL AND ($1::text IS NULL OR property_id = $1) AND ($2 OR NOT review_hidden)
     ORDER BY reviewed_at DESC LIMIT ${limit}`, [propertyId, includeHidden],
  )
  return rows.map((r) => {
    const v: StayReview = { id: r.id, rating: r.review_rating!, guestName: r.guest_name.split(/\s+/)[0], createdAt: iso(r.reviewed_at ?? r.created_at) }
    if (r.review_comment) v.comment = r.review_comment
    if (includeHidden) { v.hidden = r.review_hidden; v.propertyId = r.property_id; v.propertyName = r.property_name }
    return v
  })
}

export async function propertyDetail(q: Queryable, id: string, f: { checkIn?: string; checkOut?: string } = {}): Promise<StayPropertyDetail> {
  const s = await getStaySettings(q)
  const row = await propertyRow(q, id)
  if (!row.published) throw notFound('This place isn’t taking bookings')
  const [p] = await toProperties(q, [row], s)
  const roomRows = await q.query<RoomRow>('SELECT * FROM stay_rooms WHERE property_id = $1 AND enabled ORDER BY sort, price_cents', [id])
  const dated = !!(f.checkIn && f.checkOut)
  if (dated) checkDates(f.checkIn!, f.checkOut!, s)
  const nights = dated ? nightsOf(f.checkIn!, f.checkOut!) : []
  const free = dated ? await availability(q, roomRows, nights) : new Map<string, number>()
  const rooms = roomRows.map((r) => {
    const room = toRoom(r)
    if (dated) { room.available = free.get(r.id) ?? 0; room.stayPrice = fromCents(stayCents(r, nights)) }
    return room
  })
  return { ...p, rooms, reviewList: await reviewsFor(q, id), nights: dated ? nights.length : null, settings: publicSettings(s) }
}

// ---------- bookings ----------

/** Free cancellation lasts until the end of this day (Lesotho). */
const freeUntil = (b: BookingRow) => addDays(dateStr(b.check_in), -b.free_cancel_days - 1)
/** What the guest would get back by cancelling now (cents). */
function refundNow(b: BookingRow, today: string) {
  const total = Number(b.total_cents)
  if (today <= freeUntil(b)) return total
  const kept = Math.round((Number(b.room_total_cents) * b.late_kept_percent) / 100)
  return Math.max(0, Number(b.room_total_cents) - kept)
}

async function toBookings(q: Queryable, rows: BookingRow[], viewerId: string | null, view: 'guest' | 'host' | 'admin'): Promise<StayBooking[]> {
  if (!rows.length) return []
  const props = new Map((await q.query<PropertyRow>('SELECT * FROM stay_properties WHERE id = ANY($1)', [[...new Set(rows.map((r) => r.property_id))]])).map((p) => [p.id, p]))
  const guests = view === 'guest' ? new Map<string, UserRow>() : await getUsers(q, rows.map((r) => r.guest_id))
  const today = maseruToday()
  return rows.map((r) => {
    const p = props.get(r.property_id)!
    const checkIn = dateStr(r.check_in)
    const checkOut = dateStr(r.check_out)
    const total = Number(r.total_cents)
    const commission = Number(r.commission_cents)
    const open = r.status === 'confirmed'
    const canCancel = open && today < checkIn
    const b: StayBooking = {
      id: r.id, reference: r.reference,
      property: { id: p.id, name: r.property_name, town: p.town, address: p.address, checkInTime: p.check_in_time, checkOutTime: p.check_out_time },
      room: { id: r.room_id, name: r.room_name }, rooms: r.rooms, checkIn, checkOut, nights: r.nights, adults: r.adults, children: r.children,
      guestName: r.guest_name, roomTotal: fromCents(Number(r.room_total_cents)), fee: fromCents(Number(r.fee_cents)), total: fromCents(total),
      commission: fromCents(commission), payout: fromCents(Number(r.room_total_cents) - commission), status: r.status,
      freeCancelUntil: canCancel && today <= freeUntil(r) ? freeUntil(r) : null, canCancel,
      refundIfCancelled: canCancel ? fromCents(refundNow(r, today)) : 0, refunded: fromCents(Number(r.refunded_cents)), released: r.released,
      canReview: view === 'guest' && r.review_rating == null && ['checked_in', 'completed'].includes(r.status) && today >= checkOut,
      createdAt: iso(r.created_at),
    }
    if (p.phone) b.property.phone = p.phone
    if (p.lat != null && p.lng != null) { b.property.lat = Number(p.lat); b.property.lng = Number(p.lng) }
    if (p.photos?.[0]) b.property.photo = p.photos[0]
    if (r.requests) b.requests = r.requests
    if (r.dispute_reason) b.disputeReason = r.dispute_reason
    if (r.resolution) b.resolution = r.resolution
    if (r.review_rating != null) b.review = { rating: r.review_rating, ...(r.review_comment ? { comment: r.review_comment } : {}) }
    if (viewerId) b.mine = r.guest_id === viewerId ? 'guest' : 'host'
    if (view === 'guest' && ['confirmed', 'disputed'].includes(r.status) && today < checkOut) b.code = r.code
    if (view !== 'guest') {
      if (r.guest_phone) b.guestPhone = r.guest_phone
      const g = guests.get(r.guest_id)
      if (g) b.guest = toPublicUser(g)
    }
    return b
  })
}

async function bookingRow(q: Queryable, id: string, lock = false): Promise<BookingRow> {
  const [b] = await q.query<BookingRow>(`SELECT * FROM stay_bookings WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  if (!b) throw notFound('Booking not found')
  return b
}

export async function bookingFor(q: Queryable, me: UserRow, id: string): Promise<StayBooking> {
  const b = await bookingRow(q, id)
  if (b.guest_id === me.id) return (await toBookings(q, [b], me.id, 'guest'))[0]
  if (b.owner_id === me.id) return (await toBookings(q, [b], me.id, 'host'))[0]
  throw notFound('Booking not found')
}

export async function myTrips(q: Queryable, me: UserRow): Promise<StayTrips> {
  const rows = await q.query<BookingRow>('SELECT * FROM stay_bookings WHERE guest_id = $1 ORDER BY check_in DESC LIMIT 200', [me.id])
  const all = await toBookings(q, rows, me.id, 'guest')
  const today = maseruToday()
  const upcoming = all.filter((b) => b.checkOut > today && ['confirmed', 'checked_in', 'disputed'].includes(b.status)).sort((a, b) => a.checkIn.localeCompare(b.checkIn))
  return { upcoming, past: all.filter((b) => !upcoming.includes(b)) }
}

const tripUrl = (id: string) => ({ url: `/stays/booking/${id}` })
const hostUrl = { url: '/stays/host' }

export async function bookStay(ctx: Ctx, me: UserRow, b: StayBookingBody): Promise<StayBooking> {
  const [dup] = await ctx.db.query<{ id: string }>('SELECT id FROM stay_bookings WHERE guest_id = $1 AND client_id = $2', [me.id, b.clientId])
  if (dup) return bookingFor(ctx.db, me, dup.id)
  const s = await getStaySettings(ctx.db)
  if (!s.enabled) throw new AppError('VALIDATION', 'Hotel bookings aren’t available right now')
  const n = checkDates(b.checkIn, b.checkOut, s)
  if (!Number.isInteger(b.rooms) || b.rooms < 1 || b.rooms > s.maxRooms) throw validation(`Choose 1 to ${s.maxRooms} rooms`)
  if (!Number.isInteger(b.adults) || b.adults < 1 || !Number.isInteger(b.children) || b.children < 0) throw validation('Say how many guests')
  const guestName = b.guestName.trim()
  if (guestName.length < 2) throw validation('Add the guest’s name')
  const prop = await propertyRow(ctx.db, b.propertyId)
  if (!prop.published) throw notFound('This place isn’t taking bookings')
  if (prop.owner_id === me.id) throw validation('You can’t book your own property')
  await checkPin(ctx.db, me, b.pin)

  const id = await ctx.tx(async (q, out) => {
    // One booking at a time per room type, so two guests can't take the last room.
    const [room] = await q.query<RoomRow>('SELECT * FROM stay_rooms WHERE id = $1 AND property_id = $2 FOR UPDATE', [b.roomId, prop.id])
    if (!room || !room.enabled) throw notFound('This room isn’t available')
    if (!fits(room, b.adults, b.children, b.rooms)) throw validation(`${room.name} sleeps ${room.adults} adult${room.adults === 1 ? '' : 's'}${room.children ? ` and ${room.children} child${room.children === 1 ? '' : 'ren'}` : ''} per room. Add rooms or choose another`)
    const nights = nightsOf(b.checkIn, b.checkOut)
    const free = (await availability(q, [room], nights)).get(room.id) ?? 0
    if (free < b.rooms) throw conflict(free ? `Only ${free} left for these dates` : 'Fully booked for these dates')

    const roomTotal = stayCents(room, nights) * b.rooms
    const fee = Math.round(s.serviceFee * 100)
    const total = roomTotal + fee
    const commission = Math.round((roomTotal * s.commissionPercent) / 100)
    const bookingId = newId()
    const [{ reference }] = await q.query<{ reference: string }>(`SELECT 'ST-' || lpad(nextval('stay_booking_seq')::text, 6, '0') AS reference`)
    await q.query(
      `INSERT INTO stay_bookings (id, reference, client_id, guest_id, owner_id, property_id, room_id, property_name, room_name, rooms, check_in, check_out, nights,
         adults, children, guest_name, guest_phone, requests, room_total_cents, fee_cents, total_cents, commission_cents, free_cancel_days, late_kept_percent, status, code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, 'confirmed', $25)`,
      [bookingId, reference, b.clientId, me.id, prop.owner_id, prop.id, room.id, prop.name, room.name, b.rooms, b.checkIn, b.checkOut, n,
        b.adults, b.children, guestName, b.guestPhone?.trim() || null, b.requests?.trim() || null, roomTotal, fee, total, commission,
        prop.free_cancel_days ?? s.freeCancelDays, s.lateCancelKeptPercent, randomDigits(6)],
    )
    const paid = await ctx.ledger.transfer(q, { kind: 'market', fromUserId: me.id, toUserId: null, amountCents: total, label: `Hotels & stays · ${prop.name} (${reference})` })
    for (const [uid, cents] of paid.balances) out.balance(uid, cents)
    await q.query('UPDATE stay_bookings SET paid_tx = $2 WHERE id = $1', [bookingId, paid.tx.id])
    out.notify({
      userIds: [prop.owner_id], category: 'money', title: 'New booking',
      body: `${guestName} booked ${b.rooms} × ${room.name}, ${b.checkIn} to ${b.checkOut} (${n} night${n === 1 ? '' : 's'}), ${formatM(roomTotal)} (${reference}). Paid when you check them in.`,
      data: hostUrl,
    })
    return bookingId
  })
  return bookingFor(ctx.db, me, id)
}

/** Pays the property its share of `keptCents` of the room total (less the same share of commission). */
async function payProperty(ctx: Ctx, q: Queryable, out: Outbox, b: BookingRow, keptCents: number) {
  const roomTotal = Number(b.room_total_cents)
  if (keptCents <= 0 || roomTotal <= 0) return 0
  const commission = Math.round((Number(b.commission_cents) * keptCents) / roomTotal)
  const payout = keptCents - commission
  if (payout <= 0) return 0
  const r = await ctx.ledger.transfer(q, { kind: 'market_payout', fromUserId: null, toUserId: b.owner_id, amountCents: payout, label: `Hotels & stays · ${b.guest_name} (${b.reference})` })
  for (const [uid, cents] of r.balances) out.balance(uid, cents)
  return payout
}

async function refundGuest(ctx: Ctx, q: Queryable, out: Outbox, b: BookingRow, cents: number) {
  if (cents <= 0) return
  const r = await ctx.ledger.transfer(q, { kind: 'market_refund', fromUserId: null, toUserId: b.guest_id, amountCents: cents, label: `Refund · ${b.property_name} (${b.reference})` })
  for (const [uid, c] of r.balances) out.balance(uid, c)
  await q.query('UPDATE stay_bookings SET refunded_cents = refunded_cents + $2 WHERE id = $1', [b.id, cents])
}

/** Releases the whole stay to the property (check-in, auto-release, or the portal deciding for the property). */
async function release(ctx: Ctx, q: Queryable, out: Outbox, b: BookingRow) {
  if (b.released) return
  const payout = await payProperty(ctx, q, out, b, Number(b.room_total_cents))
  await q.query('UPDATE stay_bookings SET released = true, updated_at = now() WHERE id = $1', [b.id])
  out.notify({ userIds: [b.owner_id], category: 'money', title: 'Booking paid', body: `${formatM(payout)} for ${b.reference} (${b.guest_name}) is in your wallet.`, data: hostUrl })
}

export async function guestAction(ctx: Ctx, me: UserRow, id: string, action: 'cancel' | 'dispute' | 'review', body: { reason?: string; rating?: number; comment?: string } = {}): Promise<StayBooking> {
  await ctx.tx(async (q, out) => {
    const b = await bookingRow(q, id, true)
    if (b.guest_id !== me.id) throw notFound('Booking not found')
    const today = maseruToday()
    const checkIn = dateStr(b.check_in)
    if (action === 'cancel') {
      if (b.status !== 'confirmed' || today >= checkIn) throw conflict('This booking can’t be cancelled in the app any more. Contact the property or EcoCash')
      const back = refundNow(b, today)
      const kept = back === Number(b.total_cents) ? 0 : Math.round((Number(b.room_total_cents) * b.late_kept_percent) / 100)
      await refundGuest(ctx, q, out, b, back)
      await payProperty(ctx, q, out, b, kept)
      await q.query(`UPDATE stay_bookings SET status = 'cancelled', released = true, resolution = $2, updated_at = now() WHERE id = $1`,
        [b.id, kept ? `Cancelled late by the guest: ${b.late_kept_percent}% kept` : 'Cancelled by the guest'])
      out.notify({ userIds: [b.owner_id], category: 'money', title: 'Booking cancelled', body: `${b.guest_name} cancelled ${b.reference} (${checkIn}).`, data: hostUrl })
      return
    }
    if (action === 'dispute') {
      if (b.status !== 'confirmed' || b.released) throw conflict('Report a problem before the stay is paid to the property. Otherwise contact EcoCash support')
      const reason = body.reason?.trim()
      if (!reason) throw validation('Say what went wrong')
      await q.query(`UPDATE stay_bookings SET status = 'disputed', dispute_reason = $2, updated_at = now() WHERE id = $1`, [b.id, reason])
      out.notify({ userIds: [b.owner_id], category: 'money', title: 'Booking disputed', body: `${b.guest_name} reported a problem with ${b.reference}: ${reason}. EcoCash will look into it.`, data: hostUrl })
      return
    }
    // review
    if (!['checked_in', 'completed'].includes(b.status) || today < dateStr(b.check_out)) throw conflict('You can review after your stay')
    if (b.review_rating != null) throw conflict('You already reviewed this stay')
    const rating = body.rating
    if (!rating || !Number.isInteger(rating) || rating < 1 || rating > 5) throw validation('Choose 1 to 5 stars')
    await q.query('UPDATE stay_bookings SET review_rating = $2, review_comment = $3, reviewed_at = now() WHERE id = $1', [b.id, rating, body.comment?.trim() || null])
  })
  return bookingFor(ctx.db, me, id)
}

// ---------- property side (the owning merchant) ----------

export async function hostView(q: Queryable, me: UserRow): Promise<StayHost> {
  const s = await getStaySettings(q)
  const rows = await q.query<PropertyRow>('SELECT * FROM stay_properties WHERE owner_id = $1 ORDER BY name', [me.id])
  if (!rows.length) return { properties: [], arrivals: [], inHouse: [], departures: [], upcoming: [] }
  const props = await toProperties(q, rows, s)
  const ids = rows.map((r) => r.id)
  const rooms = await q.query<RoomRow>('SELECT * FROM stay_rooms WHERE property_id = ANY($1) ORDER BY sort, price_cents', [ids])
  const today = maseruToday()
  const blocks = await q.query<{ id: string; property_id: string; room_id: string | null; from_date: Date | string; to_date: Date | string; reason: string | null }>(
    'SELECT * FROM stay_blocks WHERE property_id = ANY($1) AND to_date > $2 ORDER BY from_date', [ids, today],
  )
  const bookings = await toBookings(q, await q.query<BookingRow>(
    `SELECT * FROM stay_bookings WHERE owner_id = $1 AND status IN ('confirmed', 'checked_in', 'disputed') AND check_out >= $2 ORDER BY check_in LIMIT 300`, [me.id, today],
  ), me.id, 'host')
  return {
    properties: props.map((p) => ({
      ...p,
      rooms: rooms.filter((r) => r.property_id === p.id).map(toRoom),
      blocks: blocks.filter((b) => b.property_id === p.id).map((b): StayBlock => ({ id: b.id, propertyId: b.property_id, roomId: b.room_id, from: dateStr(b.from_date), to: dateStr(b.to_date), ...(b.reason ? { reason: b.reason } : {}) })),
    })),
    arrivals: bookings.filter((b) => b.checkIn <= today && b.checkOut > today && b.status !== 'checked_in'),
    inHouse: bookings.filter((b) => b.status === 'checked_in' && b.checkOut > today),
    departures: bookings.filter((b) => b.checkOut === today),
    upcoming: bookings.filter((b) => b.checkIn > today),
  }
}

/** The property checks the guest in with their 6-digit code (typed, or from the QR moqoqo://stay/<code>): pays the stay. */
export async function checkIn(ctx: Ctx, me: UserRow, rawCode: string): Promise<StayBooking> {
  const code = rawCode.trim().replace(/^moqoqo:\/\/stay\//, '')
  if (!/^\d{6}$/.test(code)) throw validation('Enter the guest’s 6-digit code')
  const today = maseruToday()
  const [found] = await ctx.db.query<BookingRow>(
    `SELECT * FROM stay_bookings WHERE owner_id = $1 AND code = $2 AND status IN ('confirmed', 'checked_in', 'disputed') ORDER BY check_in LIMIT 1`, [me.id, code],
  )
  if (!found) throw notFound('No booking with that code at your property')
  const id = found.id
  await ctx.tx(async (q, out) => {
    const b = await bookingRow(q, id, true)
    if (b.status === 'checked_in') throw conflict(`${b.guest_name} is already checked in`)
    if (b.status === 'disputed') throw conflict('This booking is disputed. EcoCash will decide it')
    if (today < dateStr(b.check_in)) throw conflict(`Check-in for ${b.reference} is on ${dateStr(b.check_in)}`)
    if (today >= dateStr(b.check_out)) throw conflict('This stay has ended')
    await q.query(`UPDATE stay_bookings SET status = 'checked_in', updated_at = now() WHERE id = $1`, [b.id])
    await release(ctx, q, out, b)
    out.notify({ userIds: [b.guest_id], category: 'money', title: 'Checked in', body: `Welcome to ${b.property_name}! Enjoy your stay (${b.reference}).`, data: tripUrl(b.id) })
  })
  return bookingFor(ctx.db, me, id)
}

async function ownBooking(q: Queryable, me: UserRow, id: string): Promise<BookingRow> {
  const b = await bookingRow(q, id, true)
  if (b.owner_id !== me.id) throw notFound('Booking not found')
  return b
}

export async function hostAction(ctx: Ctx, me: UserRow, id: string, action: 'no_show' | 'cancel', body: { reason?: string } = {}): Promise<StayBooking> {
  await ctx.tx(async (q, out) => {
    const b = await ownBooking(q, me, id)
    if (b.status !== 'confirmed') throw conflict(`${b.reference} is ${b.status.replace('_', ' ')}`)
    const today = maseruToday()
    if (action === 'no_show') {
      if (today < dateStr(b.check_in)) throw conflict('A guest can only be a no-show from the check-in date')
      // Like a late cancellation: the late-cancel share is kept, the rest goes back to the guest.
      const kept = Math.round((Number(b.room_total_cents) * b.late_kept_percent) / 100)
      await payProperty(ctx, q, out, b, kept)
      await refundGuest(ctx, q, out, b, Number(b.room_total_cents) - kept)
      await q.query(`UPDATE stay_bookings SET status = 'no_show', released = true, updated_at = now() WHERE id = $1`, [b.id])
      out.notify({ userIds: [b.guest_id], category: 'money', title: 'Marked as no-show', body: `${b.property_name} says you didn’t arrive for ${b.reference}. If that’s wrong, contact EcoCash support.`, data: tripUrl(b.id) })
      return
    }
    // The property cancels: the guest gets everything back.
    const reason = body.reason?.trim()
    if (!reason) throw validation('Tell the guest why')
    await refundGuest(ctx, q, out, b, Number(b.total_cents))
    await q.query(`UPDATE stay_bookings SET status = 'cancelled', released = true, resolution = $2, updated_at = now() WHERE id = $1`, [b.id, `Cancelled by the property: ${reason}`])
    out.notify({ userIds: [b.guest_id], category: 'money', title: 'Booking cancelled', body: `${b.property_name} cancelled ${b.reference}: ${reason}. ${formatM(Number(b.total_cents))} is back in your wallet.`, data: tripUrl(b.id) })
  })
  return bookingFor(ctx.db, me, id)
}

async function ownProperty(q: Queryable, me: UserRow, propertyId: string) {
  const p = await propertyRow(q, propertyId)
  if (p.owner_id !== me.id) throw forbidden('Only the property’s owner can do this')
  return p
}

export async function addBlock(q: Queryable, me: UserRow, b: { propertyId: string; roomId?: string | null; from: string; to: string; reason?: string }): Promise<StayBlock> {
  await ownProperty(q, me, b.propertyId)
  if (!DATE.test(b.from) || !DATE.test(b.to) || b.to <= b.from) throw validation('Choose the dates to close')
  if (b.roomId) {
    const [r] = await q.query<{ id: string }>('SELECT id FROM stay_rooms WHERE id = $1 AND property_id = $2', [b.roomId, b.propertyId])
    if (!r) throw notFound('Room not found')
  }
  const id = newId()
  await q.query('INSERT INTO stay_blocks (id, property_id, room_id, from_date, to_date, reason) VALUES ($1, $2, $3, $4, $5, $6)', [id, b.propertyId, b.roomId ?? null, b.from, b.to, b.reason?.trim() || null])
  return { id, propertyId: b.propertyId, roomId: b.roomId ?? null, from: b.from, to: b.to, ...(b.reason?.trim() ? { reason: b.reason.trim() } : {}) }
}

export async function removeBlock(q: Queryable, me: UserRow, id: string) {
  const [b] = await q.query<{ property_id: string }>('SELECT property_id FROM stay_blocks WHERE id = $1', [id])
  if (!b) throw notFound('Not found')
  await ownProperty(q, me, b.property_id)
  await q.query('DELETE FROM stay_blocks WHERE id = $1', [id])
}

export async function setRoomEnabled(q: Queryable, me: UserRow, roomId: string, enabled: boolean): Promise<StayRoom> {
  const [r] = await q.query<RoomRow>('SELECT * FROM stay_rooms WHERE id = $1', [roomId])
  if (!r) throw notFound('Room not found')
  await ownProperty(q, me, r.property_id)
  const [u] = await q.query<RoomRow>('UPDATE stay_rooms SET enabled = $2 WHERE id = $1 RETURNING *', [roomId, enabled])
  return toRoom(u)
}

// ---------- sweeper ----------

/**
 * Pays stays nobody checked in within the auto-release days of check-in (the guest didn't report a problem), and
 * closes stays that have ended. `now` is for tests.
 */
export async function sweepStays(ctx: Ctx, now = new Date()): Promise<number> {
  const s = await getStaySettings(ctx.db)
  const today = maseruToday(now)
  const due = await ctx.db.query<{ id: string }>(
    `SELECT id FROM stay_bookings WHERE status = 'confirmed' AND NOT released AND check_in <= $1 ORDER BY check_in LIMIT 200`, [addDays(today, -s.autoReleaseDays)],
  )
  let n = 0
  for (const { id } of due) {
    try {
      await ctx.tx(async (q, out) => {
        const b = await bookingRow(q, id, true)
        if (b.status !== 'confirmed' || b.released) return
        await release(ctx, q, out, b)
        await q.query(`UPDATE stay_bookings SET status = 'completed', resolution = coalesce(resolution, 'Paid automatically: the guest didn’t report a problem'), updated_at = now() WHERE id = $1`, [b.id])
        n++
      })
    } catch (err) {
      ctx.log.warn({ err: (err as Error).message, booking: id }, 'stay release failed')
    }
  }
  await ctx.db.query(`UPDATE stay_bookings SET status = 'completed', updated_at = now() WHERE status = 'checked_in' AND check_out <= $1`, [today])
  return n
}

export function createStaySweeper(ctx: Ctx, everyMs = 30 * 60_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => sweepStays(ctx).catch((err) => { ctx.log.warn({ err: (err as Error).message }, 'stays sweep failed'); return 0 })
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

// ---------- portal ----------

const cleanList = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))]

export async function adminProperties(q: Queryable): Promise<StayAdminProperty[]> {
  const s = await getStaySettings(q)
  const rows = await q.query<PropertyRow>('SELECT * FROM stay_properties ORDER BY published DESC, name')
  const props = await toProperties(q, rows, s, true)
  const rooms = rows.length ? await q.query<RoomRow>('SELECT * FROM stay_rooms WHERE property_id = ANY($1) ORDER BY sort, price_cents', [rows.map((r) => r.id)]) : []
  return props.map((p) => ({ ...p, rooms: rooms.filter((r) => r.property_id === p.id).map(toRoom) }))
}

export async function saveProperty(q: Queryable, id: string | null, b: StayPropertyBody): Promise<StayAdminProperty> {
  const owner = await merchantByCode(q, b.ownerCode)
  const values = [
    owner.id, b.name.trim(), b.type, b.district, b.town.trim(), b.address.trim(), b.lat ?? null, b.lng ?? null, b.phone?.trim() || null, b.description.trim(),
    JSON.stringify(cleanList(b.photos)), JSON.stringify([...new Set(b.amenities)]), b.checkInTime, b.checkOutTime, b.freeCancelDays, b.published,
  ]
  if (id) {
    await propertyRow(q, id)
    await q.query(
      `UPDATE stay_properties SET owner_id = $2, name = $3, type = $4, district = $5, town = $6, address = $7, lat = $8, lng = $9, phone = $10, description = $11,
         photos = $12::jsonb, amenities = $13::jsonb, check_in_time = $14, check_out_time = $15, free_cancel_days = $16, published = $17, updated_at = now() WHERE id = $1`,
      [id, ...values],
    )
  } else {
    id = newId()
    await q.query(
      `INSERT INTO stay_properties (id, owner_id, name, type, district, town, address, lat, lng, phone, description, photos, amenities, check_in_time, check_out_time, free_cancel_days, published)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17)`,
      [id, ...values],
    )
  }
  return (await adminProperties(q)).find((p) => p.id === id)!
}

export async function saveRoom(q: Queryable, propertyId: string | null, id: string | null, b: StayRoomBody): Promise<StayRoom> {
  const price = paymentCents(b.price, 'price')
  const weekend = b.weekendPrice ? paymentCents(b.weekendPrice, 'weekend price') : null
  const values = [b.name.trim(), b.adults, b.children, b.beds.trim(), price, weekend, b.quantity, JSON.stringify(cleanList(b.photos)), b.enabled, b.sort]
  if (id) {
    const [r] = await q.query<RoomRow>(
      `UPDATE stay_rooms SET name = $2, adults = $3, children = $4, beds = $5, price_cents = $6, weekend_price_cents = $7, quantity = $8, photos = $9::jsonb, enabled = $10, sort = $11
       WHERE id = $1 RETURNING *`, [id, ...values],
    )
    if (!r) throw notFound('Room not found')
    return toRoom(r)
  }
  await propertyRow(q, propertyId!)
  const [r] = await q.query<RoomRow>(
    `INSERT INTO stay_rooms (id, property_id, name, adults, children, beds, price_cents, weekend_price_cents, quantity, photos, enabled, sort)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12) RETURNING *`, [newId(), propertyId, ...values],
  )
  return toRoom(r)
}

export async function adminBookings(q: Queryable, status: StayBookingStatus | null, page: number, pageSize: number): Promise<Page<StayBooking> & { counts: Record<string, number> }> {
  const where = status ? 'WHERE status = $1' : ''
  const params = status ? [status] : []
  const [{ n }] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM stay_bookings ${where}`, params)
  const rows = await q.query<BookingRow>(`SELECT * FROM stay_bookings ${where} ORDER BY (status = 'disputed') DESC, created_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params)
  const counts: Record<string, number> = { 'status:all': 0 }
  for (const r of await q.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM stay_bookings GROUP BY status')) {
    counts[`status:${r.status}`] = r.n
    counts['status:all'] += r.n
  }
  return { items: await toBookings(q, rows, null, 'admin'), total: n, page, pageSize, counts }
}

/** The portal decides a disputed (or stuck) booking: everything back to the guest, or pay the property. */
export async function resolveBooking(ctx: Ctx, id: string, outcome: 'refund' | 'release', note: string): Promise<StayBooking> {
  await ctx.tx(async (q, out) => {
    const b = await bookingRow(q, id, true)
    if (!['confirmed', 'disputed'].includes(b.status) || b.released) throw conflict(`${b.reference} is already settled`)
    if (outcome === 'refund') {
      await refundGuest(ctx, q, out, b, Number(b.total_cents))
      await q.query(`UPDATE stay_bookings SET status = 'cancelled', released = true, resolution = $2, updated_at = now() WHERE id = $1`, [b.id, `EcoCash: ${note}`])
      out.notify({ userIds: [b.guest_id], category: 'money', title: 'Money back', body: `${b.reference}: ${formatM(Number(b.total_cents))} is back in your wallet. ${note}`, data: tripUrl(b.id) })
      out.notify({ userIds: [b.owner_id], category: 'money', title: 'Booking refunded', body: `EcoCash refunded the guest for ${b.reference}. ${note}`, data: hostUrl })
    } else {
      await release(ctx, q, out, b)
      await q.query(`UPDATE stay_bookings SET status = 'completed', resolution = $2, updated_at = now() WHERE id = $1`, [b.id, `EcoCash: ${note}`])
      out.notify({ userIds: [b.guest_id], category: 'money', title: 'Dispute closed', body: `${b.reference}: EcoCash paid the property. ${note}`, data: tripUrl(b.id) })
    }
  })
  return (await toBookings(ctx.db, [await bookingRow(ctx.db, id)], null, 'admin'))[0]
}

export const adminReviews = (q: Queryable) => reviewsFor(q, null, true, 200)

export async function setReviewHidden(q: Queryable, id: string, hidden: boolean) {
  const r = await q.query('UPDATE stay_bookings SET review_hidden = $2 WHERE id = $1 AND review_rating IS NOT NULL RETURNING id', [id, hidden])
  if (!r.length) throw notFound('Review not found')
}

export async function staySummary(q: Queryable): Promise<StaySummary> {
  const [o] = await q.query<{ bookings: number; nights: string | number; revenue: string; commission: string }>(
    `SELECT count(*)::int AS bookings, COALESCE(sum(nights * rooms), 0) AS nights, COALESCE(sum(total_cents), 0) AS revenue, COALESCE(sum(commission_cents), 0) AS commission
     FROM stay_bookings WHERE status NOT IN ('cancelled') AND created_at > now() - interval '30 days'`,
  )
  const [h] = await q.query<{ held: string; disputes: number }>(
    `SELECT COALESCE(sum(total_cents - refunded_cents) FILTER (WHERE NOT released), 0) AS held, count(*) FILTER (WHERE status = 'disputed')::int AS disputes FROM stay_bookings`,
  )
  const [p] = await q.query<{ properties: number; published: number }>('SELECT count(*)::int AS properties, count(*) FILTER (WHERE published)::int AS published FROM stay_properties')
  const [r] = await q.query<{ rooms: string | number }>(
    'SELECT COALESCE(sum(r.quantity), 0) AS rooms FROM stay_rooms r JOIN stay_properties p ON p.id = r.property_id WHERE r.enabled AND p.published',
  )
  // Occupancy over the last 30 nights: room-nights sold / room-nights on offer.
  const today = maseruToday()
  const from = addDays(today, -30)
  const sold = await q.query<{ check_in: Date | string; check_out: Date | string; rooms: number }>(
    `SELECT check_in, check_out, rooms FROM stay_bookings WHERE status <> 'cancelled' AND check_in < $2 AND check_out > $1`, [from, today],
  )
  const roomNights = sold.reduce((sum, b) => {
    const a = dateStr(b.check_in) > from ? dateStr(b.check_in) : from
    const z = dateStr(b.check_out) < today ? dateStr(b.check_out) : today
    return sum + Math.max(0, daysBetween(a, z)) * b.rooms
  }, 0)
  const capacity = Number(r.rooms) * 30
  return {
    bookings30d: o.bookings, nights30d: Number(o.nights), revenue30d: fromCents(Number(o.revenue)), commission30d: fromCents(Number(o.commission)),
    occupancy30d: capacity ? Math.min(1, roomNights / capacity) : 0, held: fromCents(Number(h.held)), openDisputes: h.disputes,
    properties: p.properties, published: p.published, rooms: Number(r.rooms),
  }
}

// ---------- demo data ----------

const PHOTO = (seed: string) => `https://picsum.photos/seed/${seed}/800/500`

/**
 * Demo servers: two FICTIONAL owners and five FICTIONAL places (no real hotel names), so search and booking can be
 * tried. Runs on every start and changes nothing once done.
 */
export async function ensureDemoStays(q: Queryable) {
  const [done] = await q.query('SELECT 1 FROM stay_properties WHERE demo LIMIT 1')
  if (done) return
  const owners: Record<string, string> = {}
  for (const [code, msisdn, name, business] of [
    ['3001', '+26662888041', "Ntate Lebohang Sello", 'Maluti Hospitality (demo)'],
    ['3002', '+26662888042', "'Me Nthabiseng Mohapi", 'Highlands Lodges (demo)'],
  ] as const) {
    const [u] = await q.query<{ id: string }>('SELECT id FROM users WHERE code = $1', [code])
    if (u) { owners[code] = u.id; continue }
    const { hash, salt } = await hashSecret('1234')
    const id = newId()
    await q.query(
      `INSERT INTO users (id, msisdn, name, role, business_name, code, kyc_tier, pin_hash, pin_salt, created_at)
       VALUES ($1, $2, $3, 'merchant', $4, $5, 2, $6, $7, now() - interval '30 days') ON CONFLICT DO NOTHING`,
      [id, msisdn, name, business, code, hash, salt],
    )
    const [again] = await q.query<{ id: string }>('SELECT id FROM users WHERE code = $1', [code])
    if (!again) return
    owners[code] = again.id
  }
  type Room = [name: string, adults: number, children: number, beds: string, price: number, weekend: number | null, qty: number]
  const places: { owner: string; name: string; type: StayPropertyType; district: string; town: string; address: string; lat: number; lng: number; phone: string; description: string; amenities: StayAmenity[]; seed: string; rooms: Room[] }[] = [
    {
      owner: '3001', name: 'Kingsway Courtyard Hotel', type: 'hotel', district: 'Maseru', town: 'Maseru', address: 'Kingsway, Maseru CBD (demo)', lat: -29.3122, lng: 27.4833, phone: '+266 2231 0000',
      description: 'A demo city hotel close to Pioneer Mall and the government offices. Business rooms, conference hall and a restaurant serving Basotho and international food.',
      amenities: ['wifi', 'parking', 'breakfast', 'restaurant', 'bar', 'conference', 'backup_power', 'airport_shuttle', 'dstv'], seed: 'kingsway-hotel',
      rooms: [['Standard double', 2, 0, '1 queen bed', 1150, 1350, 12], ['Executive king', 2, 1, '1 king bed', 1650, 1850, 6], ['Family suite', 4, 2, '2 double beds', 2200, null, 3]],
    },
    {
      owner: '3001', name: 'Lithabaneng Garden Guest House', type: 'guesthouse', district: 'Maseru', town: 'Maseru', address: 'Lithabaneng, Maseru (demo)', lat: -29.3398, lng: 27.5213, phone: '+266 2232 0000',
      description: 'A quiet demo guest house with a garden, home-cooked breakfast and secure parking, 10 minutes from town.',
      amenities: ['wifi', 'parking', 'breakfast', 'dstv', 'laundry'], seed: 'lithabaneng-gh',
      rooms: [['Single room', 1, 0, '1 single bed', 450, null, 4], ['Double room', 2, 0, '1 double bed', 650, 750, 5]],
    },
    {
      owner: '3001', name: 'Hlotse Riverside Inn', type: 'bnb', district: 'Leribe', town: 'Hlotse', address: 'Main road, Hlotse (demo)', lat: -28.8711, lng: 28.0448, phone: '+266 2240 0000',
      description: 'A demo B&B by the Hlotse river, a good stop on the way to Katse and the northern border.',
      amenities: ['wifi', 'parking', 'breakfast', 'restaurant'], seed: 'hlotse-inn',
      rooms: [['Double room', 2, 0, '1 double bed', 700, null, 6], ['Twin room', 2, 0, '2 single beds', 700, null, 4]],
    },
    {
      owner: '3002', name: 'Semonkong Falls Mountain Lodge', type: 'lodge', district: 'Maseru', town: 'Semonkong', address: 'Near the falls, Semonkong (demo)', lat: -29.8448, lng: 28.0545, phone: '+266 2250 0000',
      description: 'A demo mountain lodge for hikers and pony trekkers, a short walk from the falls. Fireplaces, hearty meals and starry skies.',
      amenities: ['parking', 'breakfast', 'restaurant', 'bar', 'fireplace', 'backup_power'], seed: 'semonkong-lodge',
      rooms: [['Rondavel', 2, 0, '1 double bed', 850, 950, 8], ['Family rondavel', 4, 2, '1 double + 2 single beds', 1400, 1550, 3], ['Backpacker dorm bed', 1, 0, '1 bunk bed', 250, null, 10]],
    },
    {
      owner: '3002', name: 'Ha Lesia Village Lodge', type: 'lodge', district: "Mafeteng", town: 'Ha Lesia', address: 'Village lodge, Mafeteng district (demo)', lat: -29.8276, lng: 27.4676, phone: '+266 2260 0000',
      description: 'A demo rural lodge run with the village: pony treks, guided walks to rock art, traditional food and music in the evenings.',
      amenities: ['parking', 'restaurant', 'bar', 'fireplace'], seed: 'halesia-lodge',
      rooms: [['Traditional rondavel', 2, 1, '1 double bed', 600, null, 10], ['Family house', 5, 2, '2 double + 1 single beds', 1300, null, 2]],
    },
  ]
  for (const p of places) {
    const id = newId()
    await q.query(
      `INSERT INTO stay_properties (id, owner_id, name, type, district, town, address, lat, lng, phone, description, photos, amenities, published, demo)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, true, true)`,
      [id, owners[p.owner], p.name, p.type, p.district, p.town, p.address, p.lat, p.lng, p.phone, p.description,
        JSON.stringify([PHOTO(p.seed), PHOTO(`${p.seed}-2`), PHOTO(`${p.seed}-3`)]), JSON.stringify(p.amenities)],
    )
    let sort = 0
    for (const [name, adults, children, beds, price, weekend, qty] of p.rooms) {
      await q.query(
        `INSERT INTO stay_rooms (id, property_id, name, adults, children, beds, price_cents, weekend_price_cents, quantity, photos, sort)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
        [newId(), id, name, adults, children, beds, price * 100, weekend ? weekend * 100 : null, qty, JSON.stringify([PHOTO(`${p.seed}-${sort}`)]), sort++],
      )
    }
  }
}

