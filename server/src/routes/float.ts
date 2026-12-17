// Float Optimizer. Contract: shared/api.ts "Float Optimizer". Agents see their own forecast; the portal sees every
// agent's, sets per-agent overrides and the model's thresholds (a new AI governance version). Writes are audited.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { FloatRisk } from '../../../shared/api'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, requireRole, zId, zPage } from '../http'
import {
  acknowledgeAlert, floatAgentDetail, floatSummary, getAgentFloat, getFloatSettings, listFloatAgents, setFloatAgentSettings, setFloatSettings,
} from '../services/float'
import { audit } from './admin'

export async function floatRoutes(app: FastifyInstance, ctx: Ctx) {
  const agent = { preHandler: [authUser(ctx), requireRole('agent')] }
  app.get('/v1/agent/float', agent, async (req) => getAgentFloat(ctx, req.user))
  app.post('/v1/agent/float/alerts/:id/ack', agent, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    return acknowledgeAlert(ctx.db, req.user, id)
  })

  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/float/summary', admin, async () => floatSummary(ctx))
  app.get('/admin/v1/float/agents', admin, async (req) => {
    const q = parse(
      z.object({
        risk: z.enum(['critical', 'at_risk', 'idle', 'healthy', 'no_history', '']).optional(),
        query: z.string().trim().max(60).optional(),
        page: zPage,
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      }),
      req.query,
    )
    return listFloatAgents(ctx, { risk: (q.risk || null) as FloatRisk | null, query: q.query ?? '' }, q.page, q.pageSize)
  })
  app.get('/admin/v1/float/agents/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    return floatAgentDetail(ctx, id)
  })
  app.put('/admin/v1/float/agents/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(z.object({ minFloat: z.number().min(0).max(1_000_000).nullable(), alertsEnabled: z.boolean() }), req.body)
    await setFloatAgentSettings(ctx.db, id, body, req.admin.email)
    await audit(ctx.db, req.admin, 'float.agent', `user:${id}`, `minimum ${body.minFloat === null ? 'default' : `M${body.minFloat}`} · alerts ${body.alertsEnabled ? 'on' : 'off'}`)
    return floatAgentDetail(ctx, id)
  })
  app.get('/admin/v1/float/settings', admin, async () => getFloatSettings(ctx.db))
  app.put('/admin/v1/float/settings', admin, async (req) => {
    const body = parse(
      z.object({ mode: z.enum(['off', 'shadow', 'active']), params: z.record(z.string(), z.number()), note: z.string().max(2000).min(3, 'Say why you are changing it') }),
      req.body,
    )
    const saved = await setFloatSettings(ctx.db, body, req.admin.email)
    await audit(ctx.db, req.admin, 'float.settings', 'model:float_optimizer', `v${saved.version} ${saved.mode} ${JSON.stringify(saved.params)} · ${body.note}`)
    return saved
  })
}
