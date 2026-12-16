// Keeps store_daily up to date from the connected stores (gateways/stores.ts): at start and every 6 hours, the last
// 10 days (stores fill in late days). A store that fails keeps its last numbers; the error shows in App analytics.
import type { StoreStatus } from '../../../shared/api'
import type { Ctx } from '../context'
import type { StoreSource } from '../gateways/stores'
import { pruneAppEvents, storeStatus } from './appAnalytics'

const DAYS_BACK = 10

export async function syncStores(ctx: Ctx, sources: StoreSource[], today = new Date()): Promise<void> {
  const to = new Date(today.getTime() + 2 * 3600_000).toISOString().slice(0, 10)
  const from = new Date(today.getTime() + 2 * 3600_000 - DAYS_BACK * 86_400_000).toISOString().slice(0, 10)
  for (const source of sources) {
    try {
      const rows = await source.days(from, to)
      await ctx.db.tx(async (q) => {
        for (const r of rows) {
          await q.query(
            `INSERT INTO store_daily (store, app, day, downloads, uninstalls, updated_at) VALUES ($1, $2, $3, $4, $5, now())
             ON CONFLICT (store, app, day) DO UPDATE SET downloads = $4, uninstalls = $5, updated_at = now()`,
            [source.store, r.app, r.day, r.downloads, r.uninstalls],
          )
        }
        await q.query(
          `INSERT INTO store_sync (store, synced_at, ok, rows, error) VALUES ($1, now(), true, $2, NULL)
           ON CONFLICT (store) DO UPDATE SET synced_at = now(), ok = true, rows = $2, error = NULL`,
          [source.store, rows.length],
        )
      })
    } catch (err) {
      const error = (err as Error).message.slice(0, 300)
      ctx.log.warn({ store: source.store, err: error }, 'store sync failed')
      await ctx.db.query(
        `INSERT INTO store_sync (store, synced_at, ok, rows, error) VALUES ($1, now(), false, 0, $2)
         ON CONFLICT (store) DO UPDATE SET synced_at = now(), ok = false, error = $2`,
        [source.store, error],
      )
    }
  }
}

export function createStoreSync(ctx: Ctx, sources: StoreSource[], everyMs = 6 * 3600_000) {
  let timer: ReturnType<typeof setInterval> | null = null
  const connected = { play: sources.some((s) => s.store === 'play'), app_store: sources.some((s) => s.store === 'app_store') }
  return {
    connected,
    async syncNow(): Promise<StoreStatus[]> {
      await syncStores(ctx, sources)
      return storeStatus(ctx.db, connected)
    },
    /** Syncs the connected stores, and deletes app events older than 90 days, at start and every 6 hours. */
    start() {
      if (timer) return
      const run = () => {
        void pruneAppEvents(ctx.db).catch((err) => ctx.log.warn({ err: (err as Error).message }, 'app events prune failed'))
        if (sources.length) void syncStores(ctx, sources)
      }
      run()
      timer = setInterval(run, everyMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
