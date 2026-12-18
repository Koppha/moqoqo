import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zClientId, zId, zPin } from '../http'
import {
  addVoucherCodes, adminOrders, adminProducts, deliveryQuote, getMarketSettings, MAX_DELIVERY_KM, marketHome, marketSummary, myOrders, myShop, orderAction, orderFor, placeOrder,
  productDetail, resolveOrder, saveProduct, setMarketSettings, setProductPhoto, setProductStatus,
} from '../services/marketplace'
import { audit } from './admin'

const zText = z.object({ en: z.string().trim().min(1).max(1500), st: z.string().trim().max(1500) })
const zProduct = z.object({
  categoryId: z.string().min(1).max(40),
  kind: z.enum(['physical', 'digital', 'service']),
  title: z.string().trim().min(2).max(80),
  description: z.string().trim().max(1500),
  price: z.number().positive(),
  stock: z.number().int().min(0).max(100_000).nullable(),
  pickup: z.boolean(),
  delivery: z.boolean(),
  deliveryFee: z.number().min(0).max(10_000),
  deliveryPricing: z.enum(['fixed', 'distance']).optional(),
  deliveryPerKm: z.number().min(0).max(1_000).optional(),
  deliveryMaxKm: z.number().min(1).max(MAX_DELIVERY_KM).optional(),
  shopAt: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }).nullable().optional(),
  pickupAddress: z.string().trim().max(200).optional(),
  active: z.boolean(),
})
const zPoint = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })

export async function marketRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }

  // ---------- buyers ----------
  app.get('/v1/market', auth, async (req) => {
    const q = parse(z.object({ category: z.string().max(40).optional(), q: z.string().max(80).optional() }), req.query)
    return marketHome(ctx.db, q)
  })
  app.get('/v1/market/products/:id', auth, async (req) => productDetail(ctx.db, parse(z.object({ id: zId }), req.params).id, req.user.id))

  app.post('/v1/market/orders', auth, async (req, reply) => {
    const body = parse(z.object({
      productId: zId, quantity: z.number().int(), fulfilment: z.enum(['pickup', 'delivery', 'instant']),
      address: z.string().trim().max(300).optional(), note: z.string().trim().max(300).optional(), pin: zPin, clientId: zClientId,
      dropoff: zPoint.extend({ name: z.string().trim().max(120) }).optional(),
    }), req.body)
    reply.code(201)
    return placeOrder(ctx, req.user, body)
  })
  app.post('/v1/market/delivery-quote', auth, async (req) =>
    deliveryQuote(ctx.db, parse(z.object({ productId: zId, quantity: z.number().int().min(1).max(20), dropoff: zPoint }), req.body)))
  app.get('/v1/market/orders', auth, async (req) => myOrders(ctx.db, req.user))
  app.get('/v1/market/orders/:id', auth, async (req) => orderFor(ctx.db, req.user, parse(z.object({ id: zId }), req.params).id))
  app.post('/v1/market/orders/:id/:action', auth, async (req) => {
    const { id, action } = parse(z.object({ id: zId, action: z.enum(['ready', 'collect', 'confirm', 'cancel', 'dispute']) }), req.params)
    const body = parse(z.object({ code: z.string().max(10).optional(), reason: z.string().max(300).optional() }), req.body ?? {})
    return orderAction(ctx, req.user, id, action, body)
  })

  // ---------- sellers (merchants) ----------
  app.get('/v1/market/mine', auth, async (req) => myShop(ctx.db, req.user))
  app.post('/v1/market/products', auth, async (req, reply) => {
    const body = parse(zProduct, req.body)
    reply.code(201)
    return saveProduct(ctx.db, req.user, null, body)
  })
  app.put('/v1/market/products/:id', auth, async (req) => saveProduct(ctx.db, req.user, parse(z.object({ id: zId }), req.params).id, parse(zProduct, req.body)))
  app.put('/v1/market/products/:id/photo', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(z.object({ contentType: z.enum(['image/png', 'image/jpeg']), base64: z.string().min(1) }), req.body)
    return ctx.db.tx((q) => setProductPhoto(q, req.user, id, body))
  })
  app.post('/v1/market/products/:id/codes', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const { codes } = parse(z.object({ codes: z.array(z.string().max(200)).min(1).max(500) }), req.body)
    return ctx.db.tx((q) => addVoucherCodes(q, req.user, id, codes))
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/market-settings', admin, async () => getMarketSettings(ctx.db))
  app.put('/admin/v1/market-settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(),
      categories: z.array(z.object({
        id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/), name: zText, icon: z.string().trim().min(1).max(40),
        commissionPercent: z.number().min(0).max(50), escrow: z.boolean(),
      })).max(40),
      autoReleaseDays: z.number().int().min(1).max(30),
      officialMerchantIds: z.array(zId).max(50),
      buyerNotice: zText,
    }), req.body)
    const saved = await setMarketSettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'market.settings', 'marketplace', `${body.categories.length} categories`)
    return saved
  })
  app.get('/admin/v1/market-summary', admin, async () => marketSummary(ctx.db))
  app.get('/admin/v1/market/orders', admin, async (req) => {
    const q = parse(z.object({
      status: z.enum(['paid', 'ready', 'sent', 'completed', 'cancelled', 'disputed', '']).optional(),
      page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25),
    }), req.query)
    return adminOrders(ctx.db, q.status || null, q.page, q.pageSize)
  })
  app.post('/admin/v1/market/orders/:id/resolve', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(z.object({ outcome: z.enum(['refund', 'release']), note: z.string().trim().min(3).max(300) }), req.body)
    const order = await resolveOrder(ctx, id, body.outcome, body.note)
    await audit(ctx.db, req.admin, `market.order.${body.outcome}`, `order:${order.reference}`, body.note)
    return order
  })
  app.get('/admin/v1/market/products', admin, async (req) => {
    const q = parse(z.object({ q: z.string().max(80).default(''), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), req.query)
    return adminProducts(ctx.db, q.q, q.page, q.pageSize)
  })
  app.post('/admin/v1/market/products/:id/status', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const { status } = parse(z.object({ status: z.enum(['active', 'removed']) }), req.body)
    await setProductStatus(ctx.db, id, status)
    await audit(ctx.db, req.admin, `market.product.${status}`, `product:${id}`)
    return { ok: true }
  })
}
