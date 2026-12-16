import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zClientId, zId, zPin } from '../http'
import { createOffer, endOffer, getLoyaltySettings, listOffers, loyaltySummary, redeem, rewardsHome, setLoyaltySettings } from '../services/loyalty'
import { claimCode, getReferralSettings, referralHome, referralSummary, setReferralSettings } from '../services/referrals'
import { audit } from './admin'

export async function rewardRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  app.get('/v1/rewards', auth, async (req) => rewardsHome(ctx.db, req.user))
  app.post('/v1/rewards/redeem', auth, async (req) => {
    const body = parse(z.object({ rewardId: z.string().max(40), pin: zPin, clientId: zClientId }), req.body)
    return redeem(ctx, req.user, body)
  })

  // Share & earn (services/referrals.ts).
  app.get('/v1/referrals', auth, async (req) => referralHome(ctx.db, req.user))
  app.post('/v1/referrals/claim', auth, async (req) => {
    const { code } = parse(z.object({ code: z.string().trim().min(4).max(12) }), req.body)
    await claimCode(ctx, req.user, code)
    return referralHome(ctx.db, req.user)
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  const zText = z.object({ en: z.string().trim().min(1).max(200), st: z.string().trim().max(200) })
  const zRate = z.number().min(0).max(100)

  app.get('/admin/v1/loyalty-settings', admin, async () => getLoyaltySettings(ctx.db))
  app.put('/admin/v1/loyalty-settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(),
      rates: z.object({ merchant: zRate, tap: zRate, qr: zRate, bill: zRate, service: zRate, ecosure: zRate, send: zRate }),
      sendDailyCap: z.number().int().min(0).max(100_000),
      minPayment: z.number().min(0).max(100_000),
      milestones: z.object({ first_ecosure: z.number().int().min(0), loan_on_time: z.number().int().min(0), active_month: z.number().int().min(0) }),
      tiers: z.array(z.object({ key: z.string().trim().regex(/^[a-z0-9_-]{2,20}$/), name: zText, minPoints: z.number().int().min(0), boostPercent: z.number().min(0).max(500) })).min(1).max(8),
      rewards: z.array(z.object({
        id: z.string().trim().regex(/^[a-z0-9_-]{2,40}$/),
        kind: z.enum(['cash', 'airtime', 'bundle']),
        name: zText,
        points: z.number().int().positive(),
        amount: z.number().positive().max(100_000).optional(),
        bundleCode: z.string().trim().max(20).optional(),
      })).max(30),
      expiryMonths: z.number().int().min(0).max(60),
    }), req.body)
    const saved = await setLoyaltySettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'loyalty.settings', 'loyalty', `${body.rewards.length} rewards, ${body.tiers.length} tiers`)
    return saved
  })

  const zReward = z.object({ kind: z.enum(['points', 'cash']), amount: z.number().min(0).max(100_000) })
  app.get('/admin/v1/referral-settings', admin, async () => getReferralSettings(ctx.db))
  app.put('/admin/v1/referral-settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(),
      referrer: zReward,
      friend: zReward,
      trigger: z.enum(['join', 'first_payment']),
      minPayment: z.number().min(0).max(100_000),
      claimDays: z.number().int().min(1).max(365),
      monthlyCap: z.number().int().min(0).max(1000),
      message: z.object({ en: z.string().trim().min(1).max(500), st: z.string().trim().max(500) }),
    }), req.body)
    const saved = await setReferralSettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'referrals.settings', 'referrals', `${body.enabled ? 'on' : 'off'} · referrer ${body.referrer.amount} ${body.referrer.kind} · friend ${body.friend.amount} ${body.friend.kind}`)
    return saved
  })
  app.get('/admin/v1/referral-summary', admin, async () => referralSummary(ctx.db))

  app.get('/admin/v1/loyalty-summary', admin, async () => loyaltySummary(ctx.db))
  app.get('/admin/v1/loyalty-offers', admin, async () => listOffers(ctx.db))
  app.post('/admin/v1/loyalty-offers', admin, async (req, reply) => {
    const body = parse(z.object({
      merchantId: zId, title: zText, extraRate: z.number().positive().max(100),
      startsAt: z.string().datetime(), endsAt: z.string().datetime(), budgetPoints: z.number().int().positive().max(10_000_000),
    }), req.body)
    const offer = await createOffer(ctx.db, body)
    await audit(ctx.db, req.admin, 'loyalty.offer.create', `offer:${offer.id}`, `${offer.merchant.name} · ${body.budgetPoints} points`)
    reply.code(201)
    return offer
  })
  app.post('/admin/v1/loyalty-offers/:id/end', admin, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    await endOffer(ctx.db, id)
    await audit(ctx.db, req.admin, 'loyalty.offer.end', `offer:${id}`)
    return listOffers(ctx.db)
  })
}
