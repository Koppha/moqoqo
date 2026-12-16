// Download numbers from the app stores, per app and day. Both need keys ETL creates (set in server/.env); until then
// the store isn't connected and App analytics shows first opens instead. To verify against the real accounts.
//
// Google Play: Play Console writes monthly installs reports to its Cloud Storage bucket:
//   gs://<bucket>/stats/installs/installs_<package>_<YYYYMM>_overview.csv  (UTF-16 CSV; one row per day)
//   read with a Google Cloud service account (JSON key) that has access to the Play Console's reports.
//   Downloads = "Daily User Installs"; uninstalls = "Daily User Uninstalls".
// App Store Connect: the Sales and Trends API (GET /v1/salesReports, daily SALES SUMMARY, gzipped TSV), with an API key
//   (key id, issuer id, .p8 private key) and the vendor number. Downloads = units of first-time downloads
//   (product types 1, 1F, 1T, F1), matched to our apps by Apple ID.
import { createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import type { AppKind } from '../../../shared/api'

export interface StoreDay { app: AppKind; day: string; downloads: number; uninstalls: number | null }

export interface StoreSource {
  readonly store: 'play' | 'app_store'
  /** Daily numbers for each app from `from` to `to` (YYYY-MM-DD, inclusive). Days the store has no report for are left out. */
  days(from: string, to: string): Promise<StoreDay[]>
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

// ---------- CSV / TSV ----------

/** Splits a CSV line (Play's reports quote fields that contain commas). */
function csvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') (cur += '"'), i++
      else if (c === '"') quoted = false
      else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',') (out.push(cur), (cur = ''))
    else cur += c
  }
  out.push(cur)
  return out.map((x) => x.trim())
}

/** Play's installs overview CSV (any encoding we get: UTF-16 with BOM, or UTF-8) → days. */
export function parsePlayInstalls(file: Buffer, app: AppKind): StoreDay[] {
  const text = file[0] === 0xff && file[1] === 0xfe ? file.subarray(2).toString('utf16le') : file.toString('utf8').replace(/^﻿/, '')
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return []
  const head = csvLine(lines[0]).map((h) => h.toLowerCase())
  const col = (...names: string[]) => names.map((n) => head.indexOf(n)).find((i) => i >= 0) ?? -1
  const date = col('date')
  const installs = col('daily user installs', 'install events')
  const uninstalls = col('daily user uninstalls', 'uninstall events')
  if (date < 0 || installs < 0) throw new Error('Play installs report: no Date or Daily User Installs column')
  return lines.slice(1).flatMap((l) => {
    const f = csvLine(l)
    const day = f[date]
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return []
    const n = (i: number) => (i >= 0 && f[i] !== '' && Number.isFinite(Number(f[i])) ? Number(f[i]) : null)
    return [{ app, day, downloads: n(installs) ?? 0, uninstalls: n(uninstalls) }]
  })
}

const FIRST_DOWNLOAD = new Set(['1', '1F', '1T', 'F1'])

/** One day's App Store sales summary (TSV) → downloads per app, by Apple ID. */
export function parseAppStoreSales(tsv: string, day: string, appleIds: Partial<Record<AppKind, string>>): StoreDay[] {
  const lines = tsv.split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return []
  const head = lines[0].split('\t').map((h) => h.trim().toLowerCase())
  const appleId = head.indexOf('apple identifier')
  const type = head.indexOf('product type identifier')
  const units = head.indexOf('units')
  if (appleId < 0 || type < 0 || units < 0) throw new Error('App Store sales report: missing Apple Identifier, Product Type Identifier or Units')
  const byApp = new Map<AppKind, number>()
  for (const l of lines.slice(1)) {
    const f = l.split('\t').map((x) => x.trim())
    if (!FIRST_DOWNLOAD.has(f[type])) continue
    const app = (Object.entries(appleIds) as [AppKind, string][]).find(([, id]) => id === f[appleId])?.[0]
    if (!app) continue
    byApp.set(app, (byApp.get(app) ?? 0) + Math.max(0, Number(f[units]) || 0))
  }
  return [...byApp.entries()].map(([app, downloads]) => ({ app, day, downloads, uninstalls: null }))
}

// ---------- Google Play ----------

export interface PlayConfig {
  /** Path to the service account's JSON key file. */
  keyFile: string
  /** Play Console's reports bucket, e.g. pubsite_prod_rev_01234567890987654321. */
  bucket: string
  packages: Partial<Record<AppKind, string>>
}

export class GooglePlayStats implements StoreSource {
  readonly store = 'play' as const
  private token: { value: string; until: number } | null = null
  constructor(private readonly cfg: PlayConfig, private readonly fetchFn: typeof fetch = fetch) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > Date.now() + 60_000) return this.token.value
    const key = JSON.parse(readFileSync(this.cfg.keyFile, 'utf8')) as { client_email: string; private_key: string; token_uri?: string }
    const now = Math.floor(Date.now() / 1000)
    const tokenUri = key.token_uri ?? 'https://oauth2.googleapis.com/token'
    const claims = { iss: key.client_email, scope: 'https://www.googleapis.com/auth/devstorage.read_only', aud: tokenUri, iat: now, exp: now + 3600 }
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`
    const signature = createSign('RSA-SHA256').update(unsigned).sign(key.private_key)
    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(signature)}` }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`Google sign-in: HTTP ${res.status}`)
    const body = (await res.json()) as { access_token: string; expires_in: number }
    this.token = { value: body.access_token, until: Date.now() + body.expires_in * 1000 }
    return body.access_token
  }

  async days(from: string, to: string): Promise<StoreDay[]> {
    const months = new Set<string>()
    for (let d = new Date(`${from.slice(0, 7)}-01T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) {
      months.add(d.toISOString().slice(0, 7).replace('-', ''))
    }
    const token = await this.accessToken()
    const out: StoreDay[] = []
    for (const [app, pkg] of Object.entries(this.cfg.packages) as [AppKind, string][]) {
      for (const month of months) {
        const object = `stats/installs/installs_${pkg}_${month}_overview.csv`
        const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(this.cfg.bucket)}/o/${encodeURIComponent(object)}?alt=media`
        const res = await this.fetchFn(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
        if (res.status === 404) continue // no report yet (new app, or the month hasn't started)
        if (!res.ok) throw new Error(`Play report ${object}: HTTP ${res.status}`)
        out.push(...parsePlayInstalls(Buffer.from(await res.arrayBuffer()), app).filter((r) => r.day >= from && r.day <= to))
      }
    }
    return out
  }
}

// ---------- App Store Connect ----------

export interface AppStoreConfig {
  keyId: string
  issuerId: string
  /** Path to the .p8 private key. */
  keyFile: string
  vendorNumber: string
  /** Our apps by Apple ID (the number in the App Store link). */
  appleIds: Partial<Record<AppKind, string>>
}

export class AppStoreStats implements StoreSource {
  readonly store = 'app_store' as const
  constructor(private readonly cfg: AppStoreConfig, private readonly fetchFn: typeof fetch = fetch) {}

  private jwt(): string {
    const now = Math.floor(Date.now() / 1000)
    const unsigned = `${b64url(JSON.stringify({ alg: 'ES256', kid: this.cfg.keyId, typ: 'JWT' }))}.${b64url(
      JSON.stringify({ iss: this.cfg.issuerId, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }),
    )}`
    const signature = createSign('SHA256').update(unsigned).sign({ key: readFileSync(this.cfg.keyFile, 'utf8'), dsaEncoding: 'ieee-p1363' })
    return `${unsigned}.${b64url(signature)}`
  }

  async days(from: string, to: string): Promise<StoreDay[]> {
    const token = this.jwt()
    const out: StoreDay[] = []
    for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
      const day = d.toISOString().slice(0, 10)
      const params = new URLSearchParams({
        'filter[frequency]': 'DAILY', 'filter[reportDate]': day, 'filter[reportSubType]': 'SUMMARY', 'filter[reportType]': 'SALES',
        'filter[vendorNumber]': this.cfg.vendorNumber,
      })
      const res = await this.fetchFn(`https://api.appstoreconnect.apple.com/v1/salesReports?${params}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/a-gzip' },
        signal: AbortSignal.timeout(30_000),
      })
      if (res.status === 404) continue // no report for that day (not ready yet, or nothing sold)
      if (!res.ok) throw new Error(`App Store sales report ${day}: HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      const tsv = (buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString('utf8')
      out.push(...parseAppStoreSales(tsv, day, this.cfg.appleIds))
    }
    return out
  }
}
