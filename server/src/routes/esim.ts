// Travel eSIM: /v1/esim… (app) and /admin/v1/esim… (portal). Contract: shared/api.ts "Travel eSIM".
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AdminEsimOverview, EsimSettings } from '../../../shared/api'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zClientId, zId, zPin } from '../http'
import {
  adminEsim,
  buyEsim,
  deleteEsimDestination,
  deleteEsimPlan,
  esimCatalogue,
  esimDestination,
  getEsimSettings,
  myEsim,
  myEsims,
  refundEsim,
  saveEsimDestination,
  saveEsimPlan,
  setEsimSettings,
} from '../services/esim'
import { audit } from './admin'

const zDestination = z.object({
  name: z.string().max(60),
  countryCode: z.string().max(2).nullable().optional(),
  type: z.enum(['local', 'regional', 'global']),
  region: z.string().max(40).nullable().optional(),
  image: z.string().max(500).nullable().optional(),
  popular: z.boolean().optional(),
  enabled: z.boolean(),
  sort: z.number().int().min(0).max(10_000).optional(),
})
const zPlan = z.object({
  name: z.string().max(60),
  dataMb: z.number().int().positive().max(1_000_000).nullable(),
  validityDays: z.number().int().min(1).max(365),
  cost: z.number().positive().max(50_000),
  supplierCode: z.string().max(80),
  enabled: z.boolean(),
  sort: z.number().int().min(0).max(10_000).optional(),
})
const zSettings = z.object({
  enabled: z.boolean(),
  supplierMode: z.enum(['mock', 'live']),
  markupPercent: z.number().min(0).max(200),
  support: z.object({ whatsapp: z.string().trim().min(3).max(30), phone: z.string().trim().min(2).max(30), email: z.string().trim().email().max(100) }),
})

export async function esimRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  const idParam = (p: unknown) => parse(z.object({ id: zId }), p).id

  app.get('/v1/esim', auth, async () => esimCatalogue(ctx.db))
  app.get('/v1/esim/destinations/:id', auth, async (req) => esimDestination(ctx.db, idParam(req.params)))
  app.get('/v1/esim/orders', auth, async (req) => myEsims(ctx.db, req.user))
  app.get('/v1/esim/orders/:id', auth, async (req) => myEsim(ctx.db, req.user, idParam(req.params)))
  app.post('/v1/esim/orders', auth, async (req, reply) => {
    const body = parse(z.object({ planId: zId, pin: zPin, clientId: zClientId, topUpOf: zId.optional() }), req.body)
    reply.code(201)
    return buyEsim(ctx, req.user, body)
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  const overview = (): Promise<AdminEsimOverview> => adminEsim(ctx.db)

  app.get('/admin/v1/esim', admin, overview)
  app.put('/admin/v1/esim/settings', admin, async (req): Promise<EsimSettings> => {
    const body = parse(zSettings, req.body)
    const before = await getEsimSettings(ctx.db)
    return ctx.tx(async (q) => {
      const saved = await setEsimSettings(q, body)
      const changes = [
        before.enabled !== saved.enabled && `enabled: ${before.enabled} → ${saved.enabled}`,
        before.supplierMode !== saved.supplierMode && `supplier: ${before.supplierMode} → ${saved.supplierMode}`,
        before.markupPercent !== saved.markupPercent && `markup: ${before.markupPercent}% → ${saved.markupPercent}%`,
        JSON.stringify(before.support) !== JSON.stringify(saved.support) && 'support contacts',
      ].filter(Boolean)
      await audit(q, req.admin, 'esim.settings', 'esim', changes.join('; ') || 'no changes')
      return saved
    })
  })
  app.post('/admin/v1/esim/destinations', admin, async (req, reply) => {
    const body = parse(zDestination, req.body)
    await ctx.tx(async (q) => {
      const id = await saveEsimDestination(q, null, body)
      await audit(q, req.admin, 'esim.destination.create', id, body.name)
    })
    reply.code(201)
    return overview()
  })
  app.put('/admin/v1/esim/destinations/:id', admin, async (req) => {
    const id = idParam(req.params)
    const body = parse(zDestination, req.body)
    await ctx.tx(async (q) => {
      await saveEsimDestination(q, id, body)
      await audit(q, req.admin, 'esim.destination.update', id, `${body.name}${body.enabled ? '' : ' (off)'}`)
    })
    return overview()
  })
  app.delete('/admin/v1/esim/destinations/:id', admin, async (req) => {
    const id = idParam(req.params)
    await ctx.tx(async (q) => {
      const d = await deleteEsimDestination(q, id)
      await audit(q, req.admin, 'esim.destination.delete', id, d.name)
    })
    return overview()
  })
  app.post('/admin/v1/esim/destinations/:id/plans', admin, async (req, reply) => {
    const destinationId = idParam(req.params)
    const body = parse(zPlan, req.body)
    await ctx.tx(async (q) => {
      const id = await saveEsimPlan(q, destinationId, null, body)
      await audit(q, req.admin, 'esim.plan.create', id, `${destinationId}: ${body.name} · cost M${body.cost}`)
    })
    reply.code(201)
    return overview()
  })
  app.put('/admin/v1/esim/plans/:id', admin, async (req) => {
    const id = idParam(req.params)
    const body = parse(zPlan, req.body)
    await ctx.tx(async (q) => {
      await saveEsimPlan(q, '', id, body)
      await audit(q, req.admin, 'esim.plan.update', id, `${body.name} · cost M${body.cost}${body.enabled ? '' : ' (off)'}`)
    })
    return overview()
  })
  app.delete('/admin/v1/esim/plans/:id', admin, async (req) => {
    const id = idParam(req.params)
    await ctx.tx(async (q) => {
      const p = await deleteEsimPlan(q, id)
      await audit(q, req.admin, 'esim.plan.delete', id, p.name)
    })
    return overview()
  })
  app.post('/admin/v1/esim/orders/:id/refund', admin, async (req) => {
    const id = idParam(req.params)
    const { reason } = parse(z.object({ reason: z.string().max(300) }), req.body)
    const r = await refundEsim(ctx, req.admin.email, id, reason)
    await audit(ctx.db, req.admin, 'esim.refund', id, `${r.reference}: ${reason.trim()}`)
    return overview()
  })
}
