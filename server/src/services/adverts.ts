// Adverts: picture banners from advertisers (portal › Adverts), with views, hits and unique hits counted.
// A hit is a tap in the app or an open of the advert's share link (/go/<code>). Unique hits count each person (app)
// or each browser (link: a keyed hash of address + browser, so no address is kept) once.
import { createHmac, randomBytes, randomInt } from 'node:crypto'
import { z } from 'zod'
import {
  ADVERT_PLACEMENTS, OFFER_TARGETS, type Advert, type AdvertBody, type AdvertDay, type AdvertPlacement, type AdvertReport, type AdvertStats,
  type AdvertWithStats, type AppAdvert, type Audience,
} from '../../../shared/api'
import type { Queryable } from '../db/index'
import { notFound, validation } from '../errors'
import { newId } from '../lib/crypto'
import { iso, isoOrNull } from '../lib/time'
import { inAudience } from './home'
import { getSetting, setSetting } from './maintenance'
import type { UserRow } from './users'

interface AdvertRow {
  id: string; code: string; name: string; advertiser: string; image: string; alt: string; target: string | null; placements: AdvertPlacement[]
  audience: Audience; starts_at: Date; ends_at: Date | null; sort: number; enabled: boolean
}
const toAdvert = (r: AdvertRow): Advert => ({
  id: r.id, code: r.code, name: r.name, advertiser: r.advertiser, image: r.image, alt: r.alt, target: (r.target as Advert['target']) ?? null,
  placements: r.placements, audience: r.audience, startsAt: iso(r.starts_at), endsAt: isoOrNull(r.ends_at), sort: r.sort, enabled: r.enabled,
})
const toApp = (r: AdvertRow): AppAdvert => ({ id: r.id, advertiser: r.advertiser, image: r.image, alt: r.alt || r.advertiser, target: (r.target as Advert['target']) ?? null })

const LIVE = `enabled AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())`

// ---------- app ----------

export async function advertsFor(q: Queryable, u: UserRow, placement: AdvertPlacement): Promise<AppAdvert[]> {
  const rows = await q.query<AdvertRow>(
    `SELECT * FROM adverts WHERE ${LIVE} AND placements @> jsonb_build_array($1::text) ORDER BY sort, created_at DESC LIMIT 40`,
    [placement],
  )
  return rows.filter((r) => inAudience(r.audience, u)).slice(0, 10).map(toApp)
}

/** One advert, for the app opening a share link. Ended or switched-off adverts are not found. */
export async function appAdvert(q: Queryable, id: string): Promise<AppAdvert> {
  const [r] = await q.query<AdvertRow>(`SELECT * FROM adverts WHERE id = $1 AND ${LIVE}`, [id])
  if (!r) throw notFound('This advert has ended')
  return toApp(r)
}

/** Views and taps reported by the app; unknown or ended adverts are ignored. */
export async function recordAppEvents(q: Queryable, userId: string, events: { id: string; kind: 'view' | 'tap' }[]): Promise<void> {
  if (!events.length) return
  const ids = [...new Set(events.map((e) => e.id))]
  const live = new Set((await q.query<{ id: string }>(`SELECT id FROM adverts WHERE id = ANY($1::text[]) AND ${LIVE}`, [ids])).map((r) => r.id))
  for (const e of events) {
    if (live.has(e.id)) await q.query(`INSERT INTO advert_events (advert_id, kind, visitor) VALUES ($1, $2, $3)`, [e.id, e.kind, `u:${userId}`])
  }
}

// ---------- share links ----------

/** Link previews (WhatsApp, Facebook, …) and crawlers fetch links without a person: not hits. */
const BOT = /bot|crawl|spider|preview|facebookexternalhit|whatsapp|telegram|slack|discord|skype|curl|wget|python|headless/i
export const isBot = (userAgent: string | undefined) => !userAgent || BOT.test(userAgent)

let saltCache: string | null = null
async function salt(q: Queryable): Promise<string> {
  if (saltCache) return saltCache
  let s = await getSetting<string>(q, 'advert_salt')
  if (!s) {
    s = randomBytes(24).toString('base64url')
    await setSetting(q, 'advert_salt', s)
  }
  return (saltCache = s)
}

/** Records a share link open (unless it's a bot) and returns the advert, or null when the link is unknown or ended. */
export async function openLink(q: Queryable, code: string, who: { ip: string; userAgent: string | undefined }): Promise<Advert | null> {
  const [r] = await q.query<AdvertRow>(`SELECT * FROM adverts WHERE code = $1 AND ${LIVE}`, [code])
  if (!r) return null
  if (!isBot(who.userAgent)) {
    const visitor = 'v:' + createHmac('sha256', await salt(q)).update(`${who.ip}|${who.userAgent ?? ''}`).digest('base64url').slice(0, 22)
    await q.query(`INSERT INTO advert_events (advert_id, kind, visitor) VALUES ($1, 'link', $2)`, [r.id, visitor])
  }
  return toAdvert(r)
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** The page a share link shows when it doesn't go straight to a web page: the banner and "Open in the app". */
export function linkPage(a: Advert | null): string {
  const body = a
    ? `<img src="${esc(a.image)}" alt="${esc(a.alt || a.advertiser)}"><p class="by">${esc(a.advertiser)}</p>
       <a class="btn" href="moqoqo://ad/${encodeURIComponent(a.id)}">Open in EcoCash Super App</a>
       <p class="muted">Don't have the app? Get EcoCash Super App from Google Play or the App Store.</p>`
    : `<h1>This advert has ended</h1><p class="muted">Open EcoCash Super App to see what's on now.</p>`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${a ? esc(a.advertiser) : 'EcoCash Super App'}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;background:#f4f6fb;color:#1c1f2a;display:grid;place-items:center;min-height:100vh}
main{max-width:520px;padding:24px;text-align:center}img{width:100%;border-radius:16px;display:block}.by{font-weight:700;margin:14px 0}
.btn{display:inline-block;background:#233c96;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:12px}.muted{color:#6b7080;font-size:14px}</style>
</head><body><main>${body}</main></body></html>`
}

// ---------- portal ----------

export const zAdvert = z.object({
  name: z.string().trim().min(1).max(80),
  advertiser: z.string().trim().min(1).max(80),
  image: z.string().regex(/^\/v1\/assets\/[\w-]+$/, 'Upload a banner picture'),
  alt: z.string().trim().max(160),
  target: z.string().max(300).nullable().refine(
    (t) => t === null || (OFFER_TARGETS as readonly string[]).includes(t) || /^service:[\w-]+$/.test(t) || /^url:https:\/\/\S+$/.test(t),
    'Link: a screen, a service or a web page starting https://',
  ),
  placements: z.array(z.enum(ADVERT_PLACEMENTS as [AdvertPlacement, ...AdvertPlacement[]])).min(1, 'Pick at least one place').max(3),
  audience: z.enum(['all', 'customers', 'business', 'tier1', 'tier2']),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }).nullable(),
  sort: z.number().int().min(0).max(10_000),
  enabled: z.boolean(),
})

const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'
const newCode = () => Array.from({ length: 7 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('')

export async function saveAdvert(q: Queryable, id: string | null, b: AdvertBody): Promise<Advert> {
  if (b.endsAt && new Date(b.endsAt) <= new Date(b.startsAt)) throw validation('The end must be after the start')
  const placements = [...new Set(b.placements)]
  const v = [b.name, b.advertiser, b.image, b.alt, b.target, JSON.stringify(placements), b.audience, b.startsAt, b.endsAt, b.sort, b.enabled]
  const [r] = id
    ? await q.query<AdvertRow>(
        `UPDATE adverts SET name=$2, advertiser=$3, image=$4, alt=$5, target=$6, placements=$7::jsonb, audience=$8, starts_at=$9, ends_at=$10, sort=$11, enabled=$12
         WHERE id=$1 RETURNING *`,
        [id, ...v],
      )
    : await q.query<AdvertRow>(
        `INSERT INTO adverts (id, code, name, advertiser, image, alt, target, placements, audience, starts_at, ends_at, sort, enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13) RETURNING *`,
        [`ad-${newId().slice(0, 8)}`, newCode(), ...v],
      )
  if (!r) throw notFound('Advert not found')
  return toAdvert(r)
}

const STATS_SQL = `
  count(*) FILTER (WHERE kind = 'view')::int AS views,
  count(DISTINCT visitor) FILTER (WHERE kind = 'view')::int AS unique_views,
  count(*) FILTER (WHERE kind IN ('tap', 'link'))::int AS hits,
  count(DISTINCT visitor) FILTER (WHERE kind IN ('tap', 'link'))::int AS unique_hits,
  count(*) FILTER (WHERE kind = 'tap')::int AS app_hits,
  count(*) FILTER (WHERE kind = 'link')::int AS link_hits`
interface StatsRow { views: number; unique_views: number; hits: number; unique_hits: number; app_hits: number; link_hits: number }
const toStats = (r: StatsRow | undefined): AdvertStats => ({
  views: r?.views ?? 0, uniqueViews: r?.unique_views ?? 0, hits: r?.hits ?? 0, uniqueHits: r?.unique_hits ?? 0, appHits: r?.app_hits ?? 0, linkHits: r?.link_hits ?? 0,
})

export async function listAdverts(q: Queryable): Promise<AdvertWithStats[]> {
  const rows = await q.query<AdvertRow>('SELECT * FROM adverts ORDER BY enabled DESC, sort, created_at DESC')
  const stats = await q.query<StatsRow & { advert_id: string }>(`SELECT advert_id, ${STATS_SQL} FROM advert_events GROUP BY advert_id`)
  const by = new Map(stats.map((s) => [s.advert_id, s]))
  return rows.map((r) => ({ ...toAdvert(r), stats: toStats(by.get(r.id)) }))
}

const LESOTHO_DAY = `((at AT TIME ZONE 'UTC') + interval '2 hours')::date`

/** Totals since the start, and day by day (Lesotho time) for the last `days` days. */
export async function advertReport(q: Queryable, id: string, days: number): Promise<AdvertReport> {
  const [r] = await q.query<AdvertRow>('SELECT * FROM adverts WHERE id = $1', [id])
  if (!r) throw notFound('Advert not found')
  const [total] = await q.query<StatsRow>(`SELECT ${STATS_SQL} FROM advert_events WHERE advert_id = $1`, [id])
  const rows = await q.query<StatsRow & { day: string }>(
    `SELECT to_char(${LESOTHO_DAY}, 'YYYY-MM-DD') AS day, ${STATS_SQL} FROM advert_events
     WHERE advert_id = $1 AND at > now() - make_interval(days => $2::int) GROUP BY 1`,
    [id, days],
  )
  const byDay = new Map(rows.map((x) => [x.day, x]))
  const out: AdvertDay[] = []
  const today = new Date(Date.now() + 2 * 3600_000)
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(today.getTime() - i * 86400_000).toISOString().slice(0, 10)
    out.push({ day, ...toStats(byDay.get(day)) })
  }
  return { advert: toAdvert(r), totals: toStats(total), days: out }
}
