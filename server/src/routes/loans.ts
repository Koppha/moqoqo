import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { LoansHome } from '../../../shared/api'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zAmount, zClientId, zId, zPin } from '../http'
import type { LenderGateway } from '../gateways/lender'
import { adminLoans, applyForLoan, getLoanSettings, loanOffer, myLoans, quote, repayLoan, setLoanSettings } from '../services/microLoans'
import { audit } from './admin'

export async function loanRoutes(app: FastifyInstance, ctx: Ctx, lender: LenderGateway) {
  const auth = { preHandler: authUser(ctx) }

  app.get('/v1/loans', auth, async (req): Promise<LoansHome> => {
    const s = await getLoanSettings(ctx.db)
    const { score: _score, ...offer } = await loanOffer(ctx.db, req.user)
    return {
      settings: { enabled: s.enabled, partnerName: s.partnerName, products: s.products, consentText: s.consentText, autoCollect: s.autoCollect },
      offer,
      loans: await myLoans(ctx.db, req.user),
    }
  })

  app.post('/v1/loans/quote', auth, async (req) => {
    const body = parse(z.object({ productCode: z.string().max(20), amount: zAmount }), req.body)
    return quote(ctx.db, body.productCode, body.amount)
  })

  app.post('/v1/loans', auth, async (req, reply) => {
    const body = parse(z.object({ productCode: z.string().max(20), amount: zAmount, consent: z.boolean(), pin: zPin, clientId: zClientId }), req.body)
    reply.code(201)
    return applyForLoan(ctx, lender, req.user, body)
  })

  app.post('/v1/loans/:id/repay', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    const body = parse(z.object({ amount: zAmount, pin: zPin }), req.body)
    return repayLoan(ctx, lender, req.user, id, body)
  })

  // ---------- portal ----------
  const admin = { preHandler: authAdmin(ctx) }
  const zText = z.object({ en: z.string().trim().min(1).max(1500), st: z.string().trim().max(1500) })

  app.get('/admin/v1/loans', admin, async (req) => {
    const q = parse(z.object({ status: z.enum(['declined', 'active', 'overdue', 'repaid', '']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) }), req.query)
    return adminLoans(ctx.db, q.status || null, q.page, q.pageSize)
  })

  app.get('/admin/v1/loan-settings', admin, async () => getLoanSettings(ctx.db))

  app.put('/admin/v1/loan-settings', admin, async (req) => {
    const body = parse(z.object({
      enabled: z.boolean(),
      partnerName: z.string().trim().min(2).max(80),
      products: z.array(z.object({
        code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,20}$/),
        name: zText,
        min: z.number().positive().max(1_000_000),
        max: z.number().positive().max(1_000_000),
        feePercent: z.number().min(0).max(100),
        termDays: z.number().int().min(1).max(365),
      })).max(10),
      minKycTier: z.union([z.literal(1), z.literal(2)]),
      remindDaysBefore: z.number().int().min(1).max(30),
      autoCollect: z.boolean(),
      consentText: zText,
    }), req.body)
    const saved = await setLoanSettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'loans.settings', 'loans', `${body.products.length} products, ${body.enabled ? 'on' : 'off'}`)
    return saved
  })
}
