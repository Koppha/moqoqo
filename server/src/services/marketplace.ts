// Marketplace (mini app). Contract: shared/api.ts "Marketplace". Registered merchants list goods, vouchers and
// services; buyers pay from the wallet with the PIN. In escrow categories the money is held outside the wallets until
// the buyer confirms, the seller takes the pickup code, or the auto-release date passes; otherwise it goes straight to
// the seller. ETL keeps a commission per category. Disputes are decided in the portal (refund or release).
import type {
  MarketCategory, MarketDeliveryPricing, MarketDeliveryQuote, MarketFulfilment, MarketProductDetail, MarketOrder, MarketOrderBody, MarketOrderStatus, MarketProduct,
  MarketProductBody, MarketSettings, MarketShop, MarketSummary, Page, RidePlace, RidePoint,
} from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { AppError, conflict, forbidden, notFound, validation } from '../errors'
import { newId, randomDigits } from '../lib/crypto'
import { formatM, fromCents, paymentCents } from '../lib/money'
import { iso } from '../lib/time'
import { openText, sealText } from '../lib/vault'
import { uploadAsset } from './branding'
import { getSetting, setSetting } from './maintenance'
import { checkPin } from './pins'
import { distanceKm } from './rides'
import type { Outbox } from '../realtime/outbox'
import { getUsers, toPublicUser, type UserRow } from './users'

// ---------- settings ----------

export const DEFAULT_MARKET: MarketSettings = {
  enabled: true,
  categories: [
    { id: 'groceries', name: { en: 'Groceries', st: 'Korosari' }, icon: 'basket', commissionPercent: 3, escrow: true },
    { id: 'electronics', name: { en: 'Phones & electronics', st: 'Lifono le lisebelisoa tsa motlakase' }, icon: 'phone-portrait', commissionPercent: 5, escrow: true },
    { id: 'fashion', name: { en: 'Clothes & shoes', st: 'Liaparo le lieta' }, icon: 'shirt', commissionPercent: 5, escrow: true },
    { id: 'home', name: { en: 'Home', st: 'Lapeng' }, icon: 'home', commissionPercent: 5, escrow: true },
    { id: 'vouchers', name: { en: 'Vouchers & tickets', st: 'Livoucher le litekete' }, icon: 'ticket', commissionPercent: 3, escrow: false },
    { id: 'services', name: { en: 'Services & bookings', st: 'Litšebeletso le lipehelo' }, icon: 'construct', commissionPercent: 5, escrow: true },
  ],
  autoReleaseDays: 3,
  officialMerchantIds: [],
  buyerNotice: {
    en: 'Buyer protection: for most items your money is held until you confirm you got your order. If something is wrong, open a dispute before the release date and EcoCash will look into it.',
    st: 'Tšireletso ea moreki: lintho tse ngata, chelete ea hau e bolokoa ho fihlela u tiisa hore u fumane odara ea hau. Haeba ho na le bothata, bula qabang pele ho letsatsi la ho lokolla, EcoCash e tla e sheba.',
  },
}

export async function getMarketSettings(q: Queryable): Promise<MarketSettings> {
  const s = await getSetting<Partial<MarketSettings>>(q, 'marketplace')
  return { ...DEFAULT_MARKET, ...(s ?? {}) }
}

export async function setMarketSettings(q: Queryable, s: MarketSettings): Promise<MarketSettings> {
  if (!s.categories.length) throw validation('Add at least one category')
  const ids = s.categories.map((c) => c.id)
  if (new Set(ids).size !== ids.length) throw validation('Each category needs its own id')
  await setSetting(q, 'marketplace', s)
  return getMarketSettings(q)
}

const category = (s: MarketSettings, id: string): MarketCategory | undefined => s.categories.find((c) => c.id === id)

// ---------- products ----------

interface ProductRow {
  id: string; seller_id: string; category_id: string; kind: MarketProduct['kind']; title: string; description: string; price_cents: string
  stock: number | null; pickup: boolean; delivery: boolean; delivery_fee_cents: string; pickup_address: string | null; photo_id: string | null
  status: MarketProduct['status']; created_at: Date
  delivery_pricing: MarketDeliveryPricing; delivery_base_cents: string; delivery_per_km_cents: string; delivery_max_km: string | null
  shop_lat: number | null; shop_lng: number | null
}

async function toProducts(q: Queryable, rows: ProductRow[], s: MarketSettings): Promise<MarketProduct[]> {
  if (!rows.length) return []
  const users = await getUsers(q, rows.map((r) => r.seller_id))
  const digital = rows.filter((r) => r.kind === 'digital').map((r) => r.id)
  const free = new Map<string, number>()
  if (digital.length) {
    for (const r of await q.query<{ product_id: string; n: number }>(
      'SELECT product_id, count(*)::int AS n FROM market_voucher_codes WHERE product_id = ANY($1) AND order_id IS NULL GROUP BY product_id', [digital],
    )) free.set(r.product_id, r.n)
  }
  return rows.map((r) => {
    const u = users.get(r.seller_id)!
    const p: MarketProduct = {
      id: r.id, seller: { ...toPublicUser(u), etlShop: s.officialMerchantIds.includes(u.id) }, categoryId: r.category_id, kind: r.kind,
      title: r.title, description: r.description, price: fromCents(Number(r.price_cents)),
      stock: r.kind === 'digital' ? (free.get(r.id) ?? 0) : r.stock,
      pickup: r.kind !== 'digital' && r.pickup, delivery: r.kind !== 'digital' && r.delivery,
      deliveryFee: fromCents(Number(r.delivery_pricing === 'distance' ? r.delivery_base_cents : r.delivery_fee_cents)),
      deliveryPricing: r.delivery_pricing ?? 'fixed',
      status: r.status, createdAt: iso(r.created_at),
    }
    if (r.delivery_pricing === 'distance') {
      p.deliveryPerKm = fromCents(Number(r.delivery_per_km_cents))
      if (r.delivery_max_km != null) p.deliveryMaxKm = Number(r.delivery_max_km)
    }
    if (r.shop_lat != null && r.shop_lng != null) p.shopAt = { lat: r.shop_lat, lng: r.shop_lng }
    if (r.photo_id) p.photo = `/v1/assets/${r.photo_id}`
    if (r.pickup_address) p.pickupAddress = r.pickup_address
    return p
  })
}

const BROWSABLE = `p.status = 'active' AND u.status = 'active'`

export async function marketHome(q: Queryable, f: { category?: string; q?: string }) {
  const s = await getMarketSettings(q)
  const params: unknown[] = [s.categories.map((c) => c.id)]
  let where = `${BROWSABLE} AND p.category_id = ANY($1)`
  if (f.category) { params.push(f.category); where += ` AND p.category_id = $${params.length}` }
  if (f.q?.trim()) { params.push(`%${f.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`); where += ` AND (p.title ILIKE $${params.length} OR p.description ILIKE $${params.length} OR u.business_name ILIKE $${params.length})` }
  const rows = await q.query<ProductRow>(
    `SELECT p.* FROM market_products p JOIN users u ON u.id = p.seller_id WHERE ${where} ORDER BY p.created_at DESC LIMIT 100`, params,
  )
  // Official shops first, then the newest; sold-out items go last.
  const products = (await toProducts(q, rows, s)).sort((a, b) => Number(b.stock !== 0) - Number(a.stock !== 0) || Number(b.seller.etlShop) - Number(a.seller.etlShop))
  return { enabled: s.enabled, categories: s.categories, products, notice: s.buyerNotice }
}

export async function productById(q: Queryable, id: string, viewerId?: string): Promise<MarketProduct> {
  const [r] = await q.query<ProductRow>('SELECT * FROM market_products WHERE id = $1', [id])
  if (!r || (r.status !== 'active' && r.seller_id !== viewerId)) throw notFound('This item isn’t for sale any more')
  return (await toProducts(q, [r], await getMarketSettings(q)))[0]
}

export async function productDetail(q: Queryable, id: string, viewerId: string): Promise<MarketProductDetail> {
  const p = await productById(q, id, viewerId)
  const s = await getMarketSettings(q)
  const cat = category(s, p.categoryId)
  return { ...p, categoryName: cat?.name ?? { en: 'Marketplace', st: 'Mmaraka' }, escrow: p.kind !== 'digital' && (cat?.escrow ?? true), notice: s.buyerNotice }
}

function requireMerchant(me: UserRow) {
  if (me.role !== 'merchant') throw forbidden('Only EcoCash merchants can sell in the marketplace. Open your EcoCash Business account to sell')
}

export async function myShop(q: Queryable, me: UserRow): Promise<MarketShop> {
  requireMerchant(me)
  const s = await getMarketSettings(q)
  const rows = await q.query<ProductRow>(`SELECT * FROM market_products WHERE seller_id = $1 AND status <> 'removed' ORDER BY created_at DESC`, [me.id])
  return { categories: s.categories, products: await toProducts(q, rows, s), etlShop: s.officialMerchantIds.includes(me.id) }
}

export async function saveProduct(q: Queryable, me: UserRow, id: string | null, b: MarketProductBody): Promise<MarketProduct> {
  requireMerchant(me)
  const s = await getMarketSettings(q)
  if (!category(s, b.categoryId)) throw validation('Choose a category')
  const digital = b.kind === 'digital'
  if (!digital && !b.pickup && !b.delivery) throw validation(b.kind === 'service' ? 'Say whether buyers come to you, you go to them, or both' : 'Say whether buyers collect, you deliver, or both')
  if (!digital && b.pickup && !b.pickupAddress?.trim()) throw validation('Add where buyers collect (or come for the service)')
  const priceCents = paymentCents(b.price, 'price')
  const delivers = b.delivery && !digital
  const feeCents = delivers ? Math.round(Math.max(0, b.deliveryFee) * 100) : 0
  // Delivery by distance: base (deliveryFee) + per km from the shop's pin, up to max km. Needs the shop's pin.
  const pricing: MarketDeliveryPricing = delivers && b.deliveryPricing === 'distance' ? 'distance' : 'fixed'
  const shop = b.shopAt ?? null
  if (pricing === 'distance') {
    if (!shop) throw validation('Set where your shop is, so the delivery fee can be worked out from the distance')
    if (!(b.deliveryPerKm != null && b.deliveryPerKm >= 0)) throw validation('Add the price per km')
    if (!(b.deliveryMaxKm != null && b.deliveryMaxKm >= 1 && b.deliveryMaxKm <= MAX_DELIVERY_KM)) throw validation(`Add how far you deliver (1 to ${MAX_DELIVERY_KM} km)`)
  }
  const perKmCents = pricing === 'distance' ? Math.round(b.deliveryPerKm! * 100) : 0
  const maxKm = pricing === 'distance' ? Math.round(b.deliveryMaxKm! * 10) / 10 : null
  const values = [
    b.categoryId, b.kind, b.title.trim(), b.description.trim(), priceCents, digital ? null : b.stock, !digital && b.pickup, delivers, pricing === 'fixed' ? feeCents : 0,
    b.pickupAddress?.trim() || null, b.active ? 'active' : 'hidden',
    pricing, pricing === 'distance' ? feeCents : 0, perKmCents, maxKm, shop?.lat ?? null, shop?.lng ?? null,
  ]
  if (id) {
    const [own] = await q.query<{ seller_id: string; status: string }>('SELECT seller_id, status FROM market_products WHERE id = $1', [id])
    if (!own || own.seller_id !== me.id || own.status === 'removed') throw notFound('Item not found')
    await q.query(
      `UPDATE market_products SET category_id = $2, kind = $3, title = $4, description = $5, price_cents = $6, stock = $7, pickup = $8, delivery = $9,
         delivery_fee_cents = $10, pickup_address = $11, status = $12, delivery_pricing = $13, delivery_base_cents = $14, delivery_per_km_cents = $15,
         delivery_max_km = $16, shop_lat = $17, shop_lng = $18, updated_at = now() WHERE id = $1`,
      [id, ...values],
    )
  } else {
    id = newId()
    await q.query(
      `INSERT INTO market_products (id, seller_id, category_id, kind, title, description, price_cents, stock, pickup, delivery, delivery_fee_cents, pickup_address, status,
         delivery_pricing, delivery_base_cents, delivery_per_km_cents, delivery_max_km, shop_lat, shop_lng)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [id, me.id, ...values],
    )
  }
  return productById(q, id, me.id)
}

export async function setProductPhoto(q: Queryable, me: UserRow, id: string, body: { contentType: 'image/png' | 'image/jpeg'; base64: string }): Promise<MarketProduct> {
  requireMerchant(me)
  const [p] = await q.query<{ seller_id: string; photo_id: string | null }>('SELECT seller_id, photo_id FROM market_products WHERE id = $1 FOR UPDATE', [id])
  if (!p || p.seller_id !== me.id) throw notFound('Item not found')
  const photo = await uploadAsset(q, `user:${me.id}`, { kind: 'product_photo', ...body })
  await q.query('UPDATE market_products SET photo_id = $2, updated_at = now() WHERE id = $1', [id, photo.id])
  if (p.photo_id) await q.query(`DELETE FROM assets WHERE id = $1 AND kind = 'product_photo'`, [p.photo_id])
  return productById(q, id, me.id)
}

/** Vouchers: the seller loads codes; each sale hands out the next ones. */
export async function addVoucherCodes(q: Queryable, me: UserRow, id: string, codes: string[]): Promise<MarketProduct> {
  requireMerchant(me)
  const [p] = await q.query<{ seller_id: string; kind: string }>('SELECT seller_id, kind FROM market_products WHERE id = $1', [id])
  if (!p || p.seller_id !== me.id) throw notFound('Item not found')
  if (p.kind !== 'digital') throw validation('Codes are only for vouchers')
  const clean = [...new Set(codes.map((c) => c.trim()).filter(Boolean))]
  if (!clean.length) throw validation('Add at least one code')
  for (const c of clean) await q.query('INSERT INTO market_voucher_codes (id, product_id, code) VALUES ($1, $2, $3)', [newId(), id, sealText(c)])
  return productById(q, id, me.id)
}

// ---------- delivery fee ----------

/** Furthest a seller can choose to deliver with distance pricing. */
export const MAX_DELIVERY_KM = 100

interface DeliveryPrice { pricing: MarketDeliveryPricing; feeCents: number; km: number | null; inRange: boolean; maxKm?: number }

/**
 * The delivery fee to a drop-off, always worked out here from the product (a client's fee is never used).
 * Distance is the straight line (haversine) from the shop's pin, rounded to 0.1 km: roads are longer, so sellers
 * set their per-km price with that in mind. Fixed pricing: the flat fee wherever it goes (distance only for info).
 */
function deliveryPrice(p: ProductRow, drop: RidePoint | null | undefined): DeliveryPrice {
  const shop = p.shop_lat != null && p.shop_lng != null ? { lat: p.shop_lat, lng: p.shop_lng } : null
  const km = shop && drop ? Math.round(distanceKm(shop, drop) * 10) / 10 : null
  if (p.delivery_pricing !== 'distance') return { pricing: 'fixed', feeCents: Number(p.delivery_fee_cents), km, inRange: true }
  const maxKm = p.delivery_max_km != null ? Number(p.delivery_max_km) : MAX_DELIVERY_KM
  if (km == null) return { pricing: 'distance', feeCents: Number(p.delivery_base_cents), km: null, inRange: false, maxKm }
  const feeCents = Number(p.delivery_base_cents) + Math.round(Number(p.delivery_per_km_cents) * km)
  return { pricing: 'distance', feeCents, km, inRange: km <= maxKm, maxKm }
}

/** POST /v1/market/delivery-quote: what delivery to this drop-off costs, before the buyer pays. */
export async function deliveryQuote(q: Queryable, b: { productId: string; quantity: number; dropoff: RidePoint }): Promise<MarketDeliveryQuote> {
  const [p] = await q.query<ProductRow>(`SELECT * FROM market_products WHERE id = $1 AND status = 'active'`, [b.productId])
  if (!p) throw notFound('This item isn’t for sale any more')
  if (!p.delivery || p.kind === 'digital') throw validation('This item isn’t delivered')
  const d = deliveryPrice(p, b.dropoff)
  const qty = Math.min(20, Math.max(1, Math.trunc(b.quantity)))
  const quote: MarketDeliveryQuote = { pricing: d.pricing, fee: fromCents(d.feeCents), total: fromCents(Number(p.price_cents) * qty + d.feeCents), inRange: d.inRange }
  if (d.km != null) quote.distanceKm = d.km
  if (d.maxKm != null) quote.maxKm = d.maxKm
  return quote
}

// ---------- orders ----------

interface OrderRow {
  id: string; reference: string; client_id: string; buyer_id: string; seller_id: string; product_id: string; product_title: string; product_kind: MarketProduct['kind']
  quantity: number; unit_price_cents: string; delivery_fee_cents: string; total_cents: string; commission_cents: string; fulfilment: MarketFulfilment
  address: string | null; note: string | null; escrow: boolean; status: MarketOrderStatus; pickup_code: string | null; code_attempts: number
  release_at: Date | null; dispute_reason: string | null; resolution: string | null; created_at: Date; updated_at: Date
  drop_lat: number | null; drop_lng: number | null; drop_name: string | null; distance_km: string | null
}

async function toOrders(q: Queryable, rows: OrderRow[], viewerId: string | null): Promise<MarketOrder[]> {
  if (!rows.length) return []
  const s = await getMarketSettings(q)
  const users = await getUsers(q, rows.flatMap((r) => [r.buyer_id, r.seller_id]))
  const photos = new Map((await q.query<{ id: string; photo_id: string | null }>('SELECT id, photo_id FROM market_products WHERE id = ANY($1)', [rows.map((r) => r.product_id)])).map((p) => [p.id, p.photo_id]))
  const mineAsBuyer = rows.filter((r) => r.buyer_id === viewerId && r.product_kind === 'digital').map((r) => r.id)
  const codes = new Map<string, string[]>()
  if (mineAsBuyer.length) {
    for (const c of await q.query<{ order_id: string; code: string }>('SELECT order_id, code FROM market_voucher_codes WHERE order_id = ANY($1) ORDER BY seq', [mineAsBuyer])) {
      codes.set(c.order_id, [...(codes.get(c.order_id) ?? []), openText(c.code)])
    }
  }
  return rows.map((r) => {
    const seller = users.get(r.seller_id)!
    const total = Number(r.total_cents)
    const commission = Number(r.commission_cents)
    const photo = photos.get(r.product_id)
    const o: MarketOrder = {
      id: r.id, reference: r.reference,
      product: { id: r.product_id, title: r.product_title, kind: r.product_kind, ...(photo ? { photo: `/v1/assets/${photo}` } : {}) },
      seller: { ...toPublicUser(seller), etlShop: s.officialMerchantIds.includes(seller.id) }, buyer: toPublicUser(users.get(r.buyer_id)!),
      quantity: r.quantity, unitPrice: fromCents(Number(r.unit_price_cents)), deliveryFee: fromCents(Number(r.delivery_fee_cents)),
      total: fromCents(total), commission: fromCents(commission), payout: fromCents(total - commission),
      fulfilment: r.fulfilment, status: r.status, escrow: r.escrow, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    }
    if (r.address) o.address = r.address
    if (r.drop_lat != null && r.drop_lng != null) o.dropoff = { lat: r.drop_lat, lng: r.drop_lng, name: r.drop_name ?? '' }
    if (r.distance_km != null) o.distanceKm = Number(r.distance_km)
    if (r.note) o.note = r.note
    if (r.release_at && r.status === 'sent') o.releaseAt = iso(r.release_at)
    if (r.dispute_reason) o.disputeReason = r.dispute_reason
    if (r.resolution) o.resolution = r.resolution
    if (viewerId) o.mine = r.buyer_id === viewerId ? 'buyer' : 'seller'
    if (viewerId === r.buyer_id && r.pickup_code && (r.status === 'paid' || r.status === 'ready')) o.pickupCode = r.pickup_code
    if (codes.has(r.id)) o.vouchers = codes.get(r.id)
    return o
  })
}

async function orderRow(q: Queryable, id: string, lock = false): Promise<OrderRow> {
  const [r] = await q.query<OrderRow>(`SELECT * FROM market_orders WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])
  if (!r) throw notFound('Order not found')
  return r
}

export async function orderFor(q: Queryable, me: UserRow, id: string): Promise<MarketOrder> {
  const r = await orderRow(q, id)
  if (r.buyer_id !== me.id && r.seller_id !== me.id) throw notFound('Order not found')
  return (await toOrders(q, [r], me.id))[0]
}

export async function myOrders(q: Queryable, me: UserRow) {
  const rows = await q.query<OrderRow>('SELECT * FROM market_orders WHERE buyer_id = $1 OR seller_id = $1 ORDER BY created_at DESC LIMIT 100', [me.id])
  const all = await toOrders(q, rows, me.id)
  return { buying: all.filter((o) => o.mine === 'buyer'), selling: all.filter((o) => o.mine === 'seller') }
}

const orderUrl = (id: string) => ({ url: `/market/order/${id}` })

export async function placeOrder(ctx: Ctx, me: UserRow, b: MarketOrderBody): Promise<MarketOrder> {
  const [dup] = await ctx.db.query<{ id: string }>('SELECT id FROM market_orders WHERE buyer_id = $1 AND client_id = $2', [me.id, b.clientId])
  if (dup) return orderFor(ctx.db, me, dup.id)
  const s = await getMarketSettings(ctx.db)
  if (!s.enabled) throw new AppError('VALIDATION', 'The marketplace isn’t available right now')
  const product = await productById(ctx.db, b.productId)
  if (product.status !== 'active') throw notFound('This item isn’t for sale any more')
  if (product.seller.id === me.id) throw validation('You can’t buy from your own shop')
  const cat = category(s, product.categoryId)
  if (!cat) throw notFound('This item isn’t for sale any more')
  if (!Number.isInteger(b.quantity) || b.quantity < 1 || b.quantity > 20) throw validation('Choose how many (1 to 20)')
  const digital = product.kind === 'digital'
  const fulfilment: MarketFulfilment = digital ? 'instant' : b.fulfilment
  if (!digital && !((fulfilment === 'pickup' && product.pickup) || (fulfilment === 'delivery' && product.delivery))) throw validation('Choose how you get it')
  const drop: RidePlace | null = fulfilment === 'delivery' && b.dropoff ? b.dropoff : null
  if (fulfilment === 'delivery' && !b.address?.trim() && !drop) throw validation('Add where to deliver')
  if (fulfilment === 'delivery' && product.deliveryPricing === 'distance' && !drop) throw validation('Choose where to deliver on the map, so the delivery fee can be worked out')
  await checkPin(ctx.db, me, b.pin)

  const escrow = digital ? false : cat.escrow
  const id = await ctx.tx(async (q, out) => {
    const [p] = await q.query<ProductRow>('SELECT * FROM market_products WHERE id = $1 FOR UPDATE', [product.id])
    if (p.status !== 'active') throw notFound('This item isn’t for sale any more')
    let codes: { id: string }[] = []
    if (digital) {
      codes = await q.query<{ id: string }>('SELECT id FROM market_voucher_codes WHERE product_id = $1 AND order_id IS NULL ORDER BY seq LIMIT $2 FOR UPDATE', [p.id, b.quantity])
      if (codes.length < b.quantity) throw conflict(codes.length ? `Only ${codes.length} left` : 'Sold out')
    } else if (p.stock != null && p.stock < b.quantity) throw conflict(p.stock ? `Only ${p.stock} left` : 'Sold out')

    const unit = Number(p.price_cents)
    // Worked out here from the drop-off (under the product lock), never taken from the app.
    const dp = fulfilment === 'delivery' ? deliveryPrice(p, drop) : null
    if (dp && !dp.inRange) throw validation(`Too far for this seller: they deliver up to ${dp.maxKm} km${dp.km != null ? ` (this is ${dp.km} km)` : ''}`)
    const fee = dp ? dp.feeCents : 0
    const total = unit * b.quantity + fee
    const commission = Math.round((total * cat.commissionPercent) / 100)
    const orderId = newId()
    const [{ reference }] = await q.query<{ reference: string }>(`SELECT 'MK-' || lpad(nextval('market_order_seq')::text, 6, '0') AS reference`)
    const status: MarketOrderStatus = digital ? 'completed' : 'paid'
    await q.query(
      `INSERT INTO market_orders (id, reference, client_id, buyer_id, seller_id, product_id, product_title, product_kind, quantity, unit_price_cents, delivery_fee_cents,
         total_cents, commission_cents, fulfilment, address, note, escrow, status, pickup_code, completed_at, drop_lat, drop_lng, drop_name, distance_km)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
      [orderId, reference, b.clientId, me.id, p.seller_id, p.id, p.title, p.kind, b.quantity, unit, fee, total, commission, fulfilment,
        fulfilment === 'delivery' ? b.address?.trim() || null : null, b.note?.trim() || null, escrow, status, fulfilment === 'pickup' ? randomDigits(6) : null, digital ? new Date() : null,
        drop?.lat ?? null, drop?.lng ?? null, drop ? drop.name.trim().slice(0, 120) || null : null, dp?.km ?? null],
    )
    const label = `${product.seller.businessName ?? product.seller.name} · ${p.title} (${reference})`
    const paid = await ctx.ledger.transfer(q, { kind: 'market', fromUserId: me.id, toUserId: escrow ? null : p.seller_id, amountCents: total, label })
    for (const [uid, cents] of paid.balances) out.balance(uid, cents)
    await q.query('UPDATE market_orders SET paid_tx = $2 WHERE id = $1', [orderId, paid.tx.id])
    if (!escrow && commission > 0) {
      const fee2 = await ctx.ledger.transfer(q, { kind: 'market_fee', fromUserId: p.seller_id, toUserId: null, amountCents: commission, label: `Marketplace commission · ${reference}` })
      for (const [uid, cents] of fee2.balances) out.balance(uid, cents)
    }
    if (digital) await q.query('UPDATE market_voucher_codes SET order_id = $2 WHERE id = ANY($1)', [codes.map((c) => c.id), orderId])
    else if (p.stock != null) await q.query('UPDATE market_products SET stock = stock - $2 WHERE id = $1', [p.id, b.quantity])

    out.notify({
      userIds: [p.seller_id], category: 'money', title: digital ? 'Voucher sold' : 'New marketplace order',
      body: `${me.name} bought ${b.quantity} × ${p.title} for ${formatM(total)} (${reference}).${digital ? '' : fulfilment === 'pickup' ? ' They will collect.' : ` Deliver it${drop ? ` to ${drop.name.trim() || 'their pin'}${dp?.km != null ? ` (${dp.km} km)` : ''}` : ''}, then mark it sent.`}`,
      data: orderUrl(orderId),
    })
    return orderId
  })
  return orderFor(ctx.db, me, id)
}

/** Releases held money to the seller (total − commission). */
async function release(ctx: Ctx, q: Queryable, out: Outbox, o: OrderRow) {
  const payout = Number(o.total_cents) - Number(o.commission_cents)
  if (!o.escrow || payout <= 0) return
  const r = await ctx.ledger.transfer(q, { kind: 'market_payout', fromUserId: null, toUserId: o.seller_id, amountCents: payout, label: `Marketplace · ${o.product_title} (${o.reference})` })
  for (const [uid, cents] of r.balances) out.balance(uid, cents)
}

/** Gives the buyer everything back: held money, or from the seller (and ETL's commission) on a direct payment. */
async function refund(ctx: Ctx, q: Queryable, out: Outbox, o: OrderRow) {
  const total = Number(o.total_cents)
  const commission = Number(o.commission_cents)
  const label = `Refund · ${o.product_title} (${o.reference})`
  const parts: [string | null, number][] = o.escrow ? [[null, total]] : [[o.seller_id, total - commission], [null, commission]]
  for (const [from, cents] of parts) {
    if (cents <= 0) continue
    const r = await ctx.ledger.transfer(q, { kind: 'market_refund', fromUserId: from, toUserId: o.buyer_id, amountCents: cents, label })
    for (const [uid, c] of r.balances) out.balance(uid, c)
  }
  if (o.product_kind !== 'digital') await q.query('UPDATE market_products SET stock = stock + $2 WHERE id = $1 AND stock IS NOT NULL', [o.product_id, o.quantity])
}

async function complete(ctx: Ctx, q: Queryable, out: Outbox, o: OrderRow, how: string) {
  await release(ctx, q, out, o)
  await q.query(`UPDATE market_orders SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1`, [o.id])
  out.notify({
    userIds: [o.seller_id], category: 'money', title: 'Order complete',
    body: `${o.reference} (${o.product_title}) is complete${o.escrow ? `: ${formatM(Number(o.total_cents) - Number(o.commission_cents))} is in your wallet` : ''}. ${how}`,
    data: orderUrl(o.id),
  })
}

type Action = 'ready' | 'collect' | 'confirm' | 'cancel' | 'dispute'

export async function orderAction(ctx: Ctx, me: UserRow, id: string, action: Action, body: { code?: string; reason?: string } = {}): Promise<MarketOrder> {
  const s = await getMarketSettings(ctx.db)
  const wrongCode = await ctx.tx(async (q, out) => {
    const o = await orderRow(q, id, true)
    const isBuyer = o.buyer_id === me.id
    const isSeller = o.seller_id === me.id
    if (!isBuyer && !isSeller) throw notFound('Order not found')
    const open = (...ok: MarketOrderStatus[]) => { if (!ok.includes(o.status)) throw conflict(`Order ${o.reference} is ${o.status}`) }
    const toBuyer = (title: string, text: string) => out.notify({ userIds: [o.buyer_id], category: 'money', title, body: text, data: orderUrl(o.id) })

    switch (action) {
      case 'ready': {
        if (!isSeller) throw forbidden()
        open('paid')
        if (o.fulfilment === 'pickup') {
          await q.query(`UPDATE market_orders SET status = 'ready', updated_at = now() WHERE id = $1`, [o.id])
          toBuyer('Ready for you', `${o.product_title} (${o.reference}) is ready. Show your code ${o.pickup_code} to the seller.`)
        } else {
          await q.query(`UPDATE market_orders SET status = 'sent', release_at = now() + make_interval(days => $2), updated_at = now() WHERE id = $1`, [o.id, s.autoReleaseDays])
          toBuyer(o.product_kind === 'service' ? 'Service done' : 'On its way',
            `${o.product_title} (${o.reference}): ${o.product_kind === 'service' ? 'the seller says it is done' : 'the seller has sent it'}. Confirm when you have it${o.escrow ? `, or open a dispute within ${s.autoReleaseDays} days if something is wrong` : ''}.`)
        }
        return false
      }
      case 'collect': {
        if (!isSeller) throw forbidden()
        open('paid', 'ready')
        if (o.fulfilment !== 'pickup' || !o.pickup_code) throw validation('This order isn’t collected with a code')
        if (o.code_attempts >= 5) throw conflict('Too many wrong codes. Ask the buyer to confirm in their app')
        if ((body.code ?? '').trim() !== o.pickup_code) {
          // Counted outside the payment: this transaction is rolled back by the error below.
          return true
        }
        await complete(ctx, q, out, o, 'Collected with the buyer’s code.')
        toBuyer('Collected', `You collected ${o.product_title} (${o.reference}). Thank you for shopping with EcoCash.`)
        return false
      }
      case 'confirm': {
        if (!isBuyer) throw forbidden()
        open('ready', 'sent')
        await complete(ctx, q, out, o, 'The buyer confirmed they got it.')
        return false
      }
      case 'cancel': {
        if (isBuyer && !isSeller) open('paid')
        else open('paid', 'ready', 'sent')
        await refund(ctx, q, out, o)
        const reason = body.reason?.trim() || null
        await q.query(`UPDATE market_orders SET status = 'cancelled', resolution = $2, updated_at = now() WHERE id = $1`, [o.id, reason ? `${isSeller ? 'Seller' : 'Buyer'}: ${reason}` : null])
        const text = `${o.reference} (${o.product_title}) was cancelled${reason ? `: ${reason}` : ''}.`
        if (isSeller) toBuyer('Order cancelled', `${text} ${formatM(Number(o.total_cents))} is back in your wallet.`)
        else out.notify({ userIds: [o.seller_id], category: 'money', title: 'Order cancelled', body: `The buyer cancelled ${text}`, data: orderUrl(o.id) })
        return false
      }
      case 'dispute': {
        if (!isBuyer) throw forbidden()
        open('ready', 'sent')
        const reason = body.reason?.trim()
        if (!reason) throw validation('Say what is wrong')
        await q.query(`UPDATE market_orders SET status = 'disputed', dispute_reason = $2, updated_at = now() WHERE id = $1`, [o.id, reason])
        out.notify({ userIds: [o.seller_id], category: 'money', title: 'Order disputed', body: `The buyer reported a problem with ${o.reference}: ${reason}. EcoCash will look into it.`, data: orderUrl(o.id) })
        return false
      }
    }
  })
  if (wrongCode) {
    await ctx.db.query('UPDATE market_orders SET code_attempts = code_attempts + 1 WHERE id = $1', [id])
    throw validation('That isn’t the buyer’s code')
  }
  return orderFor(ctx.db, me, id)
}

/** Releases sent orders whose buyers did nothing by the release date. */
export async function sweepMarket(ctx: Ctx): Promise<number> {
  const due = await ctx.db.query<{ id: string }>(`SELECT id FROM market_orders WHERE status = 'sent' AND release_at <= now() ORDER BY release_at LIMIT 200`)
  let n = 0
  for (const { id } of due) {
    try {
      await ctx.tx(async (q, out) => {
        const o = await orderRow(q, id, true)
        if (o.status !== 'sent') return
        await complete(ctx, q, out, o, 'The buyer didn’t report a problem by the release date.')
        n++
      })
    } catch (err) {
      ctx.log.warn({ err: (err as Error).message, order: id }, 'marketplace release failed')
    }
  }
  return n
}

export function createMarketSweeper(ctx: Ctx, everyMs = 15 * 60_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const run = () => sweepMarket(ctx).catch((err) => { ctx.log.warn({ err: (err as Error).message }, 'marketplace sweep failed'); return 0 })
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

export async function adminOrders(q: Queryable, status: MarketOrderStatus | null, page: number, pageSize: number): Promise<Page<MarketOrder> & { counts: Record<string, number> }> {
  const where = status ? 'WHERE status = $1' : ''
  const params = status ? [status] : []
  const [{ n }] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM market_orders ${where}`, params)
  const rows = await q.query<OrderRow>(`SELECT * FROM market_orders ${where} ORDER BY (status = 'disputed') DESC, created_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params)
  const counts: Record<string, number> = { 'status:all': 0 }
  for (const r of await q.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM market_orders GROUP BY status')) {
    counts[`status:${r.status}`] = r.n
    counts['status:all'] += r.n
  }
  return { items: await toOrders(q, rows, null), total: n, page, pageSize, counts }
}

/** Decides a disputed (or stuck) order: give the buyer their money back, or pay the seller. */
export async function resolveOrder(ctx: Ctx, id: string, outcome: 'refund' | 'release', note: string): Promise<MarketOrder> {
  await ctx.tx(async (q, out) => {
    const o = await orderRow(q, id, true)
    if (!['paid', 'ready', 'sent', 'disputed'].includes(o.status)) throw conflict(`Order ${o.reference} is ${o.status}`)
    const resolution = `EcoCash: ${note}`
    if (outcome === 'refund') {
      await refund(ctx, q, out, o)
      await q.query(`UPDATE market_orders SET status = 'cancelled', resolution = $2, updated_at = now() WHERE id = $1`, [o.id, resolution])
      out.notify({ userIds: [o.buyer_id], category: 'money', title: 'Money back', body: `${o.reference}: ${formatM(Number(o.total_cents))} is back in your wallet. ${note}`, data: orderUrl(o.id) })
      out.notify({ userIds: [o.seller_id], category: 'money', title: 'Order refunded', body: `EcoCash refunded the buyer for ${o.reference}. ${note}`, data: orderUrl(o.id) })
    } else {
      await complete(ctx, q, out, o, note)
      await q.query('UPDATE market_orders SET resolution = $2 WHERE id = $1', [o.id, resolution])
      out.notify({ userIds: [o.buyer_id], category: 'money', title: 'Dispute closed', body: `${o.reference}: EcoCash paid the seller. ${note}`, data: orderUrl(o.id) })
    }
  })
  return (await toOrders(ctx.db, [await orderRow(ctx.db, id)], null))[0]
}

export async function adminProducts(q: Queryable, search: string, page: number, pageSize: number): Promise<Page<MarketProduct>> {
  const params: unknown[] = []
  let where = ''
  if (search.trim()) { params.push(`%${search.trim()}%`); where = 'WHERE p.title ILIKE $1 OR u.business_name ILIKE $1 OR u.msisdn ILIKE $1' }
  const [{ n }] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM market_products p JOIN users u ON u.id = p.seller_id ${where}`, params)
  const rows = await q.query<ProductRow>(`SELECT p.* FROM market_products p JOIN users u ON u.id = p.seller_id ${where} ORDER BY p.created_at DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, params)
  return { items: await toProducts(q, rows, await getMarketSettings(q)), total: n, page, pageSize }
}

export async function setProductStatus(q: Queryable, id: string, status: 'active' | 'removed'): Promise<void> {
  const r = await q.query('UPDATE market_products SET status = $2, updated_at = now() WHERE id = $1 RETURNING id', [id, status])
  if (!r.length) throw notFound('Item not found')
}

export async function marketSummary(q: Queryable): Promise<MarketSummary> {
  const [o] = await q.query<{ sales: string; orders: number; commission: string }>(
    `SELECT COALESCE(sum(total_cents), 0) AS sales, count(*)::int AS orders, COALESCE(sum(commission_cents), 0) AS commission
     FROM market_orders WHERE status <> 'cancelled' AND created_at > now() - interval '30 days'`,
  )
  const [h] = await q.query<{ held: string; disputes: number }>(
    `SELECT COALESCE(sum(total_cents) FILTER (WHERE escrow AND status IN ('paid', 'ready', 'sent', 'disputed')), 0) AS held,
            count(*) FILTER (WHERE status = 'disputed')::int AS disputes FROM market_orders`,
  )
  const [p] = await q.query<{ sellers: number; products: number }>(`SELECT count(DISTINCT seller_id)::int AS sellers, count(*)::int AS products FROM market_products WHERE status = 'active'`)
  return {
    sales30d: fromCents(Number(o.sales)), orders30d: o.orders, commission30d: fromCents(Number(o.commission)),
    heldInEscrow: fromCents(Number(h.held)), openDisputes: h.disputes, sellers: p.sellers, products: p.products,
  }
}
