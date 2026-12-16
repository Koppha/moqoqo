// Saved bills, saved recipients and stop orders. Contract: shared/api.ts "Saved bills, saved recipients and stop orders".
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authAdmin, authUser, noContent, parse, zAmount, zId, zPin } from '../http'
import * as so from '../services/stopOrders'
import { audit } from './admin'

export async function stopOrderRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  const idParam = (p: unknown) => parse(z.object({ id: zId }), p).id
  const zWarnDays = z.array(z.number().int().min(1).max(30)).max(5)

  app.get('/v1/saved-bills', auth, async (req) => so.listSavedBills(ctx.db, req.user.id))
  app.post('/v1/saved-bills', auth, async (req, reply) => {
    const body = parse(z.object({ target: z.string().max(80), account: z.string().max(60), nickname: z.string().max(40) }), req.body)
    const saved = await ctx.tx((q) => so.saveBill(q, req.user.id, body))
    reply.code(201)
    return saved
  })
  app.delete('/v1/saved-bills/:id', auth, async (req, reply) => {
    await so.deleteSavedBill(ctx.db, req.user.id, idParam(req.params))
    return noContent(reply)
  })

  app.get('/v1/saved-recipients', auth, async (req) => so.listRecipients(ctx.db, req.user.id))
  app.post('/v1/saved-recipients', auth, async (req, reply) => {
    const body = parse(z.object({ msisdn: z.string().max(20), nickname: z.string().max(40).optional() }), req.body)
    const saved = await ctx.tx((q) => so.saveRecipient(q, req.user, body.msisdn, body.nickname))
    reply.code(201)
    return saved
  })
  app.delete('/v1/saved-recipients/:id', auth, async (req, reply) => {
    await so.deleteRecipient(ctx.db, req.user.id, idParam(req.params))
    return noContent(reply)
  })

  app.get('/v1/stop-orders', auth, async (req) => so.listStopOrders(ctx.db, req.user.id))
  app.get('/v1/stop-orders/options', auth, async () => so.stopOrderOptions(ctx.db))
  app.post('/v1/stop-orders', auth, async (req, reply) => {
    const body = parse(
      z.object({
        kind: z.enum(['bill', 'send', 'airtime', 'bundle', 'merchant']),
        name: z.string().max(60).optional(),
        warnDays: zWarnDays.optional(),
        savedBillId: zId.optional(),
        billTarget: z.string().max(80).optional(),
        account: z.string().max(60).optional(),
        recipientId: zId.optional(),
        msisdn: z.string().max(20).optional(),
        phone: z.string().max(20).optional(),
        pricePlanCode: z.string().max(60).optional(),
        merchantCode: z.string().max(20).optional(),
        amount: zAmount.optional(),
        frequency: z.enum(['daily', 'weekly', 'monthly']),
        day: z.number().int(),
        endDate: z.string().max(10).optional(),
        payments: z.number().int().optional(),
        note: z.string().max(100).optional(),
        pin: zPin,
      }),
      req.body,
    )
    const order = await so.createStopOrder(ctx, req.user, body)
    reply.code(201)
    return order
  })
  app.put('/v1/stop-orders/:id', auth, async (req) => {
    const body = parse(z.object({ status: z.enum(['active', 'paused']).optional(), name: z.string().max(60).optional(), warnDays: zWarnDays.optional() }), req.body)
    return so.updateStopOrder(ctx.db, req.user.id, idParam(req.params), body)
  })
  app.delete('/v1/stop-orders/:id', auth, async (req, reply) => {
    await so.cancelStopOrder(ctx.db, req.user.id, idParam(req.params))
    return noContent(reply)
  })
  app.get('/v1/stop-orders/:id/runs', auth, async (req) => so.stopOrderRuns(ctx.db, req.user.id, idParam(req.params)))

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  const flags = <K extends string>(keys: readonly K[]) => z.object(Object.fromEntries(keys.map((k) => [k, z.boolean()])) as Record<K, z.ZodBoolean>)
  app.get('/admin/v1/stop-order-settings', admin, async () => so.getStopOrderSettings(ctx.db))
  app.put('/admin/v1/stop-order-settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(),
      kinds: flags(['bill', 'send', 'airtime', 'bundle', 'merchant'] as const),
      frequencies: flags(['daily', 'weekly', 'monthly'] as const),
      maxActive: z.number().int().min(1).max(100),
      maxAmount: z.number().min(1).max(1_000_000),
      lowFundsWarnDays: zWarnDays,
    }), req.body)
    const saved = await so.setStopOrderSettings(ctx.db, body)
    const on = Object.entries(body.kinds).filter(([, v]) => v).map(([k]) => k).join(', ')
    await audit(ctx.db, req.admin, 'stop_orders.settings', 'stop_orders', `${body.enabled ? 'on' : 'off'} · ${on} · up to ${body.maxActive}, M${body.maxAmount}`)
    return saved
  })
  app.get('/admin/v1/stop-order-summary', admin, async () => so.stopOrderSummary(ctx.db))
}
