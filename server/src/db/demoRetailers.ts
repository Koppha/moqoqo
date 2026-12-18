import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Queryable } from './index'
import { hashSecret, newId } from '../lib/crypto'
import { SEED_PIN } from './seed'
import { uploadAsset } from '../services/branding'
import { getSetting, setSetting } from '../services/maintenance'
import { getMarketSettings, setMarketSettings } from '../services/marketplace'

/**
 * DEMO marketplace sellers: the Econet Shop (ETL's official shop: phones, routers, SIMs) and Shoprite, Checkers and
 * Pick n Pay as EcoCash merchants with grocery and household listings
 * (collect in store or delivery). Names are the retailers' trademarks: ETL must agree their use with each retailer, and
 * onboard their real merchant accounts, before this goes live. Products, prices, numbers and addresses are DEMO values,
 * not the stores' price lists. Runs only when the real demo server starts (index.ts with seeding on), never in tests;
 * each store is added once (by its number) and is left alone after that, so the retailer can edit its own listings.
 */
type Item = { title: string; description: string; price: number; stock: number; category?: 'groceries' | 'home' | 'electronics' }

interface Retailer {
  msisdn: string
  code: string
  owner: string
  business: string
  pickup: string
  deliveryFee: number
  items: Item[]
  /** ETL's own shop: listed as an official shop (marketplace settings officialMerchantIds), shown first with a badge. */
  official?: boolean
}

const RETAILERS: Retailer[] = [
  {
    msisdn: '+26662888050', code: '4000', owner: 'Econet Telecom Lesotho', business: 'Econet Shop', official: true,
    pickup: 'Econet Shop, Kingsway, Maseru (demo)', deliveryFee: 25,
    items: [
      // From ecomart.co.ls (Econet's online store): names, prices and specs as listed there; photos from those pages.
      { title: 'Econet Prime', description: '6.6" HD+ screen, 2 GB RAM, 64 GB storage, dual SIM, 4G LTE. 13 MP AI dual rear camera, 8 MP selfie. 4,000 mAh battery with USB-C charger. Fingerprint and face unlock', price: 1050, stock: 30, category: 'electronics' },
      { title: 'Xiaomi Redmi A5 64 GB', description: '6.88" 120 Hz screen, 3 GB RAM, 64 GB storage, 32 MP camera, 5,200 mAh battery', price: 1920, stock: 20, category: 'electronics' },
      { title: 'Samsung Galaxy A04s', description: '6.5" screen, 3 GB RAM, 32 GB storage, 50 MP triple camera, 5,000 mAh battery', price: 2840, stock: 12, category: 'electronics' },
      { title: 'Feature phone', description: 'Dual SIM, torch and FM radio, long battery life', price: 249, stock: 40, category: 'electronics' },
      { title: 'MiFi M026 4G pocket router', description: '4G LTE pocket Wi-Fi for up to 10 users, with LED display', price: 532, stock: 25, category: 'electronics' },
      { title: 'ZTE MF293N 4G LTE Wi-Fi router', description: '4G LTE Cat 4 home router: 300 Mbps 2.4 GHz Wi-Fi, Ethernet and phone ports, up to 32 users', price: 1580, stock: 15, category: 'electronics' },
      { title: 'Econet SIM starter pack', description: 'New SIM with EcoCash. Bring your ID to register it when you collect', price: 10, stock: 200, category: 'electronics' },
    ],
  },
  {
    msisdn: '+26662888051', code: '4001', owner: 'Shoprite Maseru (demo)', business: 'Shoprite Pioneer Mall (demo)',
    pickup: 'Shoprite, Pioneer Mall, Pioneer Road, Maseru (demo)', deliveryFee: 30,
    items: [
      { title: 'Maize meal 10 kg', description: 'Super maize meal', price: 109.99, stock: 80 },
      { title: 'White sugar 2.5 kg', description: '', price: 54.99, stock: 60 },
      { title: 'Sunflower oil 2 L', description: '', price: 79.99, stock: 45 },
      { title: 'Long-life milk 6 × 1 L', description: 'Full cream', price: 99.99, stock: 30 },
      { title: 'Brown bread 700 g', description: 'Baked in store daily', price: 17.99, stock: 40 },
      { title: 'Chicken portions 2 kg', description: 'Frozen mixed portions', price: 89.99, stock: 25 },
      { title: 'Washing powder 2 kg', description: 'Hand wash', price: 64.99, stock: 35, category: 'home' },
    ],
  },
  {
    msisdn: '+26662888052', code: '4002', owner: 'Checkers Maseru (demo)', business: 'Checkers Maseru Mall (demo)',
    pickup: 'Checkers, Maseru Mall, Maseru (demo)', deliveryFee: 35,
    items: [
      { title: 'Rice 2 kg', description: 'Long grain parboiled', price: 46.99, stock: 50 },
      { title: 'Eggs 30 pack', description: 'Large', price: 84.99, stock: 30 },
      { title: 'Fresh beef mince 1 kg', description: 'Lean', price: 119.99, stock: 20 },
      { title: 'Apples 1.5 kg bag', description: 'Fresh produce', price: 32.99, stock: 40 },
      { title: 'Instant coffee 200 g', description: '', price: 74.99, stock: 25 },
      { title: 'Cake flour 2.5 kg', description: '', price: 42.99, stock: 40 },
      { title: 'Dishwashing liquid 750 ml', description: '', price: 27.99, stock: 50, category: 'home' },
    ],
  },
  {
    msisdn: '+26662888053', code: '4003', owner: 'Pick n Pay Maseru (demo)', business: 'Pick n Pay Maseru (demo)',
    pickup: 'Pick n Pay, Kingsway, Maseru (demo)', deliveryFee: 30,
    items: [
      { title: 'Samp 5 kg', description: '', price: 59.99, stock: 40 },
      { title: 'Tea bags 102 pack', description: 'Rooibos', price: 49.99, stock: 35 },
      { title: 'Baked beans 410 g × 6', description: 'In tomato sauce', price: 69.99, stock: 30 },
      { title: 'Potatoes 7 kg', description: 'Fresh produce', price: 64.99, stock: 25 },
      { title: 'Peanut butter 800 g', description: 'Smooth', price: 52.99, stock: 30 },
      { title: 'Toilet paper 18 rolls', description: '2-ply', price: 99.99, stock: 30, category: 'home' },
      { title: 'Bath soap 4 × 150 g', description: '', price: 34.99, stock: 45, category: 'home' },
    ],
  },
]

/** Photo file (server/assets/market/<key>.jpg, see CREDITS.md there) for each demo listing, by title. */
const PHOTOS: Record<string, string> = {
  'Econet Prime': 'econet-prime', 'Xiaomi Redmi A5 64 GB': 'redmi-a5', 'Samsung Galaxy A04s': 'galaxy-a04s', 'MiFi M026 4G pocket router': 'mifi-m026',
  'ZTE MF293N 4G LTE Wi-Fi router': 'zte-mf293n', 'Econet SIM starter pack': 'sim', 'Feature phone': 'feature-phone',
  'Maize meal 10 kg': 'maize-meal', 'White sugar 2.5 kg': 'sugar', 'Sunflower oil 2 L': 'oil', 'Long-life milk 6 × 1 L': 'milk', 'Brown bread 700 g': 'bread',
  'Chicken portions 2 kg': 'chicken', 'Washing powder 2 kg': 'washing-powder',
  'Rice 2 kg': 'rice', 'Eggs 30 pack': 'eggs', 'Fresh beef mince 1 kg': 'mince', 'Apples 1.5 kg bag': 'apples', 'Instant coffee 200 g': 'coffee',
  'Cake flour 2.5 kg': 'flour', 'Dishwashing liquid 750 ml': 'dish-liquid',
  'Samp 5 kg': 'samp', 'Tea bags 102 pack': 'tea', 'Baked beans 410 g × 6': 'beans', 'Potatoes 7 kg': 'potatoes', 'Peanut butter 800 g': 'peanut-butter',
  'Toilet paper 18 rolls': 'toilet-paper', 'Bath soap 4 × 150 g': 'soap',
}

export async function ensureDemoRetailers(q: Queryable) {
  for (const r of RETAILERS) {
    const [has] = await q.query<{ id: string }>('SELECT id FROM users WHERE msisdn = $1 OR code = $2', [r.msisdn, r.code])
    if (has) {
      await addNewItems(q, r, has.id)
      continue
    }
    const id = await addRetailer(q, r)
    if (r.official) {
      const s = await getMarketSettings(q)
      if (!s.officialMerchantIds.includes(id)) await setMarketSettings(q, { ...s, officialMerchantIds: [...s.officialMerchantIds, id] })
    }
  }
  await econetInElectronics(q)
  await addPhotos(q)
}

/**
 * The Econet Shop sells in "Phones & electronics" (it was briefly in its own "Econet shop" category): move its demo
 * listings there, and drop that category from the saved settings once nothing is listed in it.
 */
async function econetInElectronics(q: Queryable) {
  await q.query(
    `UPDATE market_products SET category_id = 'electronics' WHERE category_id = 'etl' AND seller_id = (SELECT id FROM users WHERE msisdn = $1)`,
    [RETAILERS[0].msisdn],
  )
  const s = await getMarketSettings(q)
  if (!s.categories.some((c) => c.id === 'etl')) return
  const [used] = await q.query(`SELECT 1 FROM market_products WHERE category_id = 'etl' AND status <> 'removed' LIMIT 1`)
  if (!used) await setMarketSettings(q, { ...s, categories: s.categories.filter((c) => c.id !== 'etl') })
}

/** server/assets/market, from src/db or dist/db. */
function photosDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++) {
    const here = join(dir, 'assets', 'market')
    if (existsSync(here)) return here
    dir = dirname(dir)
  }
  return null
}

/** Gives each demo listing its photo once (remembered in app_settings 'market_demo_photos', so a removed photo stays removed). */
async function addPhotos(q: Queryable) {
  const dir = photosDir()
  if (!dir) return
  const done = new Set((await getSetting<string[]>(q, 'market_demo_photos')) ?? [])
  let changed = false
  for (const r of RETAILERS) {
    const rows = await q.query<{ id: string; title: string; photo_id: string | null }>(
      `SELECT p.id, p.title, p.photo_id FROM market_products p JOIN users u ON u.id = p.seller_id WHERE u.msisdn = $1`, [r.msisdn],
    )
    for (const p of rows) {
      const key = PHOTOS[p.title]
      if (!key || done.has(p.id) || p.photo_id) continue
      const file = join(dir, `${key}.jpg`)
      if (!existsSync(file)) continue
      // Each listing gets its own copy: a seller replacing its photo deletes the old asset.
      const asset = await uploadAsset(q, 'system:demo-market', { kind: 'product_photo', contentType: 'image/jpeg', base64: readFileSync(file).toString('base64') })
      await q.query('UPDATE market_products SET photo_id = $2 WHERE id = $1', [p.id, asset.id])
      done.add(p.id)
      changed = true
    }
  }
  if (changed) await setSetting(q, 'market_demo_photos', [...done])
}

/**
 * Items added to this list after the store was created (e.g. the Econet Prime) are listed once; each title is
 * remembered in app_settings 'market_demo_items', so an item the store removes isn't put back.
 */
async function addNewItems(q: Queryable, r: Retailer, sellerId: string) {
  const done = new Set((await getSetting<string[]>(q, 'market_demo_items')) ?? [])
  const listed = new Set((await q.query<{ title: string }>('SELECT title FROM market_products WHERE seller_id = $1', [sellerId])).map((p) => p.title))
  let changed = false
  for (const i of r.items) {
    const key = `${r.msisdn}:${i.title}`
    if (done.has(key)) continue
    const old = Object.entries(REPLACED).find(([, title]) => title === i.title)?.[0]
    if (!listed.has(i.title) && old && listed.has(old)) await replaceItem(q, sellerId, old, i)
    else if (!listed.has(i.title)) await insertItem(q, r, sellerId, i)
    done.add(key)
    changed = true
  }
  if (changed) await setSetting(q, 'market_demo_items', [...done])
}

/** Early generic Econet listings → the ecomart.co.ls products that replace them (old title → new title). */
const REPLACED: Record<string, string> = {
  '4G smartphone 64 GB': 'Xiaomi Redmi A5 64 GB',
  '4G smartphone 128 GB': 'Samsung Galaxy A04s',
  '4G MiFi pocket router': 'MiFi M026 4G pocket router',
  '4G home router': 'ZTE MF293N 4G LTE Wi-Fi router',
}

/** Turns an early generic listing into its replacement; its old photo goes, so addPhotos gives it the new one. */
async function replaceItem(q: Queryable, sellerId: string, oldTitle: string, i: Item) {
  const [p] = await q.query<{ id: string; photo_id: string | null }>('SELECT id, photo_id FROM market_products WHERE seller_id = $1 AND title = $2 LIMIT 1', [sellerId, oldTitle])
  if (!p) return
  await q.query('UPDATE market_products SET title = $2, description = $3, price_cents = $4, photo_id = NULL, updated_at = now() WHERE id = $1', [p.id, i.title, i.description, Math.round(i.price * 100)])
  if (p.photo_id) await q.query(`DELETE FROM assets WHERE id = $1 AND kind = 'product_photo' AND uploaded_by = 'system:demo-market'`, [p.photo_id])
  const photos = (await getSetting<string[]>(q, 'market_demo_photos')) ?? []
  if (photos.includes(p.id)) await setSetting(q, 'market_demo_photos', photos.filter((x) => x !== p.id))
}

async function insertItem(q: Queryable, r: Retailer, sellerId: string, i: Item) {
  await q.query(
    `INSERT INTO market_products (id, seller_id, category_id, kind, title, description, price_cents, stock, pickup, delivery, delivery_fee_cents, pickup_address, status)
     VALUES ($1, $2, $3, 'physical', $4, $5, $6, $7, true, true, $8, $9, 'active')`,
    [newId(), sellerId, i.category ?? 'groceries', i.title, i.description, Math.round(i.price * 100), i.stock, r.deliveryFee * 100, r.pickup],
  )
}

async function addRetailer(q: Queryable, r: Retailer): Promise<string> {
  {
    const id = newId()
    const { hash, salt } = await hashSecret(SEED_PIN)
    await q.query(
      `INSERT INTO users (id, msisdn, name, role, business_name, code, kyc_tier, balance_cents, pin_hash, pin_salt, created_at)
       VALUES ($1, $2, $3, 'merchant', $4, $5, 2, 0, $6, $7, now() - interval '20 days')`,
      [id, r.msisdn, r.owner, r.business, r.code, hash, salt],
    )
    for (const i of r.items) await insertItem(q, r, id, i)
    return id
  }
}
