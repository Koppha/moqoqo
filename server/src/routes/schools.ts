// School fees. Contract: shared/api.ts "School fees".
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authAdmin, authUser, parse, zAmount, zPin } from '../http'
import { getSchoolsSettings, listSchools, paySchoolFees, setSchoolsSettings } from '../services/schools'
import { audit } from './admin'

export async function schoolRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  app.get('/v1/schools', auth, async () => listSchools(ctx.db))
  app.post('/v1/schools/pay', auth, async (req) => {
    const body = parse(z.object({
      merchantCode: z.string().min(1).max(20),
      reference: z.string().max(40),
      studentName: z.string().max(60).optional(),
      amount: zAmount,
      pin: zPin,
    }), req.body)
    return paySchoolFees(ctx, req.user, body)
  })

  const admin = { preHandler: authAdmin(ctx) }
  app.get('/admin/v1/schools', admin, async () => getSchoolsSettings(ctx.db))
  app.put('/admin/v1/schools', admin, async (req) => {
    const body = parse(z.object({
      allowOtherMerchants: z.boolean(),
      schools: z.array(z.object({
        code: z.string().trim().min(1).max(20),
        name: z.string().trim().min(2).max(80),
        town: z.string().trim().max(40).optional(),
        referenceLabel: z.string().trim().min(2).max(40),
        referenceHint: z.string().trim().max(80).optional(),
        referencePattern: z.string().max(120).optional(),
        enabled: z.boolean(),
      })).max(500),
    }), req.body)
    const saved = await setSchoolsSettings(ctx.db, body)
    await audit(ctx.db, req.admin, 'schools.settings', 'school_fees', `${saved.schools.length} schools · other merchants ${saved.allowOtherMerchants ? 'allowed' : 'not allowed'}`)
    return saved
  })
}
