import type { Queryable } from '../db/index'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { newId } from '../lib/crypto'
import { uploadAsset } from './branding'
import { getSetting, setSetting } from './maintenance'

// A KFC demo restaurant for Food delivery, owned by the demo merchant Ha Abia Cafe (1001) until KFC Lesotho has its
// own merchant account. KFC is KFC's trademark: ETL must agree its use with KFC before this goes live.
// Menu and prices are DEMO values, not KFC Lesotho's price list.
//
// Photos: Wikimedia Commons, used under their licences (attribution required for CC BY / CC BY-SA):
//  - "KFC - Pressure-fried Chicken - Howrah 2014-03-23 9718.JPG", Biswarup Ganguly, CC BY 3.0
//  - "Top of KFC Bucket (16987782847).jpg", CC BY-SA 2.0
//  - "Zinger Parmi Burger Box, KFC Karawara, 2026 (01).jpg", CC BY-SA 4.0
//  - "KFC Popcorn Chicken (12956064765).jpg", CC BY 2.0
//  - "KFC mashed potato.jpg", CC0
//  - "Bowl'o'Coleslaw modified.jpg", CC BY-SA 2.0
//  - "Plate of chips at the Chalet Cafe, Cowfold, West Sussex, England.jpg", CC BY-SA 4.0
//  - "KFC Pick 3 Combo - chicken, fish plank, mashed potatoes & gravy.JPG", CC BY-SA 3.0
// 500 px copies are kept in server/assets/food/kfc/<key>.jpg and served as the server's own assets (/v1/assets/<id>):
// Wikimedia refuses image requests from the app (403 for its user agent), so the app can't load them from there.
type PhotoKey = 'chicken' | 'bucket' | 'zinger' | 'popcorn' | 'mash' | 'coleslaw' | 'chips' | 'combo'
export const KFC_PHOTOS: Record<PhotoKey, PhotoKey> = {
  chicken: 'chicken', bucket: 'bucket', zinger: 'zinger', popcorn: 'popcorn', mash: 'mash', coleslaw: 'coleslaw', chips: 'chips', combo: 'combo',
}

/** server/assets/food/kfc, from src/services or dist/services. */
function photosDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 4; i++) {
    const here = join(dir, 'assets', 'food', 'kfc')
    if (existsSync(here)) return here
    dir = dirname(dir)
  }
  return null
}

/** Uploads each photo once (remembered in app_settings 'kfc_photos') and returns key → /v1/assets/<id>. */
async function photoPaths(q: Queryable): Promise<Partial<Record<PhotoKey, string>>> {
  const saved = (await getSetting<Partial<Record<PhotoKey, string>>>(q, 'kfc_photos')) ?? {}
  const dir = photosDir()
  if (!dir) return saved
  let changed = false
  for (const k of Object.keys(KFC_PHOTOS) as PhotoKey[]) {
    if (saved[k]) continue
    const file = join(dir, `${k}.jpg`)
    if (!existsSync(file)) continue
    const asset = await uploadAsset(q, 'system:demo-kfc', { kind: 'product_photo', contentType: 'image/jpeg', base64: readFileSync(file).toString('base64') })
    saved[k] = asset.path
    changed = true
  }
  if (changed) await setSetting(q, 'kfc_photos', saved)
  return saved
}

export const KFC_DEMO = {
  name: 'KFC Pioneer Mall',
  cuisine: 'chicken',
  description: 'Fried chicken, burgers, buckets and sides (demo menu and prices).',
  photo: KFC_PHOTOS.chicken,
  address: 'Pioneer Mall, Pioneer Road, Maseru (demo)',
  lat: -29.3166, lng: 27.4872, open: '08:00', close: '22:00', prep: 15, min: 40,
  menu: [
    { section: 'Meals', items: [
      { name: '2 Piece Meal', description: '2 pieces of chicken, regular chips and a roll', price: 62, photo: KFC_PHOTOS.combo, extras: [{ name: 'Upsize chips', price: 8 }, { name: 'Add a drink', price: 15 }] },
      { name: '3 Piece Meal', description: '3 pieces of chicken, regular chips and a roll', price: 79, photo: KFC_PHOTOS.chicken, extras: [{ name: 'Upsize chips', price: 8 }, { name: 'Add a drink', price: 15 }] },
      { name: 'Popcorn Chicken Meal', description: 'Bite-size chicken, chips and a dip', price: 55, photo: KFC_PHOTOS.popcorn, extras: [{ name: 'Extra dip', price: 6 }] },
    ] },
    { section: 'Burgers', items: [
      { name: 'Zinger Burger', description: 'Spicy chicken fillet, lettuce and mayo', price: 52, photo: KFC_PHOTOS.zinger, extras: [{ name: 'Cheese', price: 6 }, { name: 'Make it a meal', price: 25 }] },
      { name: 'Colonel Burger', description: 'Original chicken fillet burger', price: 45, photo: KFC_PHOTOS.zinger, extras: [{ name: 'Cheese', price: 6 }, { name: 'Make it a meal', price: 25 }] },
    ] },
    { section: 'Buckets', items: [
      { name: '9 Piece Bucket', description: '9 pieces of chicken', price: 179, photo: KFC_PHOTOS.bucket, extras: [{ name: 'Add large chips', price: 25 }] },
      { name: '15 Piece Bucket', description: '15 pieces of chicken', price: 279, photo: KFC_PHOTOS.bucket, extras: [{ name: 'Add 2 large chips', price: 45 }] },
      { name: '21 Piece Family Bucket', description: '21 pieces, 2 large chips, 2 large sides', price: 419, photo: KFC_PHOTOS.bucket },
    ] },
    { section: 'Sides', items: [
      { name: 'Regular chips', description: '', price: 22, photo: KFC_PHOTOS.chips },
      { name: 'Large chips', description: '', price: 30, photo: KFC_PHOTOS.chips },
      { name: 'Coleslaw', description: 'Regular', price: 18, photo: KFC_PHOTOS.coleslaw },
      { name: 'Mash & gravy', description: 'Regular', price: 20, photo: KFC_PHOTOS.mash },
    ] },
    { section: 'Drinks', items: [
      { name: 'Soft drink 500 ml', description: 'Say the flavour in the note', price: 16 },
    ] },
  ],
}

/** Adds the KFC demo restaurant once (by name) to seeded databases. */
export async function ensureDemoKfc(q: Queryable) {
  const [owner] = await q.query<{ id: string }>(`SELECT id FROM users WHERE msisdn = '+26662888001' AND role = 'merchant'`)
  if (!owner) return
  const paths = await photoPaths(q)
  const photo = (key?: PhotoKey) => (key ? paths[key] ?? null : null)
  const [has] = await q.query<{ id: string }>('SELECT id FROM food_restaurants WHERE name = $1 LIMIT 1', [KFC_DEMO.name])
  if (has) {
    // Earlier versions stored Wikimedia links, which the app can't load: point those at the server's copies.
    const old = "LIKE 'https://upload.wikimedia.org/%'"
    await q.query(`UPDATE food_restaurants SET photo = $2 WHERE id = $1 AND photo ${old}`, [has.id, photo(KFC_DEMO.photo)])
    for (const sec of KFC_DEMO.menu) {
      for (const i of sec.items as { name: string; photo?: PhotoKey }[]) {
        if (i.photo) await q.query(`UPDATE food_items SET photo = $3 WHERE restaurant_id = $1 AND name = $2 AND photo ${old}`, [has.id, i.name, photo(i.photo)])
      }
    }
    return
  }
  const p = KFC_DEMO
  const rid = newId()
  await q.query(
    `INSERT INTO food_restaurants (id, owner_id, name, cuisine, description, photo, address, lat, lng, open_time, close_time, prep_minutes, radius_km, min_order_cents, status, demo, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 8, $13, 'approved', true, now())`,
    [rid, owner.id, p.name, p.cuisine, p.description, photo(p.photo), p.address, p.lat, p.lng, p.open, p.close, p.prep, p.min * 100],
  )
  let cs = 0
  for (const sec of p.menu) {
    const cid = newId()
    await q.query('INSERT INTO food_categories (id, restaurant_id, name, sort) VALUES ($1, $2, $3, $4)', [cid, rid, sec.section, cs++])
    let is = 0
    for (const i of sec.items as { name: string; description: string; price: number; photo?: PhotoKey; extras?: { name: string; price: number }[] }[]) {
      const extras = (i.extras ?? []).map((e) => ({ id: newId(), name: e.name, price: e.price }))
      await q.query(
        'INSERT INTO food_items (id, restaurant_id, category_id, name, description, price_cents, photo, extras, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [newId(), rid, cid, i.name, i.description, i.price * 100, photo(i.photo), JSON.stringify(extras), is++],
      )
    }
  }
}
