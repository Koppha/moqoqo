import type { Queryable } from '../db/index'
import { newId } from '../lib/crypto'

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
const C = 'https://upload.wikimedia.org/wikipedia/commons/thumb'
export const KFC_PHOTOS = {
  chicken: `${C}/3/3e/KFC_-_Pressure-fried_Chicken_-_Howrah_2014-03-23_9718.JPG/960px-KFC_-_Pressure-fried_Chicken_-_Howrah_2014-03-23_9718.JPG`,
  bucket: `${C}/1/16/Top_of_KFC_Bucket_%2816987782847%29.jpg/960px-Top_of_KFC_Bucket_%2816987782847%29.jpg`,
  zinger: `${C}/1/11/Zinger_Parmi_Burger_Box%2C_KFC_Karawara%2C_2026_%2801%29.jpg/960px-Zinger_Parmi_Burger_Box%2C_KFC_Karawara%2C_2026_%2801%29.jpg`,
  popcorn: `${C}/6/6c/KFC_Popcorn_Chicken_%2812956064765%29.jpg/960px-KFC_Popcorn_Chicken_%2812956064765%29.jpg`,
  mash: `${C}/7/7f/KFC_mashed_potato.jpg/960px-KFC_mashed_potato.jpg`,
  coleslaw: `${C}/d/de/Bowl%27o%27Coleslaw_modified.jpg/960px-Bowl%27o%27Coleslaw_modified.jpg`,
  chips: `${C}/9/95/Plate_of_chips_at_the_Chalet_Cafe%2C_Cowfold%2C_West_Sussex%2C_England.jpg/960px-Plate_of_chips_at_the_Chalet_Cafe%2C_Cowfold%2C_West_Sussex%2C_England.jpg`,
  combo: `${C}/0/0f/KFC_Pick_3_Combo_-_chicken%2C_fish_plank%2C_mashed_potatoes_%26_gravy.JPG/960px-KFC_Pick_3_Combo_-_chicken%2C_fish_plank%2C_mashed_potatoes_%26_gravy.JPG`,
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
  const [has] = await q.query<{ id: string }>('SELECT id FROM food_restaurants WHERE name = $1 LIMIT 1', [KFC_DEMO.name])
  if (has) return
  const p = KFC_DEMO
  const rid = newId()
  await q.query(
    `INSERT INTO food_restaurants (id, owner_id, name, cuisine, description, photo, address, lat, lng, open_time, close_time, prep_minutes, radius_km, min_order_cents, status, demo, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 8, $13, 'approved', true, now())`,
    [rid, owner.id, p.name, p.cuisine, p.description, p.photo, p.address, p.lat, p.lng, p.open, p.close, p.prep, p.min * 100],
  )
  let cs = 0
  for (const sec of p.menu) {
    const cid = newId()
    await q.query('INSERT INTO food_categories (id, restaurant_id, name, sort) VALUES ($1, $2, $3, $4)', [cid, rid, sec.section, cs++])
    let is = 0
    for (const i of sec.items as { name: string; description: string; price: number; photo?: string; extras?: { name: string; price: number }[] }[]) {
      const extras = (i.extras ?? []).map((e) => ({ id: newId(), name: e.name, price: e.price }))
      await q.query(
        'INSERT INTO food_items (id, restaurant_id, category_id, name, description, price_cents, photo, extras, sort) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [newId(), rid, cid, i.name, i.description, i.price * 100, i.photo ?? null, JSON.stringify(extras), is++],
      )
    }
  }
}
