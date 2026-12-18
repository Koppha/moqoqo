import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zClientId, zId, zPage, zPin } from '../http'
import {
  addCategory, adminCancelOrder, adminOrders, adminRestaurants, cancelOrder, courierHome, courierOffers, declineDelivery, decideRestaurant, deliver, foodHome,
  foodSummary, getFoodSettings, kitchen, kitchenStep, myOrders, orderFor, pickUp, placeOrder, quoteOrder, removeCategory, removeItem, restaurantFor,
  saveItem, saveRestaurant, setDelivers, setFoodSettings, takeDelivery,
} from '../services/food'
import { audit } from './admin'

const zPoint = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
const zPlace = zPoint.extend({ name: z.string().trim().max(120) })
const zIdParam = z.object({ id: zId })
const zCart = z.array(z.object({ itemId: zId, qty: z.number().int().min(1).max(50), extras: z.array(z.string().max(64)).max(20).optional() })).min(1).max(60)
// A picture: an https link, or one of the server's own uploads (/v1/assets/<id>, e.g. the demo KFC photos).
const zPhoto = z.union([z.string().trim().url().max(500), z.string().trim().regex(/^\/v1\/assets\/[A-Za-z0-9_-]{1,64}$/)]).nullable().optional()
const zHhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const zRestaurant = z.object({
  name: z.string().trim().min(2).max(80), cuisine: z.string().trim().min(2).max(40), description: z.string().trim().max(400),
  photo: zPhoto, address: z.string().trim().max(200), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
  openTime: zHhmm, closeTime: zHhmm, prepMinutes: z.number().int().min(1).max(180), radiusKm: z.number().min(0.5).max(50), minOrder: z.number().min(0).max(10_000),
  isOpen: z.boolean(),
})
const zItem = z.object({
  categoryId: zId.nullable(), name: z.string().trim().min(2).max(80), description: z.string().trim().max(300), price: z.number().positive().max(10_000),
  photo: zPhoto, available: z.boolean(),
  extras: z.array(z.object({ name: z.string().trim().min(1).max(60), price: z.number().min(0).max(5_000) })).max(20),
})
/** ?lat=&lng= as an optional point. */
const pointQuery = (q: { lat?: number; lng?: number }) => (q.lat != null && q.lng != null ? { lat: q.lat, lng: q.lng } : null)
const zPointQuery = { lat: z.coerce.number().min(-90).max(90).optional(), lng: z.coerce.number().min(-180).max(180).optional() }

/** Food delivery: customers, restaurants (kitchen, in the Business app), couriers (Rides drivers) and the portal. */
export async function foodRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }

  // ---------- customers ----------
  app.get('/v1/food', auth, async (req) => {
    const q = parse(z.object({ ...zPointQuery, q: z.string().max(60).default(''), cuisine: z.string().max(40).default('') }), req.query)
    return foodHome(ctx, req.user, pointQuery(q), q.q, q.cuisine)
  })
  app.get('/v1/food/restaurants/:id', auth, async (req) => {
    const q = parse(z.object(zPointQuery), req.query)
    return restaurantFor(ctx.db, parse(zIdParam, req.params).id, pointQuery(q))
  })
  app.post('/v1/food/quote', auth, async (req) => {
    const b = parse(z.object({ restaurantId: zId, items: zCart, drop: zPoint }), req.body)
    return quoteOrder(ctx.db, b.restaurantId, b.items, b.drop)
  })
  app.get('/v1/food/orders', auth, async (req) => myOrders(ctx, req.user))
  app.post('/v1/food/orders', auth, async (req, reply) => {
    const b = parse(z.object({ restaurantId: zId, items: zCart, drop: zPlace, note: z.string().max(300).optional(), payMethod: z.enum(['ecocash', 'cash']).optional(), pin: zPin.optional(), clientId: zClientId }), req.body)
    reply.code(201)
    return placeOrder(ctx, req.user, b)
  })
  app.get('/v1/food/orders/:id', auth, async (req) => orderFor(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/food/orders/:id/cancel', auth, async (req) => {
    const { reason } = parse(z.object({ reason: z.string().max(200).optional() }), req.body ?? {})
    return cancelOrder(ctx, req.user, parse(zIdParam, req.params).id, reason)
  })

  // ---------- restaurants (kitchen) ----------
  app.get('/v1/food/kitchen', auth, async (req) => kitchen(ctx, req.user))
  app.post('/v1/food/kitchen/restaurants', auth, async (req, reply) => {
    reply.code(201)
    return saveRestaurant(ctx, req.user, null, parse(zRestaurant, req.body))
  })
  app.put('/v1/food/kitchen/restaurants/:id', auth, async (req) => saveRestaurant(ctx, req.user, parse(zIdParam, req.params).id, parse(zRestaurant, req.body)))
  app.post('/v1/food/kitchen/restaurants/:id/categories', auth, async (req) => {
    const { name } = parse(z.object({ name: z.string().trim().min(2).max(60) }), req.body)
    return addCategory(ctx, req.user, parse(zIdParam, req.params).id, name)
  })
  app.delete('/v1/food/kitchen/restaurants/:id/categories/:categoryId', auth, async (req) => {
    const p = parse(z.object({ id: zId, categoryId: zId }), req.params)
    return removeCategory(ctx, req.user, p.id, p.categoryId)
  })
  app.post('/v1/food/kitchen/restaurants/:id/items', auth, async (req) => saveItem(ctx, req.user, parse(zIdParam, req.params).id, null, parse(zItem, req.body)))
  app.put('/v1/food/kitchen/restaurants/:id/items/:itemId', auth, async (req) => {
    const p = parse(z.object({ id: zId, itemId: zId }), req.params)
    return saveItem(ctx, req.user, p.id, p.itemId, parse(zItem, req.body))
  })
  app.delete('/v1/food/kitchen/restaurants/:id/items/:itemId', auth, async (req) => {
    const p = parse(z.object({ id: zId, itemId: zId }), req.params)
    return removeItem(ctx, req.user, p.id, p.itemId)
  })
  for (const step of ['accept', 'preparing', 'ready'] as const) {
    app.post(`/v1/food/orders/:id/${step}`, auth, async (req) => kitchenStep(ctx, req.user, parse(zIdParam, req.params).id, step))
  }
  app.post('/v1/food/orders/:id/reject', auth, async (req) => {
    const { reason } = parse(z.object({ reason: z.string().max(200).optional() }), req.body ?? {})
    return kitchenStep(ctx, req.user, parse(zIdParam, req.params).id, 'reject', reason)
  })

  // ---------- couriers ----------
  app.get('/v1/food/courier', auth, async (req) => courierHome(ctx, req.user))
  app.post('/v1/food/courier/deliveries', auth, async (req) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body)
    return setDelivers(ctx, req.user, on)
  })
  app.get('/v1/food/courier/offers', auth, async (req) => courierOffers(ctx, req.user))
  app.post('/v1/food/orders/:id/take', auth, async (req) => takeDelivery(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/food/orders/:id/decline', auth, async (req) => declineDelivery(ctx.db, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/food/orders/:id/pickup', auth, async (req) => pickUp(ctx, req.user, parse(zIdParam, req.params).id))
  app.post('/v1/food/orders/:id/deliver', auth, async (req) => {
    const { code } = parse(z.object({ code: z.string().max(10) }), req.body)
    return deliver(ctx, req.user, parse(zIdParam, req.params).id, code)
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/food/summary', admin, async () => foodSummary(ctx.db))
  app.get('/admin/v1/food/settings', admin, async () => getFoodSettings(ctx.db))
  app.put('/admin/v1/food/settings', admin, async (req) => {
    const b = parse(z.object({
      enabled: z.boolean(), commissionPercent: z.number().min(0).max(50), deliveryBase: z.number().min(0).max(1_000), deliveryPerKm: z.number().min(0).max(200),
      serviceFee: z.number().min(0).max(500), acceptMinutes: z.number().int().min(1).max(60), dispatchAt: z.enum(['accepted', 'ready']),
      courierRadiusKm: z.number().min(0.5).max(50), offerMinutes: z.number().int().min(1).max(60),
      cashEnabled: z.boolean(), maxCashOrder: z.number().min(1).max(100_000), newCustomerCashPerDay: z.number().int().min(0).max(50),
      cuisines: z.array(z.object({ id: z.string().trim().toLowerCase().regex(/^[a-z0-9-]{2,40}$/), name: z.string().trim().min(2).max(60) })).min(1).max(60),
    }), req.body)
    const saved = await setFoodSettings(ctx.db, b)
    await audit(ctx.db, req.admin, 'food.settings', 'food',
      `commission ${b.commissionPercent}% · delivery M${b.deliveryBase} + M${b.deliveryPerKm}/km · service M${b.serviceFee} · accept ${b.acceptMinutes} min · couriers at ${b.dispatchAt} · cash on delivery ${b.cashEnabled ? `on (max M${b.maxCashOrder}, new customers ${b.newCustomerCashPerDay}/day)` : 'off'}`)
    return saved
  })
  app.get('/admin/v1/food/restaurants', admin, async (req) => {
    const { status } = parse(z.object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended', '']).optional() }), req.query)
    return adminRestaurants(ctx.db, status || null)
  })
  app.post('/admin/v1/food/restaurants/:id/decision', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const b = parse(z.object({ status: z.enum(['approved', 'rejected', 'suspended']), note: z.string().trim().max(300).optional() }), req.body)
    const r = await decideRestaurant(ctx, id, b.status, b.note)
    await audit(ctx.db, req.admin, `food.restaurant.${b.status}`, `restaurant:${r.name}`, b.note)
    return { ok: true }
  })
  app.get('/admin/v1/food/orders', admin, async (req) => {
    const q = parse(z.object({
      status: z.enum(['placed', 'accepted', 'preparing', 'ready', 'picked_up', 'delivered', 'rejected', 'cancelled', 'expired', '']).optional(),
      page: zPage, pageSize: z.coerce.number().int().min(1).max(100).default(25),
    }), req.query)
    return adminOrders(ctx.db, q.status || null, q.page, q.pageSize)
  })
  app.post('/admin/v1/food/orders/:id/cancel', admin, async (req) => {
    const { id } = parse(zIdParam, req.params)
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(200) }), req.body)
    await adminCancelOrder(ctx, id, reason)
    await audit(ctx.db, req.admin, 'food.order.cancel', `order:${id}`, reason)
    return { ok: true }
  })
}
