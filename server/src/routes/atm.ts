import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Ctx } from '../context'
import { authUser, parse, zAmount, zClientId, zId, zPin } from '../http'
import { cancelWithdrawal, createWithdrawal, myWithdrawals } from '../services/atm'

export async function atmRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = { preHandler: authUser(ctx) }
  app.post('/v1/atm/withdrawals', auth, async (req, reply) => {
    const body = parse(z.object({ amount: zAmount, pin: zPin, clientId: zClientId }), req.body)
    reply.code(201)
    return createWithdrawal(ctx, req.user, body)
  })
  app.get('/v1/atm/withdrawals', auth, async (req) => myWithdrawals(ctx.db, req.user))
  app.post('/v1/atm/withdrawals/:id/cancel', auth, async (req) => {
    const { id } = parse(z.object({ id: zId }), req.params)
    return cancelWithdrawal(ctx, req.user, id)
  })
  // Cash comes out at partner banks' ATMs: their ATM switch will call services/atm.ts redeem() through a partner
  // endpoint once a bank is connected. (Econet has no ATMs of its own; the portal simulator was removed.)
}
