// Partner logos (from each company's website or Wikimedia Commons) for billers and wallets that only had an icon:
// LEC (its chat and Pay bill), M-Pesa and C-Pay (Send money). Uploaded once on start-up into the assets table and set
// where there is no picture yet; staff change or remove them in the portal (Services, Pay bill), and a removed logo
// isn't put back (each is applied once, remembered in app_settings 'partner_logos').
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { uploadAsset } from '../services/branding'
import { getSetting, setSetting } from '../services/maintenance'
import type { Queryable } from './index'

interface Logo {
  key: string
  file: string
  /** Services (by id) whose picture it becomes. */
  services?: string[]
  /** Pay bill categories (by id). */
  categories?: string[]
  /** Biller accounts (users.biller): their chat picture. */
  billers?: string[]
}

const LOGOS: Logo[] = [
  { key: 'lec', file: 'lec.png', services: ['bill-lec-postpaid'], categories: ['lec'], billers: ['lec'] },
  { key: 'mpesa', file: 'mpesa.png', services: ['svc-mpesa'] },
  { key: 'cpay', file: 'cpay.png', services: ['svc-cpay'] },
]

/** server/assets/logos, from src/db or dist/db. */
function logosDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++) {
    const here = join(dir, 'assets', 'logos')
    if (existsSync(here)) return here
    dir = dirname(dir)
  }
  return null
}

export async function ensurePartnerLogos(q: Queryable): Promise<string[]> {
  const dir = logosDir()
  if (!dir) return []
  const done = new Set((await getSetting<string[]>(q, 'partner_logos')) ?? [])
  const applied: string[] = []
  for (const logo of LOGOS) {
    if (done.has(logo.key)) continue
    const path = join(dir, logo.file)
    if (!existsSync(path)) continue
    const asset = await uploadAsset(q, 'system:partner-logos', { kind: 'service_icon', contentType: 'image/png', base64: readFileSync(path).toString('base64') })
    for (const id of logo.services ?? []) await q.query('UPDATE services SET image = $2 WHERE id = $1 AND image IS NULL', [id, asset.path])
    for (const id of logo.categories ?? []) await q.query('UPDATE bill_categories SET image = $2 WHERE id = $1 AND image IS NULL', [id, asset.path])
    for (const key of logo.billers ?? []) await q.query(`UPDATE users SET photo_id = $2 WHERE kind = 'system' AND biller = $1 AND photo_id IS NULL`, [key, asset.id])
    done.add(logo.key)
    applied.push(logo.key)
  }
  if (applied.length) await setSetting(q, 'partner_logos', [...done])
  return applied
}
