import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { APP_EVENTS_MAX, type AppAnalytics, type AppKind } from '../../../shared/api'
import type { Ctx } from '../context'
import { authAdmin, authUser, noContent, parse } from '../http'
import { appAnalytics, recordEvents } from '../services/appAnalytics'
import type { createStoreSync } from '../services/storeSync'
import { audit } from './admin'

const zApp = z.enum(['customer', 'business', 'ecosure', 'society'])

export async function appAnalyticsRoutes(app: FastifyInstance, ctx: Ctx, stores: ReturnType<typeof createStoreSync>) {
  // The apps report launches, screens and errors in small batches, signed in or not (an error can come before sign-in).
  app.post('/v1/analytics/events', { bodyLimit: 64 * 1024 }, async (req, reply) => {
    const body = parse(
      z.object({
        app: zApp,
        platform: z.enum(['android', 'ios']),
        appVersion: z.string().trim().min(1).max(20),
        installId: z.string().trim().min(8).max(64).regex(/^[\w-]+$/),
        events: z.array(z.object({
          type: z.enum(['launch', 'screen', 'error']),
          name: z.string().max(300),
          ms: z.number().optional(),
          at: z.string().max(40),
        })).min(1).max(APP_EVENTS_MAX),
      }),
      req.body,
    )
    let userId: string | null = null
    if (req.headers.authorization) {
      try {
        await authUser(ctx)(req)
        userId = req.user.id
      } catch {
        // An expired session still counts, just not as a known person.
      }
    }
    await recordEvents(ctx.db, userId, body)
    return noContent(reply)
  })

  const auth = { preHandler: authAdmin(ctx) }

  app.get('/admin/v1/app-analytics', auth, async (req): Promise<AppAnalytics> => {
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30), app: z.union([zApp, z.literal('')]).optional() }), req.query)
    return appAnalytics(ctx, q.days, (q.app || null) as AppKind | null, stores.connected)
  })

  app.post('/admin/v1/app-analytics/sync-stores', auth, async (req) => {
    const status = await stores.syncNow()
    await audit(ctx.db, req.admin, 'analytics.stores.sync', 'stores')
    return status
  })
}
