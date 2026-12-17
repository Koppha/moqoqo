// Events & tickets (mini app). Contract: shared/api.ts "Events & tickets". Modelled on ecoticket.co.ls: events with
// ticket tiers (price, quantity, sale window) are managed in the portal; buyers pay from the wallet with the PIN; the
// money goes to the organiser's wallet less ETL's commission; each seat is a ticket with its own code and QR, which gate
// staff scan once at the door. A cancelled event is refunded from the portal.
//
// EcoTicket's site shows no API yet. When ETL shares one, sync its events into ticket_events (source 'ecoticket:<id>')
// and its tiers into ticket_tiers from a job here; buying and checking tickets stay as they are.
import { randomInt } from 'node:crypto'
import type {
  AdminTicketEvent, MyTickets, EventTicket, TicketCheckResult, TicketEvent, TicketEventBody, TicketEventSummary, TicketHome, TicketOrder,
  TicketOrderBody, TicketReport, TicketReportBody, TicketSettings, TicketsSummary, TicketTier, TicketTierBody, TicketTierState,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, forbidden, notFound, validation } from '../errors'
import { newId } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { normalizeMsisdn } from '../lib/msisdn'
import { iso } from '../lib/time'
import type { Outbox } from '../realtime/outbox'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { getUsers, toPublicUser, type UserRow } from './users'

// ---------- settings ----------

export const DEFAULT_TICKETS: TicketSettings = {
  enabled: true,
  commissionPercent: 5,
  feePerOrder: 0,
  maxPerOrder: 10,
  categories: [
    { id: 'music', name: { en: 'Music & concerts', st: "'Mino le likonsarete" }, icon: 'musical-notes' },
    { id: 'entertainment', name: { en: 'Entertainment', st: 'Boithabiso' }, icon: 'happy' },
    { id: 'sport', name: { en: 'Sport', st: 'Lipapali' }, icon: 'football' },
    { id: 'business', name: { en: 'Business & learning', st: 'Khoebo le thuto' }, icon: 'briefcase' },
    { id: 'community', name: { en: 'Church & community', st: 'Kereke le sechaba' }, icon: 'people' },
  ],
}

export async function getTicketSettings(q: Queryable): Promise<TicketSettings> {
  const s = await getSetting<Partial<TicketSettings>>(q, 'tickets')
  return { ...DEFAULT_TICKETS, ...(s ?? {}) }
}

export async function setTicketSettings(q: Queryable, s: TicketSettings): Promise<TicketSettings> {
  if (!s.categories.length) throw validation('Add at least one category')
  const ids = s.categories.map((c) => c.id)
  if (new Set(ids).size !== ids.length) throw validation('Each category needs its own id')
  await setSetting(q, 'tickets', s)
  return getTicketSettings(q)
}

// ---------- rows ----------

interface EventRow {
  id: string; title: string; category_id: string; mode: 'venue' | 'online'; venue: string | null; starts_at: Date; ends_at: Date
  description: string; image_url: string | null; organiser_id: string; published: boolean; status: 'active' | 'cancelled'; source: string
  created_at: Date; updated_at: Date
}
interface TierRow {
  id: string; event_id: string; name: string; price_cents: string; quantity: number; sold: number; sale_starts: Date; sale_ends: Date; sort: number
}
interface TicketRow {
  id: string; code: string; order_id: string; event_id: string; tier_id: string; holder_id: string; price_cents: string
  status: 'valid' | 'used' | 'refunded'; used_at: Date | null; used_by: string | null; created_at: Date
}
interface OrderRow {
  id: string; reference: string; client_id: string; buyer_id: string; event_id: string; organiser_id: string
  subtotal_cents: string; fee_cents: string; commission_cents: string; status: 'paid' | 'refunded'; created_at: Date
}

/** Lesotho is UTC+2 all year. */
const MASERU_MS = 2 * 3_600_000
/** "Limited tickets" below this many seats left. */
const LIMITED = 50
const QR_PREFIX = 'moqoqo://ticket/'
/** Ticket codes: no 0/O/1/I so they can be read out at the gate. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const newCode = () => `TK-${Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')}`

function tierState(r: TierRow, now = Date.now()): TicketTierState {
  if (r.sold >= r.quantity) return 'sold_out'
  if (now < r.sale_starts.getTime()) return 'not_yet'
  if (now >= r.sale_ends.getTime()) return 'ended'
  return 'on_sale'
}

const toTier = (r: TierRow): TicketTier => ({
  id: r.id, name: r.name, price: fromCents(Number(r.price_cents)), quantity: r.quantity, sold: r.sold, left: Math.max(0, r.quantity - r.sold),
  saleStarts: iso(r.sale_starts), saleEnds: iso(r.sale_ends), state: tierState(r),
})

async function tiersFor(q: Queryable, eventIds: string[]): Promise<Map<string, TierRow[]>> {
  const by = new Map<string, TierRow[]>()
  if (!eventIds.length) return by
  for (const r of await q.query<TierRow>('SELECT * FROM ticket_tiers WHERE event_id = ANY($1) ORDER BY sort, price_cents DESC', [eventIds])) {
    by.set(r.event_id, [...(by.get(r.event_id) ?? []), r])
  }
  return by
}

const orgName = (u?: UserRow) => (u ? u.business_name ?? u.name : 'Organiser')

function toSummary(r: EventRow, tiers: TierRow[], organiser?: UserRow): TicketEventSummary {
  const left = tiers.reduce((n, t) => n + Math.max(0, t.quantity - t.sold), 0)
  const onSale = tiers.filter((t) => tierState(t) === 'on_sale')
  const priced = (onSale.length ? onSale : tiers).map((t) => Number(t.price_cents))
  const e: TicketEventSummary = {
    id: r.id, title: r.title, categoryId: r.category_id, mode: r.mode, startsAt: iso(r.starts_at), endsAt: iso(r.ends_at), organiser: orgName(organiser),
    fromPrice: priced.length ? fromCents(Math.min(...priced)) : null, soldOut: tiers.length > 0 && left === 0, limited: left > 0 && left < LIMITED, status: r.status,
  }
  if (r.venue) e.venue = r.venue
  if (r.image_url) e.image = r.image_url
  return e
}

async function eventRow(q: Queryable, id: string, lock = false): Promise<EventRow> {
  const [r] = await q.query<EventRow>(`SELECT * FROM ticket_events WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  if (!r) throw notFound('Event not found')
  return r
}

// ---------- buyers ----------

/** Start of the Lesotho day `days` from today, as a UTC instant. */
function maseruDay(days: number, now = Date.now()): Date {
  const local = new Date(now + MASERU_MS)
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + days) - MASERU_MS)
}

export async function ticketHome(q: Queryable, me: UserRow, f: { category?: string; mode?: 'venue' | 'online'; when?: 'today' | 'tomorrow' | 'week'; q?: string }): Promise<TicketHome> {
  const s = await getTicketSettings(q)
  const params: unknown[] = []
  let where = `e.published AND e.status = 'active' AND e.ends_at > now()`
  if (f.category) { params.push(f.category); where += ` AND e.category_id = $${params.length}` }
  if (f.mode) { params.push(f.mode); where += ` AND e.mode = $${params.length}` }
  if (f.when) {
    // Events happening during that window (overlapping it), in Lesotho days.
    const [from, to] = f.when === 'today' ? [maseruDay(0), maseruDay(1)] : f.when === 'tomorrow' ? [maseruDay(1), maseruDay(2)] : [maseruDay(0), maseruDay(7)]
    params.push(from, to)
    where += ` AND e.starts_at < $${params.length} AND e.ends_at >= $${params.length - 1}`
  }
  if (f.q?.trim()) {
    params.push(`%${f.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`)
    where += ` AND (e.title ILIKE $${params.length} OR e.venue ILIKE $${params.length} OR e.description ILIKE $${params.length})`
  }
  const rows = await q.query<EventRow>(`SELECT e.* FROM ticket_events e WHERE ${where} ORDER BY e.starts_at LIMIT 100`, params)
  const tiers = await tiersFor(q, rows.map((r) => r.id))
  const users = await getUsers(q, rows.map((r) => r.organiser_id))
  const gate = await q.query<{ id: string; title: string; starts_at: Date }>(
    `SELECT e.id, e.title, e.starts_at FROM ticket_gate_staff g JOIN ticket_events e ON e.id = g.event_id
     WHERE g.user_id = $1 AND e.status = 'active' AND e.ends_at > now() - interval '1 day' ORDER BY e.starts_at`,
    [me.id],
  )
  return {
    enabled: s.enabled, categories: s.categories, maxPerOrder: s.maxPerOrder, feePerOrder: s.feePerOrder,
    events: rows.map((r) => toSummary(r, tiers.get(r.id) ?? [], users.get(r.organiser_id))),
    gateEvents: gate.map((g) => ({ id: g.id, title: g.title, startsAt: iso(g.starts_at) })),
  }
}

export async function ticketEvent(q: Queryable, me: UserRow, id: string): Promise<TicketEvent> {
  const r = await eventRow(q, id)
  const s = await getTicketSettings(q)
  const staff = await q.query('SELECT 1 FROM ticket_gate_staff WHERE event_id = $1 AND user_id = $2', [id, me.id])
  const [held] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM tickets WHERE event_id = $1 AND holder_id = $2 AND status <> 'refunded'`, [id, me.id])
  if (!r.published && !staff.length && !held.n) throw notFound('Event not found')
  const tiers = (await tiersFor(q, [id])).get(id) ?? []
  const users = await getUsers(q, [r.organiser_id])
  const [rating] = await q.query<{ avg: string | null; n: number }>('SELECT avg(stars) AS avg, count(*)::int AS n FROM ticket_ratings WHERE event_id = $1', [id])
  const [mine] = await q.query<{ stars: number }>('SELECT stars FROM ticket_ratings WHERE event_id = $1 AND user_id = $2', [id, me.id])
  const e: TicketEvent = {
    ...toSummary(r, tiers, users.get(r.organiser_id)), description: r.description, tiers: tiers.map(toTier),
    rating: rating.n ? { average: Math.round(Number(rating.avg) * 10) / 10, count: rating.n } : null,
    canRate: held.n > 0 && r.starts_at.getTime() <= Date.now(), gateStaff: staff.length > 0, maxPerOrder: s.maxPerOrder, feePerOrder: s.feePerOrder,
  }
  if (mine) e.myRating = mine.stars
  return e
}

async function toTickets(q: Queryable, rows: TicketRow[]): Promise<EventTicket[]> {
  if (!rows.length) return []
  const events = new Map((await q.query<EventRow>('SELECT * FROM ticket_events WHERE id = ANY($1)', [[...new Set(rows.map((r) => r.event_id))]])).map((e) => [e.id, e]))
  const tiers = new Map((await q.query<{ id: string; name: string }>('SELECT id, name FROM ticket_tiers WHERE id = ANY($1)', [[...new Set(rows.map((r) => r.tier_id))]])).map((t) => [t.id, t.name]))
  const orders = new Map((await q.query<{ id: string; reference: string }>('SELECT id, reference FROM ticket_orders WHERE id = ANY($1)', [[...new Set(rows.map((r) => r.order_id))]])).map((o) => [o.id, o.reference]))
  const users = await getUsers(q, rows.map((r) => r.holder_id))
  return rows.map((r) => {
    const e = events.get(r.event_id)!
    const t: EventTicket = {
      id: r.id, code: r.code, qr: QR_PREFIX + r.code,
      event: { id: e.id, title: e.title, startsAt: iso(e.starts_at), endsAt: iso(e.ends_at), mode: e.mode, status: e.status, ...(e.venue ? { venue: e.venue } : {}), ...(e.image_url ? { image: e.image_url } : {}) },
      tier: tiers.get(r.tier_id) ?? '', price: fromCents(Number(r.price_cents)), holder: users.get(r.holder_id)?.name ?? '', status: r.status,
      orderReference: orders.get(r.order_id) ?? '', boughtAt: iso(r.created_at),
    }
    if (r.used_at) t.usedAt = iso(r.used_at)
    return t
  })
}

export async function myTickets(q: Queryable, me: UserRow): Promise<MyTickets> {
  const rows = await q.query<TicketRow & { ends_at: Date }>(
    `SELECT t.*, e.ends_at FROM tickets t JOIN ticket_events e ON e.id = t.event_id WHERE t.holder_id = $1 ORDER BY e.starts_at, t.created_at LIMIT 300`,
    [me.id],
  )
  const all = await toTickets(q, rows)
  const now = Date.now()
  const past = (t: EventTicket) => new Date(t.event.endsAt).getTime() < now || t.status === 'refunded'
  return { upcoming: all.filter((t) => !past(t)), past: all.filter(past).reverse() }
}

export async function ticketById(q: Queryable, me: UserRow, id: string): Promise<EventTicket> {
  const [r] = await q.query<TicketRow>('SELECT * FROM tickets WHERE id = $1 AND holder_id = $2', [id, me.id])
  if (!r) throw notFound('Ticket not found')
  return (await toTickets(q, [r]))[0]
}

async function orderOut(q: Queryable, orderId: string): Promise<TicketOrder> {
  const [o] = await q.query<OrderRow>('SELECT * FROM ticket_orders WHERE id = $1', [orderId])
  const rows = await q.query<TicketRow>('SELECT * FROM tickets WHERE order_id = $1 ORDER BY created_at, code', [orderId])
  return {
    id: o.id, reference: o.reference, total: fromCents(Number(o.subtotal_cents) + Number(o.fee_cents)), fee: fromCents(Number(o.fee_cents)),
    tickets: await toTickets(q, rows),
  }
}

export async function buyTickets(ctx: Ctx, me: UserRow, b: TicketOrderBody): Promise<TicketOrder> {
  const [dup] = await ctx.db.query<{ id: string }>('SELECT id FROM ticket_orders WHERE buyer_id = $1 AND client_id = $2', [me.id, b.clientId])
  if (dup) return orderOut(ctx.db, dup.id)
  const s = await getTicketSettings(ctx.db)
  if (!s.enabled) throw new AppError('VALIDATION', 'Event tickets aren’t available right now')
  const items = b.items.filter((i) => i.quantity > 0)
  if (!items.length) throw validation('Choose at least one ticket')
  if (new Set(items.map((i) => i.tierId)).size !== items.length) throw validation('Each ticket type once, please')
  const count = items.reduce((n, i) => n + i.quantity, 0)
  if (items.some((i) => !Number.isInteger(i.quantity)) || count > s.maxPerOrder) throw validation(`You can buy up to ${s.maxPerOrder} tickets at a time`)
  const ev = await eventRow(ctx.db, b.eventId)
  if (!ev.published || ev.status !== 'active') throw notFound('This event isn’t selling tickets')
  if (ev.ends_at.getTime() < Date.now()) throw conflict('This event has ended')
  if (ev.organiser_id === me.id) throw validation('You can’t buy tickets to your own event')
  await checkPin(ctx.db, me, b.pin)

  const orderId = await ctx.tx(async (q, out) => {
    const tiers = await q.query<TierRow>('SELECT * FROM ticket_tiers WHERE id = ANY($1) AND event_id = $2 ORDER BY id FOR UPDATE', [items.map((i) => i.tierId), ev.id])
    if (tiers.length !== items.length) throw notFound('That ticket type isn’t for this event')
    let subtotal = 0
    for (const i of items) {
      const t = tiers.find((x) => x.id === i.tierId)!
      const state = tierState(t)
      const left = t.quantity - t.sold
      if (state === 'not_yet') throw conflict(`${t.name} tickets go on sale ${iso(t.sale_starts).slice(0, 10)}`)
      if (state === 'ended') throw conflict(`${t.name} tickets are no longer on sale`)
      if (state === 'sold_out') throw conflict(`${t.name} is sold out`)
      if (left < i.quantity) throw conflict(`Only ${left} ${t.name} ticket${left === 1 ? '' : 's'} left`)
      subtotal += Number(t.price_cents) * i.quantity
    }
    const fee = Math.round(s.feePerOrder * 100)
    const commission = Math.round((subtotal * s.commissionPercent) / 100)
    const id = newId()
    const [{ reference }] = await q.query<{ reference: string }>(`SELECT 'TK-' || lpad(nextval('ticket_order_seq')::text, 6, '0') AS reference`)
    await q.query(
      `INSERT INTO ticket_orders (id, reference, client_id, buyer_id, event_id, organiser_id, subtotal_cents, fee_cents, commission_cents)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, reference, b.clientId, me.id, ev.id, ev.organiser_id, subtotal, fee, commission],
    )
    const label = `Tickets · ${ev.title} (${reference})`
    const move = async (kind: 'market' | 'market_fee' | 'fee', from: string | null, to: string | null, cents: number, text: string) => {
      if (cents <= 0) return null
      const r = await ctx.ledger.transfer(q, { kind, fromUserId: from, toUserId: to, amountCents: cents, label: text })
      for (const [uid, c] of r.balances) out.balance(uid, c)
      return r
    }
    const paid = await move('market', me.id, ev.organiser_id, subtotal, label)
    await move('fee', me.id, null, fee, `Ticket booking fee · ${reference}`)
    await move('market_fee', ev.organiser_id, null, commission, `Ticket commission · ${reference}`)
    await q.query('UPDATE ticket_orders SET paid_tx = $2 WHERE id = $1', [id, paid!.tx.id])
    for (const i of items) {
      const t = tiers.find((x) => x.id === i.tierId)!
      await q.query('UPDATE ticket_tiers SET sold = sold + $2 WHERE id = $1', [t.id, i.quantity])
      for (let n = 0; n < i.quantity; n++) {
        await q.query(
          'INSERT INTO tickets (id, code, order_id, event_id, tier_id, holder_id, price_cents) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [newId(), newCode(), id, ev.id, t.id, me.id, t.price_cents],
        )
      }
    }
    out.notify({
      userIds: [me.id], category: 'money', title: 'Your tickets',
      body: `${count} ticket${count === 1 ? '' : 's'} for ${ev.title} (${reference}). Show the QR code at the gate.`, data: { url: '/tickets/mine' },
    })
    out.notify({
      userIds: [ev.organiser_id], category: 'money', title: 'Tickets sold',
      body: `${me.name} bought ${count} ticket${count === 1 ? '' : 's'} for ${ev.title}: ${formatM(subtotal - commission)} after commission (${reference}).`,
    })
    return id
  })
  return orderOut(ctx.db, orderId)
}

export async function reportEvent(q: Queryable, me: UserRow, eventId: string, b: TicketReportBody): Promise<void> {
  await eventRow(q, eventId)
  const [recent] = await q.query(`SELECT 1 FROM ticket_reports WHERE event_id = $1 AND user_id = $2 AND created_at > now() - interval '1 day'`, [eventId, me.id])
  if (recent) throw conflict('You reported this event today. EcoCash is looking into it')
  await q.query('INSERT INTO ticket_reports (id, event_id, user_id, reason, note) VALUES ($1, $2, $3, $4, $5)', [newId(), eventId, me.id, b.reason, b.note?.trim() || null])
}

export async function rateEvent(q: Queryable, me: UserRow, eventId: string, stars: number, comment?: string): Promise<TicketEvent> {
  const e = await ticketEvent(q, me, eventId)
  if (!e.canRate) throw forbidden('Only people with a ticket can rate an event, once it has started')
  await q.query(
    `INSERT INTO ticket_ratings (event_id, user_id, stars, comment) VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id, user_id) DO UPDATE SET stars = EXCLUDED.stars, comment = EXCLUDED.comment, created_at = now()`,
    [eventId, me.id, stars, comment?.trim() || null],
  )
  return ticketEvent(q, me, eventId)
}

// ---------- gate ----------

const cleanCode = (raw: string) => raw.trim().replace(/^moqoqo:\/\/ticket\//i, '').toUpperCase()

async function check(q: Queryable, code: string, eventId: string | null, by: string | null): Promise<TicketCheckResult> {
  const [r] = await q.query<TicketRow>('SELECT * FROM tickets WHERE code = $1 FOR UPDATE', [cleanCode(code)])
  if (!r) return { result: 'not_found' }
  const [ticket] = await toTickets(q, [r])
  if (eventId && r.event_id !== eventId) return { result: 'wrong_event', ticket }
  if (r.status === 'refunded') return { result: 'refunded', ticket }
  if (r.status === 'used') return { result: 'used', ticket, usedAt: iso(r.used_at!) }
  if (!by) return { result: 'valid', ticket }
  const [used] = await q.query<TicketRow>(`UPDATE tickets SET status = 'used', used_at = now(), used_by = $2 WHERE id = $1 RETURNING *`, [r.id, by])
  return { result: 'valid', ticket: (await toTickets(q, [used]))[0] }
}

/** Gate staff scan a ticket for their event: valid (now checked in), already used, refunded, another event, or unknown. */
export async function gateCheck(q: Queryable, me: UserRow, eventId: string, code: string): Promise<TicketCheckResult> {
  const [staff] = await q.query('SELECT 1 FROM ticket_gate_staff WHERE event_id = $1 AND user_id = $2', [eventId, me.id])
  if (!staff) throw forbidden('You aren’t on the gate team for this event')
  return check(q, code, eventId, me.id)
}

/** Portal: look a ticket up, and check it in when asked. */
export async function adminCheck(q: Queryable, adminId: string, code: string, checkIn: boolean): Promise<TicketCheckResult> {
  return check(q, code, null, checkIn ? `admin:${adminId}` : null)
}

// ---------- portal ----------

async function organiserFor(q: Queryable, input: string): Promise<UserRow> {
  const raw = input.trim()
  const byCode = await q.query<UserRow>(`SELECT * FROM users WHERE code = $1 AND role = 'merchant'`, [raw])
  let u = byCode[0]
  if (!u) {
    let msisdn: string | null = null
    try { msisdn = normalizeMsisdn(raw) } catch { msisdn = null }
    if (msisdn) [u] = await q.query<UserRow>(`SELECT * FROM users WHERE msisdn = $1`, [msisdn])
  }
  if (!u) throw validation('No merchant with that code or number. The organiser needs an EcoCash merchant account')
  if (u.role !== 'merchant') throw validation('The organiser must be an EcoCash merchant (proceeds are paid to a merchant wallet)')
  return u
}

function checkEvent(s: TicketSettings, b: TicketEventBody) {
  if (!s.categories.some((c) => c.id === b.categoryId)) throw validation('Choose a category')
  if (new Date(b.endsAt) < new Date(b.startsAt)) throw validation('The event must end after it starts')
  if (b.mode === 'venue' && !b.venue?.trim()) throw validation('Add the venue')
}

export async function saveEvent(q: Queryable, id: string | null, b: TicketEventBody): Promise<AdminTicketEvent> {
  checkEvent(await getTicketSettings(q), b)
  const org = await organiserFor(q, b.organiser)
  const values = [b.title.trim(), b.categoryId, b.mode, b.mode === 'venue' ? b.venue!.trim() : b.venue?.trim() || null, new Date(b.startsAt), new Date(b.endsAt),
    b.description.trim(), b.imageUrl?.trim() || null, org.id, b.published]
  if (id) {
    const r = await q.query(
      `UPDATE ticket_events SET title = $2, category_id = $3, mode = $4, venue = $5, starts_at = $6, ends_at = $7, description = $8, image_url = $9,
         organiser_id = $10, published = $11, updated_at = now() WHERE id = $1 RETURNING id`,
      [id, ...values],
    )
    if (!r.length) throw notFound('Event not found')
  } else {
    id = newId()
    await q.query(
      `INSERT INTO ticket_events (id, title, category_id, mode, venue, starts_at, ends_at, description, image_url, organiser_id, published)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, ...values],
    )
  }
  return adminEvent(q, id)
}

function checkTier(b: TicketTierBody) {
  if (new Date(b.saleEnds) <= new Date(b.saleStarts)) throw validation('Sales must end after they start')
}

export async function addTier(q: Queryable, eventId: string, b: TicketTierBody): Promise<AdminTicketEvent> {
  await eventRow(q, eventId)
  checkTier(b)
  const [{ n }] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM ticket_tiers WHERE event_id = $1', [eventId])
  await q.query(
    'INSERT INTO ticket_tiers (id, event_id, name, price_cents, quantity, sale_starts, sale_ends, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [newId(), eventId, b.name.trim(), paymentCents(b.price, 'price'), b.quantity, new Date(b.saleStarts), new Date(b.saleEnds), n],
  )
  return adminEvent(q, eventId)
}

export async function updateTier(q: Queryable, tierId: string, b: TicketTierBody): Promise<AdminTicketEvent> {
  checkTier(b)
  const [t] = await q.query<TierRow>('SELECT * FROM ticket_tiers WHERE id = $1 FOR UPDATE', [tierId])
  if (!t) throw notFound('Ticket type not found')
  if (b.quantity < t.sold) throw validation(`${t.sold} are already sold, so the quantity can’t be lower than that`)
  const price = paymentCents(b.price, 'price')
  if (t.sold > 0 && price !== Number(t.price_cents)) throw validation('Tickets of this type are sold, so its price can’t change. Add a new ticket type instead')
  await q.query('UPDATE ticket_tiers SET name = $2, price_cents = $3, quantity = $4, sale_starts = $5, sale_ends = $6 WHERE id = $1',
    [tierId, b.name.trim(), price, b.quantity, new Date(b.saleStarts), new Date(b.saleEnds)])
  return adminEvent(q, t.event_id)
}

export async function removeTier(q: Queryable, tierId: string): Promise<AdminTicketEvent> {
  const [t] = await q.query<TierRow>('SELECT * FROM ticket_tiers WHERE id = $1', [tierId])
  if (!t) throw notFound('Ticket type not found')
  if (t.sold > 0) throw conflict('Tickets of this type are sold. Set its quantity to what is sold to stop sales instead')
  await q.query('DELETE FROM ticket_tiers WHERE id = $1', [tierId])
  return adminEvent(q, t.event_id)
}

export async function addGateStaff(q: Queryable, eventId: string, phone: string): Promise<AdminTicketEvent> {
  await eventRow(q, eventId)
  let msisdn: string
  try { msisdn = normalizeMsisdn(phone) } catch { throw validation('Enter a Lesotho phone number') }
  const [u] = await q.query<UserRow>(`SELECT * FROM users WHERE msisdn = $1 AND kind = 'person'`, [msisdn])
  if (!u) throw validation('That number has no EcoCash Super App account yet')
  await q.query('INSERT INTO ticket_gate_staff (event_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [eventId, u.id])
  return adminEvent(q, eventId)
}

export async function removeGateStaff(q: Queryable, eventId: string, userId: string): Promise<AdminTicketEvent> {
  await q.query('DELETE FROM ticket_gate_staff WHERE event_id = $1 AND user_id = $2', [eventId, userId])
  return adminEvent(q, eventId)
}

async function toAdminEvents(q: Queryable, rows: EventRow[]): Promise<AdminTicketEvent[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const tiers = await tiersFor(q, ids)
  const staff = await q.query<{ event_id: string; user_id: string }>('SELECT event_id, user_id FROM ticket_gate_staff WHERE event_id = ANY($1) ORDER BY created_at', [ids])
  const users = await getUsers(q, [...rows.map((r) => r.organiser_id), ...staff.map((g) => g.user_id)])
  const sales = new Map((await q.query<{ event_id: string; sold: number; revenue: string; checked: number; refunded: number }>(
    `SELECT event_id, count(*) FILTER (WHERE status <> 'refunded')::int AS sold, COALESCE(sum(price_cents) FILTER (WHERE status <> 'refunded'), 0) AS revenue,
            count(*) FILTER (WHERE status = 'used')::int AS checked, count(*) FILTER (WHERE status = 'refunded')::int AS refunded
     FROM tickets WHERE event_id = ANY($1) GROUP BY event_id`, [ids],
  )).map((r) => [r.event_id, r]))
  const commission = new Map((await q.query<{ event_id: string; c: string }>(
    `SELECT event_id, COALESCE(sum(commission_cents), 0) AS c FROM ticket_orders WHERE event_id = ANY($1) AND status = 'paid' GROUP BY event_id`, [ids],
  )).map((r) => [r.event_id, Number(r.c)]))
  const reports = new Map((await q.query<{ event_id: string; n: number }>(
    'SELECT event_id, count(*)::int AS n FROM ticket_reports WHERE event_id = ANY($1) AND NOT resolved GROUP BY event_id', [ids],
  )).map((r) => [r.event_id, r.n]))
  return rows.map((r) => {
    const sa = sales.get(r.id)
    const e: AdminTicketEvent = {
      ...toSummary(r, tiers.get(r.id) ?? [], users.get(r.organiser_id)), description: r.description, published: r.published,
      organiserUser: toPublicUser(users.get(r.organiser_id)!), tiers: (tiers.get(r.id) ?? []).map(toTier),
      sales: { sold: sa?.sold ?? 0, revenue: fromCents(Number(sa?.revenue ?? 0)), commission: fromCents(commission.get(r.id) ?? 0), checkedIn: sa?.checked ?? 0, refunded: sa?.refunded ?? 0 },
      gateStaff: staff.filter((g) => g.event_id === r.id).map((g) => toPublicUser(users.get(g.user_id)!)),
      reports: reports.get(r.id) ?? 0,
    }
    if (r.image_url) e.imageUrl = r.image_url
    const code = users.get(r.organiser_id)?.code
    if (code) e.organiserCode = code
    return e
  })
}

export async function adminEvent(q: Queryable, id: string): Promise<AdminTicketEvent> {
  return (await toAdminEvents(q, [await eventRow(q, id)]))[0]
}

export async function adminEvents(q: Queryable): Promise<AdminTicketEvent[]> {
  // Upcoming first (soonest first), then past events (latest first).
  const rows = await q.query<EventRow>(`SELECT * FROM ticket_events ORDER BY (ends_at < now()), CASE WHEN ends_at >= now() THEN starts_at END, starts_at DESC LIMIT 200`)
  return toAdminEvents(q, rows)
}

/** Cancels an event and gives every valid ticket's money back: the organiser's part from them, ETL's commission from ETL. */
export async function refundEvent(ctx: Ctx, eventId: string, note: string): Promise<{ event: AdminTicketEvent; tickets: number; amount: number }> {
  const done = await ctx.tx(async (q, out) => {
    const ev = await eventRow(q, eventId, true)
    const orders = await q.query<OrderRow>(`SELECT * FROM ticket_orders WHERE event_id = $1 AND status = 'paid' ORDER BY created_at FOR UPDATE`, [eventId])
    let tickets = 0
    let amount = 0
    for (const o of orders) {
      const rows = await q.query<TicketRow>('SELECT * FROM tickets WHERE order_id = $1 FOR UPDATE', [o.id])
      const valid = rows.filter((r) => r.status === 'valid')
      if (!valid.length) continue
      const subtotal = Number(o.subtotal_cents)
      const back = valid.reduce((n, r) => n + Number(r.price_cents), 0)
      const share = Math.round((Number(o.commission_cents) * back) / subtotal)
      // The booking fee comes back too when nothing in the order was used.
      const fee = valid.length === rows.length ? Number(o.fee_cents) : 0
      const label = `Refund · ${ev.title} (${o.reference})`
      for (const [from, cents] of [[o.organiser_id, back - share], [null, share + fee]] as [string | null, number][]) {
        if (cents <= 0) continue
        const r = await ctx.ledger.transfer(q, { kind: 'market_refund', fromUserId: from, toUserId: o.buyer_id, amountCents: cents, label })
        for (const [uid, c] of r.balances) out.balance(uid, c)
      }
      await q.query(`UPDATE tickets SET status = 'refunded' WHERE id = ANY($1)`, [valid.map((r) => r.id)])
      if (valid.length === rows.length) await q.query(`UPDATE ticket_orders SET status = 'refunded' WHERE id = $1`, [o.id])
      tickets += valid.length
      amount += back + fee
      notifyRefund(out, o.buyer_id, ev.title, back + fee, note)
    }
    await q.query(`UPDATE ticket_events SET status = 'cancelled', updated_at = now() WHERE id = $1`, [eventId])
    return { tickets, amount }
  })
  return { event: await adminEvent(ctx.db, eventId), tickets: done.tickets, amount: fromCents(done.amount) }
}

function notifyRefund(out: Outbox, userId: string, title: string, cents: number, note: string) {
  out.notify({ userIds: [userId], category: 'money', title: 'Event cancelled: money back', body: `${title} is cancelled. ${formatM(cents)} is back in your wallet. ${note}`, data: { url: '/tickets/mine' } })
}

export async function ticketReports(q: Queryable): Promise<TicketReport[]> {
  const rows = await q.query<{ id: string; event_id: string; title: string; user_id: string; reason: TicketReport['reason']; note: string | null; resolved: boolean; created_at: Date }>(
    `SELECT r.*, e.title FROM ticket_reports r JOIN ticket_events e ON e.id = r.event_id ORDER BY r.resolved, r.created_at DESC LIMIT 200`,
  )
  const users = await getUsers(q, rows.map((r) => r.user_id))
  return rows.map((r) => ({
    id: r.id, event: { id: r.event_id, title: r.title }, by: toPublicUser(users.get(r.user_id)!), reason: r.reason, resolved: r.resolved, createdAt: iso(r.created_at),
    ...(r.note ? { note: r.note } : {}),
  }))
}

export async function resolveReport(q: Queryable, id: string): Promise<void> {
  const r = await q.query('UPDATE ticket_reports SET resolved = true WHERE id = $1 RETURNING id', [id])
  if (!r.length) throw notFound('Report not found')
}

export async function ticketsSummary(q: Queryable): Promise<TicketsSummary> {
  const [s] = await q.query<{ n: number; revenue: string }>(
    `SELECT count(*)::int AS n, COALESCE(sum(price_cents), 0) AS revenue FROM tickets WHERE status <> 'refunded' AND created_at > now() - interval '30 days'`,
  )
  const [c] = await q.query<{ c: string }>(`SELECT COALESCE(sum(commission_cents), 0) AS c FROM ticket_orders WHERE status = 'paid' AND created_at > now() - interval '30 days'`)
  const [e] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM ticket_events WHERE status = 'active' AND published AND ends_at > now()`)
  const [r] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM ticket_reports WHERE NOT resolved')
  return { ticketsSold30d: s.n, revenue30d: fromCents(Number(s.revenue)), commission30d: fromCents(Number(c.c)), upcomingEvents: e.n, openReports: r.n }
}

// ---------- demo data ----------

/**
 * Sample events for a demo server (once, when there are none): the LETOFE Lifestyle festival as listed on
 * ecoticket.co.ls in December 2026 (portal-editable), and two clearly made-up demo events. Proceeds go to a demo
 * organiser wallet.
 */
export async function ensureDemoEvents(q: Queryable) {
  const [{ n }] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM ticket_events')
  if (n > 0) return
  const [person] = await q.query(`SELECT 1 FROM users WHERE kind = 'person' LIMIT 1`)
  if (!person) return
  const org = newId()
  await q.query(
    `INSERT INTO users (id, msisdn, name, role, kind, official, business_name, code, kyc_tier) VALUES ($1, NULL, $2, 'merchant', 'system', false, $2, $3, 2)`,
    [org, 'EcoTicket Events (demo organiser)', (await q.query(`SELECT 1 FROM users WHERE code = 'EVT-0001'`)).length ? null : 'EVT-0001'],
  )
  const ev = async (e: { title: string; cat: string; mode: 'venue' | 'online'; venue: string | null; starts: string; ends: string; text: string; image?: string; source?: string }, tiers: [string, number, number, string, string][]) => {
    const id = newId()
    await q.query(
      `INSERT INTO ticket_events (id, title, category_id, mode, venue, starts_at, ends_at, description, image_url, organiser_id, published, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11)`,
      [id, e.title, e.cat, e.mode, e.venue, new Date(e.starts), new Date(e.ends), e.text, e.image ?? null, org, e.source ?? 'local'],
    )
    let sort = 0
    for (const [name, price, qty, from, to] of tiers) {
      await q.query(
        'INSERT INTO ticket_tiers (id, event_id, name, price_cents, quantity, sale_starts, sale_ends, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [newId(), id, name, price * 100, qty, new Date(from), new Date(to), sort++],
      )
    }
  }
  await ev({
    title: 'Standard Lesotho Bank LETOFE Lifestyle', cat: 'music', mode: 'venue', venue: "'Manthabiseng Convention Centre, Maseru",
    starts: '2026-12-19T10:00:00+02:00', ends: '2026-12-20T23:00:00+02:00', image: 'https://ecoticket.co.ls/images/upload/6b1d0f6cccd21.jpg', source: 'ecoticket:19',
    text: 'Two days of music, food and lifestyle at LETOFE. Line-up includes Kwesta, Mafikizolo, Stimela and more. Limited tickets available.',
  }, [
    ['Premium Ticket', 650, 200, '2026-11-25T00:00:00+02:00', '2026-12-20T00:00:00+02:00'],
    ['Golden Circle', 450, 300, '2026-12-07T00:00:00+02:00', '2026-12-20T00:00:00+02:00'],
    ['General Ticket', 350, 1500, '2026-12-07T00:00:00+02:00', '2026-12-20T00:00:00+02:00'],
    ['Coolerbox', 100, 150, '2026-11-25T00:00:00+02:00', '2026-12-20T00:00:00+02:00'],
  ])
  const now = new Date().toISOString()
  await ev({
    title: 'Maseru Comedy Night (demo)', cat: 'entertainment', mode: 'venue', venue: 'Demo Hall, Kingsway, Maseru',
    starts: '2027-01-23T19:00:00+02:00', ends: '2027-01-23T22:30:00+02:00', text: 'A made-up demo event for trying the app: stand-up comedy with local comedians.',
  }, [['VIP', 300, 40, now, '2027-01-23T19:00:00+02:00'], ['Standard', 150, 200, now, '2027-01-23T19:00:00+02:00']])
  await ev({
    title: 'Digital Skills Webinar (demo)', cat: 'business', mode: 'online', venue: null,
    starts: '2027-01-10T10:00:00+02:00', ends: '2027-01-10T12:00:00+02:00', text: 'A made-up online demo event: two hours on growing a small business with mobile money. The joining link comes with your ticket.',
  }, [['Online pass', 50, 500, now, '2027-01-10T10:00:00+02:00']])
}
