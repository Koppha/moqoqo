// USSD → EcoCash App migration. Contract: shared/api.ts "USSD → EcoCash App migration". The USSD platform posts
// USSD use (x-ussd-token); customers see nudges as Home banners and their reward after paying; the portal runs
// campaigns, settings (a new AI governance version) and the dashboard. Writes are audited.
import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { MIGRATION_CATEGORIES, USSD_CATEGORIES, type AppCampaignBody, type NudgeChannel, type NudgeStatus, type PropensityBand } from '../../../shared/api'
import type { Ctx } from '../context'
import { AppError } from '../errors'
import { authAdmin, authUser, parse, zId, zPage } from '../http'
import {
  customerDetail, getMigrationSettings, listCampaigns, listNudges, listPersonas, markOpened, migrationSummary, openNudgeLink, recordUssdEvents,
  rewardForTransaction, runMigrationSweep, saveCampaign, setMigrationSettings,
} from '../services/ussdMigration'
import { audit } from './admin'

const zEvent = z.object({
  msisdn: z.string().min(5).max(20),
  category: z.enum(USSD_CATEGORIES as [string, ...string[]]),
  biller: z.string().trim().max(60).nullable().optional(),
  amount: z.number().min(0).max(1_000_000).optional(),
  at: z.string().datetime({ offset: true }).optional(),
  externalId: z.string().trim().min(1).max(100).optional(),
})
const zCampaign = z.object({
  name: z.string().trim().min(2).max(80),
  enabled: z.boolean(),
  category: z.enum(MIGRATION_CATEGORIES as [string, ...string[]]),
  offer: z.enum(['cashback', 'fee_waiver', 'bundle', 'none']),
  cashback: z.number().min(0).max(10_000),
  cashbackPct: z.number().min(0).max(100),
  cashbackMax: z.number().min(0).max(10_000),
  bundleCode: z.string().trim().max(60).nullable(),
  bundleLabel: z.string().trim().max(60).nullable(),
  bundleValue: z.number().min(0).max(10_000),
  minAmount: z.number().min(0).max(100_000),
  budget: z.number().min(0).max(100_000_000),
  perCustomer: z.number().int().min(1).max(100),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable(),
})

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export async function ussdMigrationRoutes(app: FastifyInstance, ctx: Ctx) {
  // EcoCash's USSD platform: USSD sessions and transactions as they happen.
  app.post('/v1/hooks/ussd-events', async (req) => {
    const token = ctx.config.ussdEventsToken
    const given = req.headers['x-ussd-token']
    if (!token || typeof given !== 'string' || !sameSecret(given, token)) throw new AppError('UNAUTHORIZED', 'Unknown USSD platform')
    const body = parse(z.object({ events: z.array(zEvent).min(1).max(500) }), req.body)
    return recordUssdEvents(ctx, body.events as Parameters<typeof recordUssdEvents>[1], 'gateway')
  })

  // An SMS link: records the open and shows "Open EcoCash Super App".
  app.get('/m/:code', async (req, reply) => {
    const { code } = parse(z.object({ code: z.string().regex(/^[a-z0-9]{6,12}$/) }), req.params)
    const page = await openNudgeLink(ctx.db, code)
    reply.header('cache-control', 'no-store').code(page ? 200 : 404).type('text/html; charset=utf-8')
    return page ?? '<!doctype html><title>EcoCash Super App</title><p>This offer has ended. Open EcoCash Super App to see what\'s on now.</p>'
  })

  const auth = { preHandler: authUser(ctx) }
  app.post('/v1/app-migration/nudges/:id/opened', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    await markOpened(ctx.db, req.user, id)
    return { ok: true }
  })
  app.get('/v1/app-migration/reward', auth, async (req) => {
    const { tx } = parse(z.object({ tx: zId }), req.query)
    return rewardForTransaction(ctx.db, req.user, tx)
  })

  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/app-migration/summary', admin, async () => migrationSummary(ctx))
  app.get('/admin/v1/app-migration/customers', admin, async (req) => {
    const q = parse(
      z.object({ band: z.enum(['high', 'medium', 'low', '']).optional(), query: z.string().trim().max(60).optional(), page: zPage, pageSize: z.coerce.number().int().min(1).max(100).default(25) }),
      req.query,
    )
    return listPersonas(ctx.db, { band: (q.band || null) as PropensityBand | null, query: q.query ?? '' }, q.page, q.pageSize)
  })
  app.get('/admin/v1/app-migration/customers/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    return customerDetail(ctx, id)
  })
  app.get('/admin/v1/app-migration/nudges', admin, async (req) => {
    const q = parse(
      z.object({
        status: z.enum(['open', 'converted', 'expired', 'replaced', '']).optional(),
        channel: z.enum(['inapp', 'push', 'sms', '']).optional(),
        page: zPage,
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      }),
      req.query,
    )
    return listNudges(ctx.db, { status: (q.status || null) as NudgeStatus | null, channel: (q.channel || null) as NudgeChannel | null }, q.page, q.pageSize)
  })
  app.get('/admin/v1/app-migration/campaigns', admin, async () => listCampaigns(ctx.db))
  app.post('/admin/v1/app-migration/campaigns', admin, async (req, reply) => {
    const body = parse(zCampaign, req.body) as AppCampaignBody
    const c = await saveCampaign(ctx.db, null, body)
    await audit(ctx.db, req.admin, 'app_migration.campaign.create', `app_campaign:${c.id}`, `${c.name} · ${c.offer} · budget M${c.budget}`)
    reply.code(201)
    return c
  })
  app.put('/admin/v1/app-migration/campaigns/:id', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(zCampaign, req.body) as AppCampaignBody
    const c = await saveCampaign(ctx.db, id, body)
    await audit(ctx.db, req.admin, 'app_migration.campaign.update', `app_campaign:${c.id}`, `${c.name} · ${c.enabled ? 'on' : 'off'} · ${c.offer} · budget M${c.budget}`)
    return c
  })
  app.get('/admin/v1/app-migration/settings', admin, async () => getMigrationSettings(ctx.db))
  app.put('/admin/v1/app-migration/settings', admin, async (req) => {
    const body = parse(
      z.object({
        mode: z.enum(['off', 'shadow', 'active']),
        params: z.record(z.string(), z.number()),
        note: z.string().max(2000).min(3, 'Say why you are changing it'),
        linkBase: z.string().trim().max(200),
      }),
      req.body,
    )
    const saved = await setMigrationSettings(ctx.db, body, req.admin.email)
    await audit(ctx.db, req.admin, 'app_migration.settings', 'model:app_migration', `v${saved.version} ${saved.mode} ${JSON.stringify(saved.params)} · ${body.note}`)
    return saved
  })
  // Staff add USSD use by hand, to try the flow before the USSD platform's feed is connected.
  app.post('/admin/v1/app-migration/ussd-events', admin, async (req) => {
    const body = parse(zEvent, req.body)
    const r = await recordUssdEvents(ctx, [body as Parameters<typeof recordUssdEvents>[1][number]], 'portal')
    await audit(ctx.db, req.admin, 'app_migration.ussd_event', `msisdn:${body.msisdn}`, `${body.category}${body.biller ? ` ${body.biller}` : ''} M${body.amount ?? 0}`)
    return r
  })
  app.post('/admin/v1/app-migration/run', admin, async (req) => {
    const r = await runMigrationSweep(ctx)
    await audit(ctx.db, req.admin, 'app_migration.run', 'model:app_migration', `${r.evaluated} customers, ${r.nudges} nudges`)
    return r
  })
}
