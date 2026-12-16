// App analytics (Portal › Insights › App analytics): downloads, installs, usage, sign-ins and app performance.
// - Usage: app_activity_daily, one row per person, app and Maseru day, written on their first signed-in request.
// - Launches, screens and errors: app_events, reported by the apps (POST /v1/analytics/events), kept 90 days.
// - Downloads: store_daily, synced from Google Play and App Store Connect (services/storeSync.ts); until a store is
//   connected, first opens seen by the server stand in, labelled as such.
// - Sign-ins: auth_events (app sign-ins) and bound_devices (new phones set up).
import type { AppAnalytics, AppEventsBody, AppKind, PerfPair, StoreStatus } from '../../../shared/api'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'

/** Maseru calendar day of a timestamp column, in SQL. */
/** Maseru calendar day of a timestamp, whatever the database session's time zone. */
const DAY = (col: string) => `((${col} AT TIME ZONE 'UTC') + interval '2 hours')::date`
const TODAY = `((now() AT TIME ZONE 'UTC') + interval '2 hours')::date`

// ---------- recording ----------

const seen = new Set<string>()
let seenDay = ''

/** Notes that a person used an app today (first request of the day only; never throws, never waits). */
export function recordActivity(ctx: Ctx, userId: string, app: AppKind, boundDeviceId: string | null): void {
  const day = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10)
  if (day !== seenDay) {
    seen.clear()
    seenDay = day
  }
  const key = `${userId}:${app}`
  if (seen.has(key)) return
  seen.add(key)
  const p = ctx.db
    .query(
      `INSERT INTO app_activity_daily (day, user_id, app, platform, app_version)
       SELECT $1::date, $2, $3, d.platform, d.app_version FROM (SELECT 1) x LEFT JOIN bound_devices d ON d.id = $4
       ON CONFLICT DO NOTHING`,
      [day, userId, app, boundDeviceId],
    )
    .catch((err) => {
      seen.delete(key)
      ctx.log.warn({ err: (err as Error).message }, 'activity not recorded')
    })
  writing.add(p)
  void p.finally(() => writing.delete(p))
}

const writing = new Set<Promise<unknown>>()
/** Resolves when no activity row is being written (tests). */
export const activityIdle = async () => {
  while (writing.size) await Promise.allSettled([...writing])
}
/** Forgets who was already recorded today (tests that move days). */
export const resetActivityCache = () => seen.clear()

/** Screens are routes without ids; anything else is cut down so nothing personal is kept. */
const cleanName = (type: string, name: string) =>
  type === 'screen' ? name.replace(/[^\w/()[\]-]/g, '').slice(0, 80) || '/' : name.replace(/\s+/g, ' ').replace(/\d{6,}/g, '…').slice(0, 120)

export async function recordEvents(q: Queryable, userId: string | null, body: AppEventsBody): Promise<void> {
  const now = Date.now()
  for (const e of body.events) {
    // Times from the phone: within the last week and not in the future, else now.
    const t = Date.parse(e.at)
    const at = Number.isFinite(t) && t <= now + 60_000 && t > now - 7 * 86_400_000 ? new Date(t) : new Date(now)
    const ms = e.type === 'launch' && Number.isFinite(e.ms) ? Math.max(0, Math.min(120_000, Math.round(e.ms!))) : null
    await q.query(
      `INSERT INTO app_events (at, day, install_id, user_id, app, platform, app_version, type, name, value_ms)
       VALUES ($1, ${DAY('$1::timestamptz')}, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [at, body.installId, userId, body.app, body.platform, body.appVersion, e.type, cleanName(e.type, e.name), ms],
    )
  }
}

/** Old app events go after 90 days (sweep). */
export async function pruneAppEvents(q: Queryable): Promise<void> {
  await q.query(`DELETE FROM app_events WHERE at < now() - interval '90 days'`)
}

// ---------- the report ----------

/** Mini apps by their route's first part. */
const MINI_APPS: Record<string, string> = {
  ecosure: 'EcoSure', society: 'Mekhatlo', mekhatlo: 'Mekhatlo', donate: 'Donate', split: 'Split bill', remit: 'Remittance',
  bills: 'Pay bills', lec: 'LEC', service: 'Services', topup: 'Top up', bank: 'Bank', atm: 'ATM', cashout: 'Cash out',
  pay: 'Scan and pay', business: 'EcoCash Business', places: 'Find us',
}

const pair = (current: number | string | null | undefined, previous: number | string | null | undefined): PerfPair => ({ current: Number(current ?? 0), previous: Number(previous ?? 0) })
const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null)

export async function storeStatus(q: Queryable, connected: { play: boolean; app_store: boolean }): Promise<StoreStatus[]> {
  const rows = await q.query<{ store: 'play' | 'app_store'; synced_at: Date; ok: boolean; rows: number; error: string | null }>('SELECT * FROM store_sync')
  return (['play', 'app_store'] as const).map((store) => {
    const r = rows.find((x) => x.store === store)
    return {
      store,
      connected: connected[store],
      lastSync: r ? { at: new Date(r.synced_at).toISOString(), ok: r.ok, rows: r.rows, ...(r.error ? { error: r.error } : {}) } : null,
    }
  })
}

export async function appAnalytics(ctx: Ctx, days: number, app: AppKind | null, connected: { play: boolean; app_store: boolean }): Promise<AppAnalytics> {
  const q = ctx.db
  // $1 days, $2 app (null = all). Current period: the last `days` days including today; previous: the `days` before.
  const P = [days, app]
  const appIs = (col: string, n = 2) => `($${n}::text IS NULL OR ${col} = $${n})`
  const inCur = (d: string) => `${d} > ${TODAY} - $1::int`
  const inPrev = (d: string) => `${d} > ${TODAY} - 2 * $1::int AND ${d} <= ${TODAY} - $1::int`

  // ----- downloads -----
  const stores = await storeStatus(q, connected)
  const anyStoreRows = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM store_daily WHERE ${appIs('app', 1)}`, [app]))[0].n > 0
  let downloads: AppAnalytics['downloads']
  if (anyStoreRows) {
    const perStore = await q.query<{ store: string; cur: number; prev: number }>(
      `SELECT store, sum(downloads) FILTER (WHERE ${inCur('day')})::int AS cur, sum(downloads) FILTER (WHERE ${inPrev('day')})::int AS prev
       FROM store_daily WHERE ${appIs('app')} GROUP BY store`,
      P,
    )
    const perDay = await q.query<{ day: string; play: number; app_store: number }>(
      `SELECT day::text, sum(downloads) FILTER (WHERE store = 'play')::int AS play, sum(downloads) FILTER (WHERE store = 'app_store')::int AS app_store
       FROM store_daily WHERE ${appIs('app')} AND ${inCur('day')} GROUP BY day ORDER BY day`,
      P,
    )
    const of = (s: string) => perStore.find((r) => r.store === s)
    const play = pair(of('play')?.cur, of('play')?.prev)
    const appStore = pair(of('app_store')?.cur, of('app_store')?.prev)
    downloads = {
      source: 'store',
      total: { current: play.current + appStore.current, previous: play.previous + appStore.previous },
      play,
      appStore,
      perDay: perDay.map((r) => ({ day: r.day, play: r.play ?? 0, appStore: r.app_store ?? 0 })),
      stores,
    }
  } else {
    // First opens per platform stand in for downloads until a store is connected.
    const per = await q.query<{ platform: string; cur: number; prev: number }>(
      `WITH firsts AS (SELECT install_id, min(day) AS day, min(platform) AS platform FROM app_events WHERE type = 'launch' AND ${appIs('app')} GROUP BY install_id)
       SELECT platform, count(*) FILTER (WHERE ${inCur('day')})::int AS cur, count(*) FILTER (WHERE ${inPrev('day')})::int AS prev FROM firsts GROUP BY platform`,
      P,
    )
    const perDay = await q.query<{ day: string; android: number; ios: number }>(
      `WITH firsts AS (SELECT install_id, min(day) AS day, min(platform) AS platform FROM app_events WHERE type = 'launch' AND ${appIs('app')} GROUP BY install_id)
       SELECT day::text, count(*) FILTER (WHERE platform = 'android')::int AS android, count(*) FILTER (WHERE platform = 'ios')::int AS ios
       FROM firsts WHERE ${inCur('day')} GROUP BY day ORDER BY day`,
      P,
    )
    const of = (s: string) => per.find((r) => r.platform === s)
    const play = pair(of('android')?.cur, of('android')?.prev)
    const appStore = pair(of('ios')?.cur, of('ios')?.prev)
    downloads = {
      source: 'first_opens',
      total: { current: play.current + appStore.current, previous: play.previous + appStore.previous },
      play,
      appStore,
      perDay: perDay.map((r) => ({ day: r.day, play: r.android, appStore: r.ios })),
      stores,
    }
  }

  // ----- installs -----
  const [firsts] = await q.query<{ cur: number; prev: number; android: number; ios: number }>(
    `WITH firsts AS (SELECT install_id, min(day) AS day, min(platform) AS platform FROM app_events WHERE type = 'launch' AND ${appIs('app')} GROUP BY install_id)
     SELECT count(*) FILTER (WHERE ${inCur('day')})::int AS cur, count(*) FILTER (WHERE ${inPrev('day')})::int AS prev,
       count(*) FILTER (WHERE platform = 'android')::int AS android, count(*) FILTER (WHERE platform = 'ios')::int AS ios FROM firsts`,
    P,
  )
  const [setups] = await q.query<{ cur: number; prev: number }>(
    `SELECT count(*) FILTER (WHERE ${inCur(DAY('bound_at'))})::int AS cur, count(*) FILTER (WHERE ${inPrev(DAY('bound_at'))})::int AS prev
     FROM bound_devices WHERE ${appIs('app')}`,
    P,
  )
  const versions = await q.query<{ version: string; installs: number }>(
    `SELECT app_version AS version, count(DISTINCT install_id)::int AS installs FROM app_events
     WHERE ${appIs('app')} AND ${inCur('day')} GROUP BY app_version ORDER BY installs DESC, version DESC LIMIT 8`,
    P,
  )

  // ----- usage -----
  const [active] = await q.query<{ dau: number; wau: number; mau: number }>(
    `SELECT count(DISTINCT user_id) FILTER (WHERE day = ${TODAY})::int AS dau,
       count(DISTINCT user_id) FILTER (WHERE day > ${TODAY} - 7)::int AS wau,
       count(DISTINCT user_id) FILTER (WHERE day > ${TODAY} - 30)::int AS mau
     FROM app_activity_daily WHERE ${appIs('app', 1)} AND day > ${TODAY} - 30`,
    [app],
  )
  const usagePerDay = await q.query<{ day: string; active: number; new_people: number }>(
    `WITH firsts AS (SELECT user_id, min(day) AS first FROM app_activity_daily WHERE ${appIs('app')} GROUP BY user_id)
     SELECT a.day::text, count(DISTINCT a.user_id)::int AS active, count(DISTINCT a.user_id) FILTER (WHERE f.first = a.day)::int AS new_people
     FROM app_activity_daily a JOIN firsts f ON f.user_id = a.user_id
     WHERE ${appIs('a.app')} AND ${inCur('a.day')} GROUP BY a.day ORDER BY a.day`,
    P,
  )
  const retention: AppAnalytics['usage']['retention'] = []
  for (const after of [1, 7, 30] as const) {
    const [r] = await q.query<{ cohort: number; back: number }>(
      `WITH firsts AS (SELECT user_id, min(day) AS first FROM app_activity_daily WHERE ${appIs('app', 1)} GROUP BY user_id)
       SELECT count(*)::int AS cohort,
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM app_activity_daily a WHERE a.user_id = f.user_id AND ${appIs('a.app', 1)} AND a.day = f.first + $2::int))::int AS back
       FROM firsts f WHERE f.first <= ${TODAY} - $2::int AND f.first > ${TODAY} - $2::int - 90`,
      [app, after],
    )
    retention.push({ after, cohort: r.cohort, rate: ratio(r.back, r.cohort) })
  }
  const screens = await q.query<{ name: string; views: number; people: number }>(
    `SELECT name, count(*)::int AS views, count(DISTINCT install_id)::int AS people FROM app_events
     WHERE type = 'screen' AND ${appIs('app')} AND ${inCur('day')} GROUP BY name ORDER BY views DESC, name LIMIT 15`,
    P,
  )
  const firstParts = await q.query<{ part: string; opens: number; people: number }>(
    `SELECT split_part(name, '/', 2) AS part, count(*)::int AS opens, count(DISTINCT install_id)::int AS people FROM app_events
     WHERE type = 'screen' AND ${appIs('app')} AND ${inCur('day')} GROUP BY 1`,
    P,
  )
  const byMini = new Map<string, { key: string; name: string; people: number; opens: number }>()
  for (const r of firstParts) {
    const name = MINI_APPS[r.part]
    if (!name) continue
    const m = byMini.get(name) ?? { key: r.part, name, people: 0, opens: 0 }
    m.people += r.people
    m.opens += r.opens
    byMini.set(name, m)
  }

  // ----- sign-ins -----
  const [signs] = await q.query<{ ok: number; ok_prev: number; bad: number; bad_prev: number; locked: number; locked_prev: number }>(
    `SELECT count(*) FILTER (WHERE kind = 'login' AND ${inCur(DAY('created_at'))})::int AS ok,
       count(*) FILTER (WHERE kind = 'login' AND ${inPrev(DAY('created_at'))})::int AS ok_prev,
       count(*) FILTER (WHERE kind IN ('login_failed', 'pin_wrong') AND ${inCur(DAY('created_at'))})::int AS bad,
       count(*) FILTER (WHERE kind IN ('login_failed', 'pin_wrong') AND ${inPrev(DAY('created_at'))})::int AS bad_prev,
       count(*) FILTER (WHERE kind = 'pin_locked' AND ${inCur(DAY('created_at'))})::int AS locked,
       count(*) FILTER (WHERE kind = 'pin_locked' AND ${inPrev(DAY('created_at'))})::int AS locked_prev
     FROM auth_events WHERE user_id IS NOT NULL AND ${appIs('app')} AND created_at > now() - make_interval(days => 2 * $1::int + 1)`,
    P,
  )
  const signPerDay = await q.query<{ day: string; sign_ins: number; failed: number }>(
    `SELECT ${DAY('created_at')}::text AS day, count(*) FILTER (WHERE kind = 'login')::int AS sign_ins,
       count(*) FILTER (WHERE kind IN ('login_failed', 'pin_wrong'))::int AS failed
     FROM auth_events WHERE user_id IS NOT NULL AND ${appIs('app')} AND ${inCur(DAY('created_at'))} GROUP BY 1 ORDER BY 1`,
    P,
  )
  const setupPerDay = await q.query<{ day: string; n: number }>(
    `SELECT ${DAY('bound_at')}::text AS day, count(*)::int AS n FROM bound_devices WHERE ${appIs('app')} AND ${inCur(DAY('bound_at'))} GROUP BY 1`,
    P,
  )
  const signDays = new Map<string, { day: string; signIns: number; failed: number; phoneSetups: number }>()
  for (const r of signPerDay) signDays.set(r.day, { day: r.day, signIns: r.sign_ins, failed: r.failed, phoneSetups: 0 })
  for (const r of setupPerDay) signDays.set(r.day, { ...(signDays.get(r.day) ?? { day: r.day, signIns: 0, failed: 0, phoneSetups: 0 }), phoneSetups: r.n })

  // ----- app performance -----
  const [people] = await q.query<{ installs: number; with_errors: number }>(
    `SELECT count(DISTINCT install_id)::int AS installs, count(DISTINCT install_id) FILTER (WHERE type = 'error')::int AS with_errors
     FROM app_events WHERE ${appIs('app')} AND ${inCur('day')}`,
    P,
  )
  const [launch] = await q.query<{ p50: number | null; p95: number | null }>(
    `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY value_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY value_ms) AS p95
     FROM app_events WHERE type = 'launch' AND value_ms IS NOT NULL AND ${appIs('app')} AND ${inCur('day')}`,
    P,
  )
  const errors = await q.query<{ name: string; count: number; people: number }>(
    `SELECT name, count(*)::int AS count, count(DISTINCT install_id)::int AS people FROM app_events
     WHERE type = 'error' AND ${appIs('app')} AND ${inCur('day')} GROUP BY name ORDER BY count DESC LIMIT 10`,
    P,
  )
  // The server side of every app request (all apps together).
  const [api] = await q.query<{ requests: number; errors: number; total_ms: number }>(
    `SELECT COALESCE(sum(requests), 0)::int AS requests, COALESCE(sum(server_errors), 0)::int AS errors, COALESCE(sum(total_ms), 0) AS total_ms
     FROM api_metrics WHERE area <> 'portal' AND ${inCur(DAY('hour'))}`,
    [days],
  )

  return {
    days,
    app,
    downloads,
    installs: { firstOpens: pair(firsts.cur, firsts.prev), phoneSetups: pair(setups.cur, setups.prev), android: firsts.android, ios: firsts.ios, versions },
    usage: {
      dau: active.dau,
      wau: active.wau,
      mau: active.mau,
      stickiness: ratio(active.dau, active.mau),
      perDay: usagePerDay.map((r) => ({ day: r.day, active: r.active, newPeople: r.new_people })),
      retention,
      screens,
      miniApps: [...byMini.values()].sort((a, b) => b.people - a.people || b.opens - a.opens),
    },
    signIns: {
      total: pair(signs.ok, signs.ok_prev),
      failed: pair(signs.bad, signs.bad_prev),
      pinLocked: pair(signs.locked, signs.locked_prev),
      phoneSetups: pair(setups.cur, setups.prev),
      successRate: ratio(signs.ok, signs.ok + signs.bad),
      perDay: [...signDays.values()].sort((a, b) => a.day.localeCompare(b.day)),
    },
    performance: {
      errorFreeUsers: people.installs ? ratio(people.installs - people.with_errors, people.installs) : null,
      launchMs: launch.p50 != null && launch.p95 != null ? { p50: Math.round(launch.p50), p95: Math.round(launch.p95) } : null,
      errors,
      api: { requests: api.requests, errorRate: ratio(api.errors, api.requests), avgMs: api.requests ? Math.round(Number(api.total_ms) / api.requests) : null },
    },
  }
}
