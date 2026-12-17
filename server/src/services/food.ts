// Food delivery: restaurants (Meituan-style), reusing Rides for couriers, the map and dispatch.
//
// The customer builds a cart from a restaurant's menu, drops a pin and pays with the PIN: the TOTAL (food + delivery
// fee + service fee) is HELD outside the wallets (ledger kind 'market', like marketplace escrow). The restaurant (a
// merchant business account, in the Business app) accepts and cooks. Couriers are Rides drivers who switched on
// Deliveries: the order is offered to those near the restaurant (when it's accepted, or when it's ready: a portal
// setting) and the first to take it gets it. The courier finishes with the customer's 4-digit code; then the restaurant
// gets the subtotal less ETL's commission and the courier gets the delivery fee ('market_payout'). ETL keeps the
// commission and the service fee. Rejected, not accepted in time, or cancelled before pickup: everything goes back
// ('market_refund'). All amounts are PLACEHOLDERS (Portal › Food › Settings) until ETL confirms.
//
// Cash on delivery (the customer's choice at checkout, a portal switch): nothing is held. The courier collects the whole
// total at the door, still only with the customer's code. The restaurant is paid food less commission by EcoCash as
// usual; the courier keeps the delivery fee from the cash, and the food + service fee is taken from the courier's
// wallet, or added to the cash balance they owe (the SAME balance and limit as Rides cash commission: over the limit
// they can't go online for rides or deliveries). Rejected, expired or cancelled cash orders: nothing to refund.
import type {
  AdminFoodOrder, AdminFoodRestaurant, FoodCartLine, FoodCategory, FoodCourierCard, FoodCourierHome, FoodExtra, FoodHome, FoodItem, FoodItemBody,
  FoodKitchen, FoodKitchenRestaurant, FoodOffer, FoodOrder, FoodOrderBody, FoodOrderLine, FoodOrderStatus, FoodPayMethod, FoodQuote, FoodRestaurant,
  FoodRestaurantBody, FoodRestaurantCard, FoodRestaurantStatus, FoodSettings, FoodSummary, Page, RidePoint,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { conflict, forbidden, notFound, validation } from '../errors'
import { newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import type { Outbox } from '../realtime/outbox'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { debitDriverOrOwe, distanceKm, driverOverCashLimit, getRideSettings, nearbyDrivers, type DriverRow } from './rides'
import { getUsers, type UserRow } from './users'

// ---------- settings ----------

/** PLACEHOLDERS until ETL confirms; all editable in Portal › Food › Settings. */
export const DEFAULT_FOOD: FoodSettings = {
  enabled: true,
  commissionPercent: 10,
  deliveryBase: 15,
  deliveryPerKm: 4,
  serviceFee: 2,
  acceptMinutes: 5,
  dispatchAt: 'accepted',
  courierRadiusKm: 5,
  offerMinutes: 3,
  cashEnabled: true,
  maxCashOrder: 500,
  newCustomerCashPerDay: 3,
  cuisines: [
    { id: 'basotho', name: 'Basotho meals' },
    { id: 'fast-food', name: 'Fast food' },
    { id: 'pizza', name: 'Pizza' },
    { id: 'chicken', name: 'Chicken' },
    { id: 'grill', name: 'Grill & braai' },
    { id: 'bakery', name: 'Bakery & coffee' },
    { id: 'drinks', name: 'Drinks' },
  ],
}

export async function getFoodSettings(q: Queryable): Promise<FoodSettings> {
  const s = await getSetting<Partial<FoodSettings>>(q, 'food')
  return { ...DEFAULT_FOOD, ...(s ?? {}) }
}

export async function setFoodSettings(q: Queryable, s: FoodSettings): Promise<FoodSettings> {
  const ids = s.cuisines.map((c) => c.id)
  if (new Set(ids).size !== ids.length) throw validation('Each cuisine needs its own id')
  await setSetting(q, 'food', s)
  return getFoodSettings(q)
}

// ---------- rows ----------

interface RestaurantRow {
  id: string; owner_id: string; name: string; cuisine: string; description: string; photo: string | null; address: string; lat: number; lng: number
  open_time: string; close_time: string; prep_minutes: number; radius_km: string | number; min_order_cents: string | number; is_open: boolean
  status: FoodRestaurantStatus; note: string | null; demo: boolean; created_at: Date
}
interface CategoryRow { id: string; restaurant_id: string; name: string; sort: number }
interface ItemRow {
  id: string; restaurant_id: string; category_id: string | null; name: string; description: string; price_cents: string | number; photo: string | null
  available: boolean; extras: unknown; sort: number
}
interface StoredLine { itemId: string; name: string; qty: number; unitCents: number; extras: { name: string; cents: number }[]; lineCents: number }
interface OrderRow {
  id: string; reference: string; client_id: string; customer_id: string; restaurant_id: string; owner_id: string; courier_id: string | null; status: FoodOrderStatus
  items: unknown; subtotal_cents: string | number; delivery_fee_cents: string | number; service_fee_cents: string | number; total_cents: string | number
  commission_percent: string | number; commission_cents: string | number; distance_km: string | number; drop_name: string; drop_lat: number; drop_lng: number
  note: string | null; code: string; code_attempts: number; held_tx: string | null; accept_by: Date; offered_at: Date | null; offer_round: number
  accepted_at: Date | null; ready_at: Date | null; courier_at: Date | null; picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null
  cancelled_by: 'customer' | 'restaurant' | 'admin' | 'system' | null; cancel_reason: string | null; created_at: Date
  pay_method: FoodPayMethod; cash_debit: 'paid' | 'owed' | null
}
/** What the customer is told about their money when an order doesn't go ahead. */
const moneyBack = (o: OrderRow) => (o.pay_method === 'cash' ? 'Nothing was charged.' : `${formatM(Number(o.total_cents))} is back in your wallet.`)
type CourierRow = DriverRow & { delivers?: boolean }

const ACTIVE: FoodOrderStatus[] = ['placed', 'accepted', 'preparing', 'ready', 'picked_up']
/** Courier has it but hasn't delivered yet. */
const COURIER_BUSY: FoodOrderStatus[] = ['accepted', 'preparing', 'ready', 'picked_up']
const round2 = (n: number) => Math.round(n * 100) / 100
/** Road distance is roughly 1.3 × the straight line in town; average speed for ETAs. */
const ROAD_FACTOR = 1.3
const TOWN_KMH = 25
const MAX_RESTAURANTS_PER_OWNER = 10
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name
const orderUrl = (id: string) => ({ url: `/food/order/${id}` })
const kitchenUrl = { url: '/food/kitchen' }
const courierUrl = { url: '/rides/driver' }
const json = <T>(v: unknown, d: T): T => (v == null ? d : typeof v === 'string' ? (JSON.parse(v) as T) : (v as T))
const travelMinutes = (km: number) => Math.max(1, Math.round((km / TOWN_KMH) * 60))
const dispatchStatuses = (s: FoodSettings): FoodOrderStatus[] => (s.dispatchAt === 'accepted' ? ['accepted', 'preparing', 'ready'] : ['ready'])

/** Minutes since midnight, Lesotho time (UTC+2 all year). */
function lesothoMinutes(at = new Date()): number {
  return ((at.getUTCHours() + 2) % 24) * 60 + at.getUTCMinutes()
}
const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return h * 60 + m
}
/** Within opening hours. Same open and close time = open all day; close before open = past midnight. */
export function withinHours(open: string, close: string, at = new Date()): boolean {
  const o = toMin(open)
  const c = toMin(close)
  const now = lesothoMinutes(at)
  if (o === c) return true
  return o < c ? now >= o && now < c : now >= o || now < c
}
const openNow = (r: RestaurantRow) => r.status === 'approved' && r.is_open && withinHours(r.open_time, r.close_time)

export function deliveryFeeCents(s: FoodSettings, roadKm: number): number {
  return Math.ceil(s.deliveryBase + s.deliveryPerKm * roadKm) * 100
}

function toItem(i: ItemRow): FoodItem {
  const out: FoodItem = {
    id: i.id, categoryId: i.category_id, name: i.name, description: i.description, price: fromCents(Number(i.price_cents)), available: i.available,
    extras: json<FoodExtra[]>(i.extras, []),
  }
  if (i.photo) out.photo = i.photo
  return out
}

function toCard(r: RestaurantRow, s: FoodSettings, at?: RidePoint): FoodRestaurantCard {
  const c: FoodRestaurantCard = {
    id: r.id, name: r.name, cuisine: r.cuisine, description: r.description, address: r.address, lat: Number(r.lat), lng: Number(r.lng),
    openTime: r.open_time, closeTime: r.close_time, openNow: openNow(r), prepMinutes: r.prep_minutes, minOrder: fromCents(Number(r.min_order_cents)),
    radiusKm: Number(r.radius_km),
  }
  if (r.photo) c.photo = r.photo
  if (at) {
    const km = distanceKm(at, { lat: Number(r.lat), lng: Number(r.lng) })
    const road = round2(km * ROAD_FACTOR)
    c.distanceKm = round2(km)
    c.deliveryFee = fromCents(deliveryFeeCents(s, road))
    c.etaMinutes = r.prep_minutes + travelMinutes(road) + 5
    c.delivers = km <= Number(r.radius_km)
  }
  return c
}

async function menusFor(q: Queryable, ids: string[]): Promise<Map<string, { menu: FoodCategory[]; other: FoodItem[] }>> {
  const out = new Map(ids.map((id) => [id, { menu: [] as FoodCategory[], other: [] as FoodItem[] }]))
  if (!ids.length) return out
  const cats = await q.query<CategoryRow>('SELECT * FROM food_categories WHERE restaurant_id = ANY($1) ORDER BY sort, name', [ids])
  const items = await q.query<ItemRow>('SELECT * FROM food_items WHERE restaurant_id = ANY($1) ORDER BY sort, name', [ids])
  const byCat = new Map<string, FoodCategory>()
  for (const c of cats) {
    const fc: FoodCategory = { id: c.id, name: c.name, items: [] }
    byCat.set(c.id, fc)
    out.get(c.restaurant_id)?.menu.push(fc)
  }
  for (const i of items) {
    const cat = i.category_id ? byCat.get(i.category_id) : undefined
    if (cat) cat.items.push(toItem(i))
    else out.get(i.restaurant_id)?.other.push(toItem(i))
  }
  return out
}

async function restaurantRow(q: Queryable, id: string): Promise<RestaurantRow> {
  const [r] = await q.query<RestaurantRow>('SELECT * FROM food_restaurants WHERE id = $1', [id])
  if (!r) throw notFound('Restaurant not found')
  return r
}

async function orderRow(q: Queryable, id: string, lock = false): Promise<OrderRow> {
  const [o] = await q.query<OrderRow>(`SELECT * FROM food_orders WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  if (!o) throw notFound('Order not found')
  return o
}

function linesOf(o: OrderRow): FoodOrderLine[] {
  return json<StoredLine[]>(o.items, []).map((l) => ({
    itemId: l.itemId, name: l.name, qty: l.qty, unitPrice: fromCents(l.unitCents), extras: l.extras.map((e) => ({ name: e.name, price: fromCents(e.cents) })),
    lineTotal: fromCents(l.lineCents),
  }))
}

/** The viewer's view of orders: customer, restaurant owner or courier. */
async function toOrders(q: Queryable, rows: OrderRow[], viewerId: string): Promise<FoodOrder[]> {
  if (!rows.length) return []
  const rIds = [...new Set(rows.map((o) => o.restaurant_id))]
  const rests = new Map((await q.query<RestaurantRow>('SELECT * FROM food_restaurants WHERE id = ANY($1)', [rIds])).map((r) => [r.id, r]))
  const courierIds = [...new Set(rows.map((o) => o.courier_id).filter((x): x is string => !!x))]
  const couriers = courierIds.length ? new Map((await q.query<CourierRow>('SELECT * FROM ride_drivers WHERE user_id = ANY($1)', [courierIds])).map((d) => [d.user_id, d])) : new Map<string, CourierRow>()
  const users = await getUsers(q, [...new Set([...rows.map((o) => o.customer_id), ...courierIds])])
  return rows.map((o) => {
    const r = rests.get(o.restaurant_id)!
    const as: FoodOrder['as'] = o.customer_id === viewerId ? 'customer' : o.owner_id === viewerId ? 'restaurant' : 'courier'
    const subtotal = Number(o.subtotal_cents)
    const out: FoodOrder = {
      id: o.id, reference: o.reference, as, status: o.status, payMethod: o.pay_method,
      restaurant: { id: r.id, name: r.name, address: r.address, lat: Number(r.lat), lng: Number(r.lng), ...(r.photo ? { photo: r.photo } : {}) },
      lines: linesOf(o), subtotal: fromCents(subtotal), deliveryFee: fromCents(Number(o.delivery_fee_cents)), serviceFee: fromCents(Number(o.service_fee_cents)),
      total: fromCents(Number(o.total_cents)), distanceKm: Number(o.distance_km), drop: { name: o.drop_name, lat: Number(o.drop_lat), lng: Number(o.drop_lng) },
      acceptBy: iso(o.accept_by), createdAt: iso(o.created_at),
    }
    if (o.note) out.note = o.note
    if (o.accepted_at) out.acceptedAt = iso(o.accepted_at)
    if (o.ready_at) out.readyAt = iso(o.ready_at)
    if (o.picked_up_at) out.pickedUpAt = iso(o.picked_up_at)
    if (o.delivered_at) out.deliveredAt = iso(o.delivered_at)
    if (o.cancelled_by) out.cancelledBy = o.cancelled_by
    if (o.cancel_reason) out.cancelReason = o.cancel_reason
    if (as === 'customer') {
      if (ACTIVE.includes(o.status)) out.code = o.code
    } else {
      // Never the customer's phone number: first name only.
      out.customerName = firstName(users.get(o.customer_id)?.name ?? 'Customer')
      out.payout = as === 'restaurant' ? fromCents(subtotal - Number(o.commission_cents)) : fromCents(Number(o.delivery_fee_cents))
      if (as === 'courier' && o.pay_method === 'cash') out.cashToCollect = fromCents(Number(o.total_cents))
    }
    const d = o.courier_id ? couriers.get(o.courier_id) : undefined
    if (d) {
      const card: FoodCourierCard = { name: firstName(users.get(d.user_id)?.name ?? 'Courier'), vehicle: `${d.vehicle_colour} ${d.vehicle_make} ${d.vehicle_model}`, plate: d.vehicle_plate }
      if (ACTIVE.includes(o.status) && d.lat != null && d.lng != null) card.position = { lat: Number(d.lat), lng: Number(d.lng) }
      out.courier = card
    }
    if (ACTIVE.includes(o.status)) {
      const toDrop = Number(o.distance_km)
      if (o.status === 'picked_up' && out.courier?.position) out.etaMinutes = travelMinutes(distanceKm(out.courier.position, out.drop) * ROAD_FACTOR)
      else if (o.status === 'ready') out.etaMinutes = travelMinutes(toDrop) + 5
      else out.etaMinutes = r.prep_minutes + travelMinutes(toDrop) + 5
    }
    return out
  })
}

async function viewOrder(q: Queryable, me: UserRow, o: OrderRow): Promise<FoodOrder> {
  return (await toOrders(q, [o], me.id))[0]
}

// ---------- customers ----------

function checkPoint(p: RidePoint, what: string) {
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng) || Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180) throw validation(`Choose the ${what} again`)
}

export async function foodHome(ctx: Ctx, me: UserRow, at: RidePoint | null, search: string, cuisine: string): Promise<FoodHome> {
  await sweep(ctx)
  const s = await getFoodSettings(ctx.db)
  const rows = await ctx.db.query<RestaurantRow>(
    `SELECT * FROM food_restaurants WHERE status = 'approved'
       AND ($1 = '' OR name ILIKE '%' || $1 || '%' OR description ILIKE '%' || $1 || '%'
            OR EXISTS (SELECT 1 FROM food_items i WHERE i.restaurant_id = food_restaurants.id AND i.name ILIKE '%' || $1 || '%'))
       AND ($2 = '' OR cuisine = $2)
     ORDER BY name LIMIT 300`,
    [search.trim().slice(0, 60), cuisine],
  )
  const cards = rows.map((r) => toCard(r, s, at ?? undefined))
  // Open first, then nearest.
  cards.sort((a, b) => Number(b.openNow) - Number(a.openNow) || (a.distanceKm ?? 0) - (b.distanceKm ?? 0))
  const mine = await ctx.db.query<OrderRow>('SELECT * FROM food_orders WHERE customer_id = $1 AND status = ANY($2) ORDER BY created_at DESC', [me.id, ACTIVE])
  return { enabled: s.enabled, cuisines: s.cuisines, restaurants: cards, current: await toOrders(ctx.db, mine, me.id), serviceFee: s.serviceFee, cashEnabled: s.cashEnabled, maxCashOrder: s.maxCashOrder }
}

export async function restaurantFor(q: Queryable, id: string, at: RidePoint | null): Promise<FoodRestaurant> {
  const s = await getFoodSettings(q)
  const r = await restaurantRow(q, id)
  if (r.status !== 'approved') throw notFound('Restaurant not found')
  const m = (await menusFor(q, [r.id])).get(r.id)!
  return { ...toCard(r, s, at ?? undefined), menu: m.menu, other: m.other }
}

/** Prices a cart from the current menu (never from the app's prices). */
async function priceCart(q: Queryable, r: RestaurantRow, cart: FoodCartLine[]): Promise<{ lines: StoredLine[]; subtotal: number }> {
  if (!cart.length) throw validation('Add something to your order')
  const items = new Map((await q.query<ItemRow>('SELECT * FROM food_items WHERE restaurant_id = $1', [r.id])).map((i) => [i.id, i]))
  const lines: StoredLine[] = []
  for (const c of cart) {
    const i = items.get(c.itemId)
    if (!i) throw validation('Something in your cart is no longer on the menu')
    if (!i.available) throw validation(`${i.name} is sold out`)
    const offered = json<FoodExtra[]>(i.extras, [])
    const extras = [...new Set(c.extras ?? [])].map((id) => {
      const e = offered.find((x) => x.id === id)
      if (!e) throw validation(`That extra isn’t offered with ${i.name} any more`)
      return { name: e.name, cents: Math.round(e.price * 100) }
    })
    const unit = Number(i.price_cents)
    const lineCents = (unit + extras.reduce((a, e) => a + e.cents, 0)) * c.qty
    lines.push({ itemId: i.id, name: i.name, qty: c.qty, unitCents: unit, extras, lineCents })
  }
  return { lines, subtotal: lines.reduce((a, l) => a + l.lineCents, 0) }
}

interface Priced { lines: StoredLine[]; subtotal: number; delivery: number; service: number; total: number; roadKm: number; eta: number; problem?: string }

async function price(q: Queryable, s: FoodSettings, r: RestaurantRow, cart: FoodCartLine[], drop: RidePoint): Promise<Priced> {
  checkPoint(drop, 'delivery address')
  const { lines, subtotal } = await priceCart(q, r, cart)
  const km = distanceKm({ lat: Number(r.lat), lng: Number(r.lng) }, drop)
  const roadKm = round2(km * ROAD_FACTOR)
  const delivery = deliveryFeeCents(s, roadKm)
  const service = Math.round(s.serviceFee * 100)
  let problem: string | undefined
  if (!s.enabled) problem = 'Food delivery isn’t available right now'
  else if (r.status !== 'approved') problem = 'This restaurant isn’t taking orders'
  else if (!openNow(r)) problem = `${r.name} is closed right now (open ${r.open_time}–${r.close_time})`
  else if (km > Number(r.radius_km)) problem = `${r.name} delivers up to ${Number(r.radius_km)} km away. Choose a nearer address`
  else if (subtotal < Number(r.min_order_cents)) problem = `The minimum order at ${r.name} is ${formatM(Number(r.min_order_cents))}`
  return { lines, subtotal, delivery, service, total: subtotal + delivery + service, roadKm, eta: r.prep_minutes + travelMinutes(roadKm) + 5, problem }
}

export async function quoteOrder(q: Queryable, restaurantId: string, cart: FoodCartLine[], drop: RidePoint): Promise<FoodQuote> {
  const s = await getFoodSettings(q)
  const r = await restaurantRow(q, restaurantId)
  const p = await price(q, s, r, cart, drop)
  const out: FoodQuote = {
    lines: linesOf({ items: p.lines } as OrderRow), subtotal: fromCents(p.subtotal), deliveryFee: fromCents(p.delivery), serviceFee: fromCents(p.service),
    total: fromCents(p.total), distanceKm: p.roadKm, etaMinutes: p.eta,
  }
  if (p.problem) out.problem = p.problem
  return out
}

async function hold(ctx: Ctx, q: Queryable, out: Outbox, from: string, cents: number, label: string): Promise<string> {
  const r = await ctx.ledger.transfer(q, { kind: 'market', fromUserId: from, toUserId: null, amountCents: cents, label })
  for (const [uid, c] of r.balances) out.balance(uid, c)
  return r.tx.id
}
async function payOut(ctx: Ctx, q: Queryable, out: Outbox, kind: 'market_payout' | 'market_refund', to: string, cents: number, label: string) {
  if (cents <= 0) return
  const r = await ctx.ledger.transfer(q, { kind, fromUserId: null, toUserId: to, amountCents: cents, label })
  for (const [uid, c] of r.balances) out.balance(uid, c)
}
async function refund(ctx: Ctx, q: Queryable, out: Outbox, o: OrderRow, why: string) {
  // Cash on delivery: nothing was taken, so nothing goes back.
  if (o.pay_method === 'cash') return
  await payOut(ctx, q, out, 'market_refund', o.customer_id, Number(o.total_cents), `Food ${o.reference} · ${why}`)
}

/** Cash on delivery rules (portal): switched on, total within the cash limit, and new customers limited per day. */
async function checkCashAllowed(q: Queryable, s: FoodSettings, me: UserRow, totalCents: number) {
  if (!s.cashEnabled) throw validation('Cash on delivery isn’t available right now. Pay with EcoCash')
  const max = Math.round(s.maxCashOrder * 100)
  if (totalCents > max) throw validation(`Cash on delivery is for orders up to ${formatM(max)}. Pay with EcoCash`)
  const [done] = await q.query<{ id: string }>(`SELECT id FROM food_orders WHERE customer_id = $1 AND status = 'delivered' LIMIT 1`, [me.id])
  if (done) return
  // Lesotho midnight as a UTC instant.
  const local = new Date(Date.now() + 2 * 3_600_000)
  const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 2 * 3_600_000)
  const [{ n }] = await q.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM food_orders WHERE customer_id = $1 AND pay_method = 'cash' AND created_at >= $2`, [me.id, day])
  if (Number(n) >= s.newCustomerCashPerDay) {
    throw validation(`You can place ${s.newCustomerCashPerDay} cash orders a day until your first order is delivered. Pay with EcoCash`)
  }
}

export async function placeOrder(ctx: Ctx, me: UserRow, b: FoodOrderBody): Promise<FoodOrder> {
  const [dup] = await ctx.db.query<OrderRow>('SELECT * FROM food_orders WHERE customer_id = $1 AND client_id = $2', [me.id, b.clientId])
  if (dup) return viewOrder(ctx.db, me, dup)
  const s = await getFoodSettings(ctx.db)
  const r = await restaurantRow(ctx.db, b.restaurantId)
  if (r.owner_id === me.id) throw validation('You can’t order from your own restaurant')
  const p = await price(ctx.db, s, r, b.items, b.drop)
  if (p.problem) throw validation(p.problem)
  paymentCents(fromCents(p.total), 'total')
  const method: FoodPayMethod = b.payMethod ?? 'ecocash'
  if (method === 'cash') await checkCashAllowed(ctx.db, s, me, p.total)
  else await checkPin(ctx.db, me, b.pin)
  const id = await ctx.tx(async (q, out) => {
    const orderId = newId()
    const [{ reference }] = await q.query<{ reference: string }>(`SELECT 'FD-' || lpad(nextval('food_order_seq')::text, 6, '0') AS reference`)
    const commission = Math.round((p.subtotal * s.commissionPercent) / 100)
    await q.query(
      `INSERT INTO food_orders (id, reference, client_id, customer_id, restaurant_id, owner_id, status, items, subtotal_cents, delivery_fee_cents, service_fee_cents,
         total_cents, commission_percent, commission_cents, distance_km, drop_name, drop_lat, drop_lng, note, code, accept_by, pay_method)
       VALUES ($1, $2, $3, $4, $5, $6, 'placed', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, now() + make_interval(mins => $20), $21)`,
      [orderId, reference, b.clientId, me.id, r.id, r.owner_id, JSON.stringify(p.lines), p.subtotal, p.delivery, p.service, p.total, s.commissionPercent, commission,
        p.roadKm, b.drop.name.trim().slice(0, 120) || 'Delivery address', b.drop.lat, b.drop.lng, b.note?.trim().slice(0, 300) || null, randomDigits(4), s.acceptMinutes, method],
    )
    if (method === 'ecocash') {
      const held = await hold(ctx, q, out, me.id, p.total, `Food ${reference} · ${r.name} (held until it’s delivered)`)
      await q.query('UPDATE food_orders SET held_tx = $2 WHERE id = $1', [orderId, held])
    }
    const count = p.lines.reduce((a, l) => a + l.qty, 0)
    out.notify({
      userIds: [r.owner_id], category: 'requests', title: 'New food order',
      body: `${reference} · ${count} item${count === 1 ? '' : 's'} · ${formatM(p.subtotal)}${method === 'cash' ? ' (cash on delivery: EcoCash still pays you)' : ''}. Accept within ${s.acceptMinutes} minutes.`, data: kitchenUrl,
    })
    return orderId
  })
  return viewOrder(ctx.db, me, await orderRow(ctx.db, id))
}

export async function myOrders(ctx: Ctx, me: UserRow): Promise<FoodOrder[]> {
  await sweep(ctx)
  const rows = await ctx.db.query<OrderRow>('SELECT * FROM food_orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50', [me.id])
  return toOrders(ctx.db, rows, me.id)
}

export async function orderFor(ctx: Ctx, me: UserRow, id: string): Promise<FoodOrder> {
  await sweep(ctx)
  const o = await orderRow(ctx.db, id)
  if (o.customer_id !== me.id && o.owner_id !== me.id && o.courier_id !== me.id) throw notFound('Order not found')
  return viewOrder(ctx.db, me, o)
}

/**
 * Cancel. The customer: only before the restaurant accepts (money back). The restaurant: before pickup (money back).
 * The courier: hands it back before pickup; it goes out to other couriers.
 */
export async function cancelOrder(ctx: Ctx, me: UserRow, id: string, reason?: string): Promise<FoodOrder> {
  const why = reason?.trim().slice(0, 200) || null
  await ctx.tx(async (q, out) => {
    const o = await orderRow(q, id, true)
    if (o.customer_id === me.id) {
      if (o.status !== 'placed') throw conflict(ACTIVE.includes(o.status) ? 'The restaurant is already making your order. It can’t be cancelled now' : `This order is ${o.status.replace('_', ' ')}`)
      await refund(ctx, q, out, o, 'cancelled: money back')
      await q.query(`UPDATE food_orders SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'customer', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, why])
      out.notify({ userIds: [o.owner_id], category: 'requests', title: 'Order cancelled', body: `The customer cancelled ${o.reference}.`, data: kitchenUrl })
      return
    }
    if (o.owner_id === me.id) {
      if (!['accepted', 'preparing', 'ready'].includes(o.status)) throw conflict(o.status === 'placed' ? 'Reject it instead' : `This order is ${o.status.replace('_', ' ')}`)
      if (!why) throw validation('Say why, so the customer knows')
      await refund(ctx, q, out, o, `cancelled by the restaurant: money back`)
      await q.query(`UPDATE food_orders SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'restaurant', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, why])
      out.notify({ userIds: [o.customer_id], category: 'money', title: 'Order cancelled', body: `The restaurant cancelled ${o.reference}: ${why}. ${moneyBack(o)}`, data: orderUrl(id) })
      if (o.courier_id) out.notify({ userIds: [o.courier_id], category: 'requests', title: 'Delivery cancelled', body: `${o.reference} was cancelled by the restaurant.`, data: courierUrl })
      return
    }
    if (o.courier_id === me.id) {
      if (o.status === 'picked_up') throw conflict('You have the food. Deliver it, or call EcoCash')
      if (!COURIER_BUSY.includes(o.status)) throw conflict(`This order is ${o.status.replace('_', ' ')}`)
      await q.query('UPDATE food_orders SET courier_id = NULL, courier_at = NULL, offered_at = now(), updated_at = now() WHERE id = $1', [id])
      await q.query('INSERT INTO food_declines (order_id, courier_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, me.id])
      const s = await getFoodSettings(q)
      await offerToCouriers(q, out, { ...o, courier_id: null }, s, o.offer_round, me.id)
      return
    }
    throw notFound('Order not found')
  })
  return orderFor(ctx, me, id)
}

// ---------- restaurants (Business app: kitchen) ----------

function requireMerchant(me: UserRow) {
  if (me.role !== 'merchant') throw forbidden('Open your merchant account in EcoCash Business to run a restaurant')
}

async function ownRestaurant(q: Queryable, me: UserRow, id: string): Promise<RestaurantRow> {
  requireMerchant(me)
  const r = await restaurantRow(q, id)
  if (r.owner_id !== me.id) throw notFound('Restaurant not found')
  return r
}

async function toKitchenRestaurants(q: Queryable, rows: RestaurantRow[]): Promise<FoodKitchenRestaurant[]> {
  const s = await getFoodSettings(q)
  const menus = await menusFor(q, rows.map((r) => r.id))
  return rows.map((r) => {
    const m = menus.get(r.id)!
    const k: FoodKitchenRestaurant = { ...toCard(r, s), menu: m.menu, other: m.other, status: r.status, isOpen: r.is_open }
    if (r.note) k.note = r.note
    return k
  })
}

export async function kitchen(ctx: Ctx, me: UserRow): Promise<FoodKitchen> {
  requireMerchant(me)
  await sweep(ctx)
  const rows = await ctx.db.query<RestaurantRow>('SELECT * FROM food_restaurants WHERE owner_id = $1 ORDER BY created_at', [me.id])
  const active = await ctx.db.query<OrderRow>('SELECT * FROM food_orders WHERE owner_id = $1 AND status = ANY($2) ORDER BY created_at', [me.id, ACTIVE])
  const recent = await ctx.db.query<OrderRow>('SELECT * FROM food_orders WHERE owner_id = $1 AND NOT (status = ANY($2)) ORDER BY created_at DESC LIMIT 30', [me.id, ACTIVE])
  const s = await getFoodSettings(ctx.db)
  return { restaurants: await toKitchenRestaurants(ctx.db, rows), active: await toOrders(ctx.db, active, me.id), recent: await toOrders(ctx.db, recent, me.id), cuisines: s.cuisines }
}

function checkRestaurant(b: FoodRestaurantBody, s: FoodSettings) {
  checkPoint(b, 'restaurant’s location')
  if (!s.cuisines.some((c) => c.id === b.cuisine)) throw validation('Choose a cuisine')
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.openTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.closeTime)) throw validation('Enter the hours as HH:MM')
}

export async function saveRestaurant(ctx: Ctx, me: UserRow, id: string | null, b: FoodRestaurantBody): Promise<FoodKitchenRestaurant> {
  requireMerchant(me)
  const s = await getFoodSettings(ctx.db)
  checkRestaurant(b, s)
  const values = [b.name.trim(), b.cuisine, b.description.trim(), b.photo?.trim() || null, b.address.trim(), b.lat, b.lng, b.openTime, b.closeTime, b.prepMinutes, b.radiusKm,
    Math.round(b.minOrder * 100), b.isOpen]
  let rid = id
  if (id) {
    await ownRestaurant(ctx.db, me, id)
    await ctx.db.query(
      `UPDATE food_restaurants SET name = $2, cuisine = $3, description = $4, photo = $5, address = $6, lat = $7, lng = $8, open_time = $9, close_time = $10,
         prep_minutes = $11, radius_km = $12, min_order_cents = $13, is_open = $14, updated_at = now() WHERE id = $1`,
      [id, ...values],
    )
  } else {
    const [{ n }] = await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM food_restaurants WHERE owner_id = $1', [me.id])
    if (Number(n) >= MAX_RESTAURANTS_PER_OWNER) throw conflict(`A business can have up to ${MAX_RESTAURANTS_PER_OWNER} restaurants`)
    rid = newId()
    // New restaurants wait for ETL's approval (Portal › Food).
    await ctx.db.query(
      `INSERT INTO food_restaurants (id, owner_id, name, cuisine, description, photo, address, lat, lng, open_time, close_time, prep_minutes, radius_km, min_order_cents, is_open)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [rid, me.id, ...values],
    )
  }
  return (await toKitchenRestaurants(ctx.db, [await restaurantRow(ctx.db, rid!)]))[0]
}

export async function addCategory(ctx: Ctx, me: UserRow, restaurantId: string, name: string): Promise<FoodKitchenRestaurant> {
  const r = await ownRestaurant(ctx.db, me, restaurantId)
  const [{ n }] = await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM food_categories WHERE restaurant_id = $1', [r.id])
  if (Number(n) >= 40) throw conflict('Up to 40 menu sections')
  await ctx.db.query('INSERT INTO food_categories (id, restaurant_id, name, sort) VALUES ($1, $2, $3, $4)', [newId(), r.id, name.trim(), Number(n)])
  return (await toKitchenRestaurants(ctx.db, [r]))[0]
}

export async function removeCategory(ctx: Ctx, me: UserRow, restaurantId: string, categoryId: string): Promise<FoodKitchenRestaurant> {
  const r = await ownRestaurant(ctx.db, me, restaurantId)
  const del = await ctx.db.query<{ id: string }>('DELETE FROM food_categories WHERE id = $1 AND restaurant_id = $2 RETURNING id', [categoryId, r.id])
  if (!del.length) throw notFound('Menu section not found')
  return (await toKitchenRestaurants(ctx.db, [r]))[0]
}

export async function saveItem(ctx: Ctx, me: UserRow, restaurantId: string, itemId: string | null, b: FoodItemBody): Promise<FoodKitchenRestaurant> {
  const r = await ownRestaurant(ctx.db, me, restaurantId)
  if (b.categoryId) {
    const [c] = await ctx.db.query<{ id: string }>('SELECT id FROM food_categories WHERE id = $1 AND restaurant_id = $2', [b.categoryId, r.id])
    if (!c) throw validation('Choose a menu section of this restaurant')
  }
  const priceCents = paymentCents(b.price, 'price')
  // Extras keep their id when the name is unchanged (carts in progress still match).
  let old: FoodExtra[] = []
  if (itemId) {
    const [i] = await ctx.db.query<ItemRow>('SELECT * FROM food_items WHERE id = $1 AND restaurant_id = $2', [itemId, r.id])
    if (!i) throw notFound('Menu item not found')
    old = json<FoodExtra[]>(i.extras, [])
  }
  const extras: FoodExtra[] = b.extras.map((e) => ({ id: old.find((o) => o.name === e.name.trim())?.id ?? newId(), name: e.name.trim(), price: Math.round(e.price * 100) / 100 }))
  const values = [b.categoryId, b.name.trim(), b.description.trim(), priceCents, b.photo?.trim() || null, b.available, JSON.stringify(extras)]
  if (itemId) {
    await ctx.db.query(
      `UPDATE food_items SET category_id = $3, name = $4, description = $5, price_cents = $6, photo = $7, available = $8, extras = $9, updated_at = now()
       WHERE id = $1 AND restaurant_id = $2`,
      [itemId, r.id, ...values],
    )
  } else {
    const [{ n }] = await ctx.db.query<{ n: string | number }>('SELECT count(*) AS n FROM food_items WHERE restaurant_id = $1', [r.id])
    if (Number(n) >= 300) throw conflict('Up to 300 menu items')
    await ctx.db.query(
      `INSERT INTO food_items (id, restaurant_id, category_id, name, description, price_cents, photo, available, extras, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [newId(), r.id, ...values, Number(n)],
    )
  }
  return (await toKitchenRestaurants(ctx.db, [r]))[0]
}

export async function removeItem(ctx: Ctx, me: UserRow, restaurantId: string, itemId: string): Promise<FoodKitchenRestaurant> {
  const r = await ownRestaurant(ctx.db, me, restaurantId)
  const del = await ctx.db.query<{ id: string }>('DELETE FROM food_items WHERE id = $1 AND restaurant_id = $2 RETURNING id', [itemId, r.id])
  if (!del.length) throw notFound('Menu item not found')
  return (await toKitchenRestaurants(ctx.db, [r]))[0]
}

async function ownOrder(q: Queryable, me: UserRow, id: string): Promise<OrderRow> {
  requireMerchant(me)
  const o = await orderRow(q, id, true)
  if (o.owner_id !== me.id) throw notFound('Order not found')
  return o
}

/** The restaurant moves an order along: accept, reject (money back), preparing, ready. */
export async function kitchenStep(ctx: Ctx, me: UserRow, id: string, step: 'accept' | 'reject' | 'preparing' | 'ready', reason?: string): Promise<FoodOrder> {
  await ctx.tx(async (q, out) => {
    const o = await ownOrder(q, me, id)
    const s = await getFoodSettings(q)
    const r = await restaurantRow(q, o.restaurant_id)
    if (step === 'accept') {
      if (o.status !== 'placed') throw conflict(o.status === 'expired' ? 'Too late: this order expired' : `This order is ${o.status.replace('_', ' ')}`)
      await q.query(`UPDATE food_orders SET status = 'accepted', accepted_at = now(), updated_at = now() WHERE id = $1`, [id])
      out.notify({ userIds: [o.customer_id], category: 'requests', title: 'Order accepted', body: `${r.name} is making ${o.reference}. About ${r.prep_minutes + travelMinutes(Number(o.distance_km)) + 5} minutes.`, data: orderUrl(id) })
      if (s.dispatchAt === 'accepted') await offerToCouriers(q, out, { ...o, status: 'accepted' }, s, 0)
      return
    }
    if (step === 'reject') {
      if (o.status !== 'placed') throw conflict(`This order is ${o.status.replace('_', ' ')}`)
      const why = reason?.trim().slice(0, 200) || 'The restaurant can’t take it right now'
      await refund(ctx, q, out, o, 'the restaurant couldn’t take it: money back')
      await q.query(`UPDATE food_orders SET status = 'rejected', cancelled_at = now(), cancelled_by = 'restaurant', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, why])
      out.notify({ userIds: [o.customer_id], category: 'money', title: 'Order not accepted', body: `${r.name} couldn’t take ${o.reference}: ${why}. ${moneyBack(o)}`, data: orderUrl(id) })
      return
    }
    if (step === 'preparing') {
      if (o.status !== 'accepted') throw conflict(`This order is ${o.status.replace('_', ' ')}`)
      await q.query(`UPDATE food_orders SET status = 'preparing', updated_at = now() WHERE id = $1`, [id])
      return
    }
    if (!['accepted', 'preparing'].includes(o.status)) throw conflict(`This order is ${o.status.replace('_', ' ')}`)
    await q.query(`UPDATE food_orders SET status = 'ready', ready_at = now(), accepted_at = COALESCE(accepted_at, now()), updated_at = now() WHERE id = $1`, [id])
    if (o.courier_id) out.notify({ userIds: [o.courier_id], category: 'requests', title: 'Food is ready', body: `${o.reference} is ready at ${r.name}.`, data: courierUrl, channels: ['push'] })
    else if (s.dispatchAt === 'ready' || !o.offered_at) await offerToCouriers(q, out, { ...o, status: 'ready' }, s, 0)
  })
  return orderFor(ctx, me, id)
}

// ---------- couriers (Rides drivers with Deliveries on) ----------

async function courierRow(q: Queryable, me: UserRow): Promise<CourierRow | null> {
  const [d] = await q.query<CourierRow>('SELECT * FROM ride_drivers WHERE user_id = $1', [me.id])
  return d ?? null
}
async function requireCourier(q: Queryable, me: UserRow): Promise<CourierRow> {
  const d = await courierRow(q, me)
  if (!d || d.status !== 'approved') throw forbidden('Only approved Rides drivers can deliver food')
  if (!d.delivers) throw forbidden('Switch on Deliveries first')
  return d
}
async function courierBusy(q: Queryable, userId: string): Promise<boolean> {
  const [f] = await q.query<{ id: string }>('SELECT id FROM food_orders WHERE courier_id = $1 AND status = ANY($2) LIMIT 1', [userId, COURIER_BUSY])
  if (f) return true
  const [r] = await q.query<{ id: string }>(`SELECT id FROM rides WHERE driver_id = $1 AND status IN ('accepted', 'arrived', 'in_trip') LIMIT 1`, [userId])
  return !!r
}

const radiusFor = (s: FoodSettings, round: number) => s.courierRadiusKm * (1 + Math.min(round, 4) * 0.5)

/** Pushes the order to free, online couriers near the restaurant (the radius widens each round). */
async function offerToCouriers(q: Queryable, out: Outbox, o: OrderRow, s: FoodSettings, round: number, except?: string) {
  const r = await restaurantRow(q, o.restaurant_id)
  await q.query('UPDATE food_orders SET offered_at = now(), offer_round = $2 WHERE id = $1', [o.id, round])
  const limit = Math.round((await getRideSettings(q)).driverDebtLimit * 100)
  const near = (await nearbyDrivers(q, { lat: Number(r.lat), lng: Number(r.lng) }, radiusFor(s, round), except))
    .filter((x) => (x.driver as CourierRow).delivers && x.driver.user_id !== o.customer_id && x.driver.user_id !== o.owner_id
      && Number(x.driver.commission_owed_cents) <= limit)
  const free: string[] = []
  for (const x of near) if (!(await courierBusy(q, x.driver.user_id))) free.push(x.driver.user_id)
  if (!free.length) return
  out.notify({
    userIds: free, category: 'requests', title: 'Delivery request',
    body: `${r.name} → ${o.drop_name} · fee ${formatM(Number(o.delivery_fee_cents))}`, data: courierUrl, channels: ['push'],
  })
}

export async function courierHome(ctx: Ctx, me: UserRow): Promise<FoodCourierHome> {
  await sweep(ctx)
  const d = await courierRow(ctx.db, me)
  const rows = await ctx.db.query<OrderRow>('SELECT * FROM food_orders WHERE courier_id = $1 ORDER BY created_at DESC LIMIT 20', [me.id])
  const orders = await toOrders(ctx.db, rows, me.id)
  const local = new Date(Date.now() + 2 * 3_600_000)
  // Lesotho midnight as a UTC instant.
  const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 2 * 3_600_000)
  const [e] = await ctx.db.query<{ c: string | number | null }>(`SELECT sum(delivery_fee_cents) AS c FROM food_orders WHERE courier_id = $1 AND status = 'delivered' AND delivered_at >= $2`, [me.id, day])
  const rs = await getRideSettings(ctx.db)
  return {
    approved: d?.status === 'approved', delivers: !!d?.delivers, online: !!d?.online && d?.status === 'approved',
    current: orders.find((o) => COURIER_BUSY.includes(o.status)) ?? null, recent: orders.filter((o) => !COURIER_BUSY.includes(o.status)),
    earnedToday: fromCents(Number(e?.c ?? 0)),
    cashOwed: fromCents(Number(d?.commission_owed_cents ?? 0)), debtLimit: rs.driverDebtLimit,
  }
}

export async function setDelivers(ctx: Ctx, me: UserRow, on: boolean): Promise<FoodCourierHome> {
  const d = await courierRow(ctx.db, me)
  if (!d || d.status !== 'approved') throw forbidden('Only approved Rides drivers can deliver food')
  await ctx.db.query('UPDATE ride_drivers SET delivers = $2, updated_at = now() WHERE user_id = $1', [me.id, on])
  return courierHome(ctx, me)
}

/** Orders a free, online courier can take: unassigned, couriers wanted, restaurant within the (widened) radius. */
export async function courierOffers(ctx: Ctx, me: UserRow): Promise<FoodOffer[]> {
  await sweep(ctx)
  const d = await requireCourier(ctx.db, me)
  if (!d.online || d.lat == null || d.lng == null) return []
  if (await courierBusy(ctx.db, me.id)) return []
  if (await driverOverCashLimit(ctx.db, me.id)) return []
  const s = await getFoodSettings(ctx.db)
  const rows = await ctx.db.query<OrderRow & { r_name: string; r_address: string; r_lat: number; r_lng: number }>(
    `SELECT o.*, r.name AS r_name, r.address AS r_address, r.lat AS r_lat, r.lng AS r_lng FROM food_orders o JOIN food_restaurants r ON r.id = o.restaurant_id
     WHERE o.courier_id IS NULL AND o.status = ANY($2) AND o.customer_id <> $1 AND o.owner_id <> $1
       AND NOT EXISTS (SELECT 1 FROM food_declines x WHERE x.order_id = o.id AND x.courier_id = $1)
     ORDER BY o.created_at LIMIT 50`,
    [me.id, dispatchStatuses(s)],
  )
  const here = { lat: Number(d.lat), lng: Number(d.lng) }
  return rows
    .map((o) => ({ o, km: distanceKm(here, { lat: Number(o.r_lat), lng: Number(o.r_lng) }) }))
    .filter((x) => x.km <= radiusFor(s, x.o.offer_round))
    .sort((a, b) => a.km - b.km)
    .map(({ o, km }) => ({
      id: o.id, reference: o.reference, restaurant: { name: o.r_name, address: o.r_address, lat: Number(o.r_lat), lng: Number(o.r_lng) },
      drop: { name: o.drop_name, lat: Number(o.drop_lat), lng: Number(o.drop_lng) }, toRestaurantKm: round2(km * ROAD_FACTOR), distanceKm: Number(o.distance_km),
      fee: fromCents(Number(o.delivery_fee_cents)), status: o.status, items: json<StoredLine[]>(o.items, []).reduce((a, l) => a + l.qty, 0),
      payMethod: o.pay_method, ...(o.pay_method === 'cash' ? { cashToCollect: fromCents(Number(o.total_cents)) } : {}),
    }))
}

export async function declineDelivery(q: Queryable, me: UserRow, id: string): Promise<{ ok: true }> {
  await requireCourier(q, me)
  await orderRow(q, id)
  await q.query('INSERT INTO food_declines (order_id, courier_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, me.id])
  return { ok: true }
}

export async function takeDelivery(ctx: Ctx, me: UserRow, id: string): Promise<FoodOrder> {
  await ctx.tx(async (q, out) => {
    const d = await requireCourier(q, me)
    if (!d.online) throw conflict('Go online to take deliveries')
    if (await courierBusy(q, me.id)) throw conflict('Finish your current trip first')
    if (await driverOverCashLimit(q, me.id)) throw forbidden(`Pay the ${formatM(Number(d.commission_owed_cents))} you owe EcoCash from cash trips and orders first`)
    const s = await getFoodSettings(q)
    // Atomic: the first courier to take it wins.
    const [o] = await q.query<OrderRow>(
      `UPDATE food_orders SET courier_id = $2, courier_at = now(), updated_at = now()
       WHERE id = $1 AND courier_id IS NULL AND status = ANY($3) AND customer_id <> $2 AND owner_id <> $2 RETURNING *`,
      [id, me.id, dispatchStatuses(s)],
    )
    if (!o) {
      const cur = await orderRow(q, id)
      throw conflict(cur.courier_id ? 'Another courier already took this delivery' : `This order is ${cur.status.replace('_', ' ')}`)
    }
    out.notify({ userIds: [o.customer_id], category: 'requests', title: 'Courier on the way', body: `${firstName(me.name)} (${d.vehicle_colour} ${d.vehicle_make}, ${d.vehicle_plate}) will bring ${o.reference}.`, data: orderUrl(id) })
    out.notify({ userIds: [o.owner_id], category: 'requests', title: 'Courier assigned', body: `${firstName(me.name)} (${d.vehicle_plate}) will collect ${o.reference}.`, data: kitchenUrl, channels: ['push'] })
  })
  return orderFor(ctx, me, id)
}

async function courierOrder(q: Queryable, me: UserRow, id: string): Promise<OrderRow> {
  const o = await orderRow(q, id, true)
  if (o.courier_id !== me.id) throw notFound('Order not found')
  return o
}

export async function pickUp(ctx: Ctx, me: UserRow, id: string): Promise<FoodOrder> {
  await ctx.tx(async (q, out) => {
    const o = await courierOrder(q, me, id)
    if (o.status !== 'ready') throw conflict(o.status === 'picked_up' ? 'You already picked this up' : 'Wait until the restaurant marks it ready')
    await q.query(`UPDATE food_orders SET status = 'picked_up', picked_up_at = now(), updated_at = now() WHERE id = $1`, [id])
    out.notify({ userIds: [o.customer_id], category: 'requests', title: 'Your food is on the way', body: `${firstName(me.name)} picked up ${o.reference}. Your delivery code is ${o.code}.`, data: orderUrl(id) })
  })
  return orderFor(ctx, me, id)
}

/** The courier enters the customer's 4-digit code: then the restaurant and the courier are paid. */
export async function deliver(ctx: Ctx, me: UserRow, id: string, code: string): Promise<FoodOrder> {
  const wrong = await ctx.tx(async (q, out) => {
    const o = await courierOrder(q, me, id)
    if (o.status !== 'picked_up') throw conflict(o.status === 'delivered' ? 'This order is already delivered' : 'Pick the food up first')
    if (o.code_attempts >= 5) throw conflict('Too many wrong codes. Call EcoCash')
    if (code.trim() !== o.code) return true
    const subtotal = Number(o.subtotal_cents)
    const toRestaurant = subtotal - Number(o.commission_cents)
    const r = await restaurantRow(q, o.restaurant_id)
    await payOut(ctx, q, out, 'market_payout', o.owner_id, toRestaurant,
      `Food ${o.reference} · ${r.name} (food ${formatM(subtotal)} less ${Number(o.commission_percent)}% commission)`)
    const cash = o.pay_method === 'cash'
    // Cash on delivery: the courier keeps the delivery fee from the cash they collected (paid below for EcoCash orders).
    if (!cash) await payOut(ctx, q, out, 'market_payout', me.id, Number(o.delivery_fee_cents), `Food delivery ${o.reference} · ${r.name} → ${o.drop_name}`)
    await q.query(`UPDATE food_orders SET status = 'delivered', delivered_at = now(), updated_at = now() WHERE id = $1`, [id])
    out.notify({ userIds: [o.customer_id], category: 'money', title: 'Delivered', body: `Enjoy! You paid ${formatM(Number(o.total_cents))}${cash ? ' in cash' : ''} for ${o.reference} from ${r.name}.`, data: orderUrl(id) })
    out.notify({ userIds: [o.owner_id], category: 'money', title: 'Order paid', body: `${formatM(toRestaurant)} for ${o.reference} is in your wallet.`, data: kitchenUrl, channels: ['push'] })
    if (!cash) out.notify({ userIds: [me.id], category: 'money', title: 'Delivery fee received', body: `${formatM(Number(o.delivery_fee_cents))} for ${o.reference} is in your wallet.`, data: courierUrl, channels: ['push'] })
    return false
  })
  if (wrong) {
    await ctx.db.query('UPDATE food_orders SET code_attempts = code_attempts + 1 WHERE id = $1', [id])
    throw validation('That isn’t the customer’s delivery code')
  }
  const o = await orderRow(ctx.db, id)
  if (o.pay_method === 'cash' && !o.cash_debit) {
    // The courier holds the cash: food + service fee comes from their wallet, or is added to what they owe (shared with Rides).
    const owe = Number(o.subtotal_cents) + Number(o.service_fee_cents)
    const result = await debitDriverOrOwe(ctx, me.id, owe, `Food ${o.reference} · cash collected (food ${formatM(Number(o.subtotal_cents))} + service fee ${formatM(Number(o.service_fee_cents))})`, 'market')
    await ctx.db.query('UPDATE food_orders SET cash_debit = $2 WHERE id = $1', [id, result])
  }
  return orderFor(ctx, me, id)
}

// ---------- sweeper ----------

/** Orders the restaurant didn't accept in time expire (money back); orders no courier took go out again, wider. */
export async function sweep(ctx: Ctx): Promise<number> {
  let n = 0
  const due = await ctx.db.query<{ id: string }>(`SELECT id FROM food_orders WHERE status = 'placed' AND accept_by <= now() ORDER BY accept_by LIMIT 200`)
  for (const { id } of due) {
    try {
      await ctx.tx(async (q, out) => {
        const o = await orderRow(q, id, true)
        if (o.status !== 'placed' || new Date(o.accept_by).getTime() > Date.now()) return
        await refund(ctx, q, out, o, 'the restaurant didn’t answer: money back')
        await q.query(`UPDATE food_orders SET status = 'expired', cancelled_at = now(), cancelled_by = 'system', cancel_reason = 'Not accepted in time', updated_at = now() WHERE id = $1`, [id])
        out.notify({ userIds: [o.customer_id], category: 'money', title: 'Order not accepted', body: `The restaurant didn’t accept ${o.reference} in time. ${moneyBack(o)}`, data: orderUrl(id) })
        out.notify({ userIds: [o.owner_id], category: 'requests', title: 'Order missed', body: `${o.reference} expired because nobody accepted it.`, data: kitchenUrl })
        n++
      })
    } catch (err) {
      ctx.log.warn({ err: (err as Error).message, order: id }, 'food expiry failed')
    }
  }
  const s = await getFoodSettings(ctx.db)
  const stale = await ctx.db.query<OrderRow>(
    `SELECT * FROM food_orders WHERE courier_id IS NULL AND status = ANY($1) AND offered_at IS NOT NULL AND offered_at <= now() - make_interval(mins => $2) LIMIT 100`,
    [dispatchStatuses(s), s.offerMinutes],
  )
  for (const o of stale) {
    try {
      await ctx.tx((q, out) => offerToCouriers(q, out, o, s, o.offer_round + 1))
    } catch (err) {
      ctx.log.warn({ err: (err as Error).message, order: o.id }, 'food re-offer failed')
    }
  }
  return n
}

export function createFoodSweeper(ctx: Ctx, everyMs = 30_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => sweep(ctx).catch((err) => { ctx.log.warn({ err: (err as Error).message }, 'food sweep failed'); return 0 })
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

/** Two FICTIONAL demo restaurants of Ha Abia Cafe (merchant 1001), so ordering can be tried. Seeded databases only. */
export async function ensureDemoFood(q: Queryable) {
  const [owner] = await q.query<{ id: string }>(`SELECT id FROM users WHERE msisdn = '+26662888001' AND role = 'merchant'`)
  if (!owner) return
  const [has] = await q.query<{ id: string }>('SELECT id FROM food_restaurants WHERE demo LIMIT 1')
  if (has) return
  const places: { name: string; cuisine: string; description: string; address: string; lat: number; lng: number; open: string; close: string; prep: number; min: number
    menu: { section: string; items: { name: string; description: string; price: number; extras?: { name: string; price: number }[] }[] }[] }[] = [
    {
      name: 'Ha Abia Cafe Kitchen', cuisine: 'basotho', description: 'Home-style Basotho meals, burgers and fresh drinks (demo).', address: 'Ha Abia, Maseru (demo)',
      lat: -29.3285, lng: 27.4912, open: '07:00', close: '22:00', prep: 20, min: 30,
      menu: [
        { section: 'Basotho meals', items: [
          { name: 'Papa le nama', description: 'Maize meal with beef stew', price: 65, extras: [{ name: 'Extra meat', price: 20 }, { name: 'Chakalaka', price: 8 }] },
          { name: 'Papa le moroho', description: 'Maize meal with spinach', price: 40 },
          { name: 'Chicken & chips', description: 'Quarter chicken with chips', price: 55, extras: [{ name: 'Large chips', price: 10 }] },
        ] },
        { section: 'Burgers', items: [
          { name: 'Beef burger', description: 'Grilled beef patty, lettuce, tomato', price: 50, extras: [{ name: 'Cheese', price: 5 }, { name: 'Egg', price: 6 }] },
          { name: 'Chicken burger', description: 'Crumbed chicken fillet', price: 48, extras: [{ name: 'Cheese', price: 5 }] },
        ] },
        { section: 'Drinks', items: [
          { name: 'Cold drink 500 ml', description: 'Ask for the flavour in the note', price: 15 },
          { name: 'Rooibos tea', description: 'Hot, with milk or lemon', price: 12 },
        ] },
      ],
    },
    {
      name: 'Pioneer Pizza Corner', cuisine: 'pizza', description: 'Wood-fired pizzas and wings near Pioneer Mall (demo).', address: 'Pioneer Road, Maseru (demo)',
      lat: -29.3170, lng: 27.4850, open: '10:00', close: '23:00', prep: 25, min: 60,
      menu: [
        { section: 'Pizzas', items: [
          { name: 'Margherita', description: 'Tomato, mozzarella, basil', price: 85, extras: [{ name: 'Extra cheese', price: 15 }] },
          { name: 'Chicken & mushroom', description: 'Chicken, mushroom, mozzarella', price: 110, extras: [{ name: 'Extra cheese', price: 15 }, { name: 'Jalapeños', price: 10 }] },
        ] },
        { section: 'Sides', items: [
          { name: 'Chicken wings (6)', description: 'Spicy or BBQ, say in the note', price: 60 },
          { name: 'Garlic bread', description: '', price: 30 },
        ] },
      ],
    },
  ]
  for (const p of places) {
    const rid = newId()
    await q.query(
      `INSERT INTO food_restaurants (id, owner_id, name, cuisine, description, address, lat, lng, open_time, close_time, prep_minutes, radius_km, min_order_cents, status, demo, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 8, $12, 'approved', true, now())`,
      [rid, owner.id, p.name, p.cuisine, p.description, p.address, p.lat, p.lng, p.open, p.close, p.prep, p.min * 100],
    )
    let cs = 0
    for (const sec of p.menu) {
      const cid = newId()
      await q.query('INSERT INTO food_categories (id, restaurant_id, name, sort) VALUES ($1, $2, $3, $4)', [cid, rid, sec.section, cs++])
      let is = 0
      for (const i of sec.items) {
        const extras = (i.extras ?? []).map((e) => ({ id: newId(), name: e.name, price: e.price }))
        await q.query(
          'INSERT INTO food_items (id, restaurant_id, category_id, name, description, price_cents, extras, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [newId(), rid, cid, i.name, i.description, i.price * 100, JSON.stringify(extras), is++],
        )
      }
    }
  }
}

// ---------- portal ----------

export async function adminRestaurants(q: Queryable, status: FoodRestaurantStatus | null): Promise<{ items: AdminFoodRestaurant[]; counts: Record<string, number> }> {
  const rows = await q.query<RestaurantRow>(
    `SELECT * FROM food_restaurants WHERE ($1::text IS NULL OR status = $1) ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 500`, [status],
  )
  const ks = await toKitchenRestaurants(q, rows)
  const owners = await getUsers(q, rows.map((r) => r.owner_id))
  const ids = rows.map((r) => r.id)
  const counts = await q.query<{ status: string; n: string | number }>('SELECT status, count(*) AS n FROM food_restaurants GROUP BY status')
  const orders = ids.length ? await q.query<{ restaurant_id: string; n: string | number }>(`SELECT restaurant_id, count(*) AS n FROM food_orders WHERE restaurant_id = ANY($1) AND status = 'delivered' GROUP BY restaurant_id`, [ids]) : []
  const ordersBy = new Map(orders.map((o) => [o.restaurant_id, Number(o.n)]))
  return {
    items: ks.map((k, i) => {
      const o = owners.get(rows[i].owner_id)
      return { ...k, owner: { id: rows[i].owner_id, name: o?.business_name ?? o?.name ?? '', ...(o?.code ? { code: o.code } : {}) }, orders: ordersBy.get(k.id) ?? 0, createdAt: iso(rows[i].created_at) }
    }),
    counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
  }
}

export async function decideRestaurant(ctx: Ctx, id: string, status: 'approved' | 'rejected' | 'suspended', note?: string): Promise<{ name: string }> {
  const why = note?.trim() || null
  if (status !== 'approved' && !why) throw validation('Say why, so the restaurant knows')
  return ctx.tx(async (q, out) => {
    const r = await restaurantRow(q, id)
    await q.query('UPDATE food_restaurants SET status = $2, note = $3, decided_at = now(), updated_at = now() WHERE id = $1', [id, status, status === 'approved' ? null : why])
    const text = status === 'approved' ? `${r.name} is live on EcoCash Food. Customers can order now.`
      : status === 'rejected' ? `${r.name} wasn’t approved: ${why}` : `${r.name} is suspended: ${why}`
    out.notify({ userIds: [r.owner_id], category: 'requests', title: status === 'approved' ? 'Restaurant approved' : 'Restaurant', body: text, data: kitchenUrl })
    return { name: r.name }
  })
}

export async function adminOrders(q: Queryable, status: FoodOrderStatus | null, page: number, pageSize: number): Promise<Page<AdminFoodOrder> & { counts: Record<string, number> }> {
  const [{ n }] = await q.query<{ n: string | number }>('SELECT count(*) AS n FROM food_orders WHERE ($1::text IS NULL OR status = $1)', [status])
  const rows = await q.query<OrderRow & { r_name: string }>(
    `SELECT o.*, r.name AS r_name FROM food_orders o JOIN food_restaurants r ON r.id = o.restaurant_id WHERE ($1::text IS NULL OR o.status = $1)
     ORDER BY o.created_at DESC LIMIT $2 OFFSET $3`,
    [status, pageSize, (page - 1) * pageSize],
  )
  const users = await getUsers(q, rows.flatMap((o) => [o.customer_id, o.courier_id]).filter((x): x is string => !!x))
  const counts = await q.query<{ status: string; n: string | number }>('SELECT status, count(*) AS n FROM food_orders GROUP BY status')
  return {
    items: rows.map((o) => {
      const a: AdminFoodOrder = {
        id: o.id, reference: o.reference, status: o.status, payMethod: o.pay_method, restaurantName: o.r_name, customerName: users.get(o.customer_id)?.name ?? '',
        subtotal: fromCents(Number(o.subtotal_cents)), deliveryFee: fromCents(Number(o.delivery_fee_cents)), serviceFee: fromCents(Number(o.service_fee_cents)),
        total: fromCents(Number(o.total_cents)), commission: o.status === 'delivered' ? fromCents(Number(o.commission_cents)) : 0, createdAt: iso(o.created_at),
      }
      if (o.courier_id) a.courierName = users.get(o.courier_id)?.name ?? ''
      if (o.delivered_at) a.deliveredAt = iso(o.delivered_at)
      if (o.cancelled_by) a.cancelledBy = o.cancelled_by
      if (o.cancel_reason) a.cancelReason = o.cancel_reason
      return a
    }),
    total: Number(n), page, pageSize, counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
  }
}

/** EcoCash cancels an order (complaint, stuck delivery): the whole total goes back to the customer. */
export async function adminCancelOrder(ctx: Ctx, id: string, reason: string): Promise<void> {
  await ctx.tx(async (q, out) => {
    const o = await orderRow(q, id, true)
    if (!ACTIVE.includes(o.status)) throw conflict(`This order is ${o.status.replace('_', ' ')}`)
    await refund(ctx, q, out, o, 'cancelled by EcoCash: money back')
    await q.query(`UPDATE food_orders SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'admin', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, reason])
    out.notify({
      userIds: [o.customer_id, o.owner_id, ...(o.courier_id ? [o.courier_id] : [])], category: 'requests', title: 'Order cancelled',
      body: `EcoCash cancelled ${o.reference}: ${reason}. ${o.pay_method === 'cash' ? 'Nothing was charged (cash on delivery).' : 'The customer got their money back.'}`, data: orderUrl(id),
    })
  })
}

export async function foodSummary(q: Queryable): Promise<FoodSummary> {
  const s = await getFoodSettings(q)
  const now = new Date(Date.now() + 2 * 3_600_000)
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 2 * 3_600_000)
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 2 * 3_600_000)
  const [k] = await q.query<Record<string, string | number | null>>(
    `SELECT
       count(*) FILTER (WHERE status = 'delivered' AND delivered_at >= $1) AS today,
       count(*) FILTER (WHERE status = 'delivered' AND delivered_at >= $2) AS month,
       sum(subtotal_cents) FILTER (WHERE status = 'delivered' AND delivered_at >= $2) AS sales,
       sum(commission_cents + service_fee_cents) FILTER (WHERE status = 'delivered' AND delivered_at >= $2) AS earned,
       count(*) FILTER (WHERE status = ANY($3)) AS active,
       count(*) FILTER (WHERE courier_id IS NULL AND status = ANY($4)) AS waiting
     FROM food_orders`,
    [day, month, ACTIVE, dispatchStatuses(s)],
  )
  const [r] = await q.query<Record<string, string | number>>(`SELECT count(*) FILTER (WHERE status = 'approved') AS approved, count(*) FILTER (WHERE status = 'pending') AS pending FROM food_restaurants`)
  const [c] = await q.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM ride_drivers WHERE status = 'approved' AND delivers AND online AND located_at > $1`, [new Date(Date.now() - 2 * 60_000)],
  )
  return {
    ordersToday: Number(k.today ?? 0), ordersMonth: Number(k.month ?? 0), salesMonth: fromCents(Number(k.sales ?? 0)), earnedMonth: fromCents(Number(k.earned ?? 0)),
    active: Number(k.active ?? 0), waitingCourier: Number(k.waiting ?? 0), restaurants: Number(r.approved ?? 0), pendingRestaurants: Number(r.pending ?? 0),
    couriersOnline: Number(c.n ?? 0),
  }
}

