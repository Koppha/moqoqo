// Rides: what drivers must give at registration, configured in the portal (Portal › Rides › Settings › Driver items).
//
// Each item is a photo, a document, or a value (text, number, date, select), required or optional, maybe only for some
// ride types (e.g. Comfort needs an interior photo), and documents can carry an expiry date (licence, disc, insurance,
// PrDP) with a reminder before it runs out. Uploads use the shared document upload (POST /v1/ecosure/uploads),
// owner-checked. When ETL adds a required item, drivers already approved get `newItemGraceDays` to give it before they
// can't go online; a single item can be rejected with a reason and the driver replaces just that one.
// The passenger only ever sees the car's front photo, never the driver's documents or selfie.
import type {
  AdminRideDriverItem, RideDriverItemDef, RideDriverItemNeeded, RideDriverItemStatus, RideDriverItemValue, RideType,
} from '../../../shared/api'
import { markUsed, requireOwnUploads } from '../ecosure/uploads'
import type { Ctx } from '../context'
import type { Queryable } from '../db/index'
import { notFound, validation } from '../errors'
import { iso } from '../lib/time'

/** The car photo passengers see on the driver card. */
export const CAR_PHOTO_KEY = 'car_front'

const t = (en: string, st: string) => ({ en, st })
/** Placeholders until ETL confirms. Vehicle make, model, colour, plate, year and licence number are fixed fields on the form. */
export const DEFAULT_DRIVER_ITEMS: RideDriverItemDef[] = [
  { key: 'selfie', label: t('A photo of you (selfie)', 'Setšoantšo sa hau (selfie)'), type: 'photo', required: true, types: [], expires: false,
    help: t('Face the camera, no sunglasses or hat. Passengers don’t see it.', 'Sheba khamera, u se ke ua roala likhalase kapa katiba. Bapalami ha ba se bone.') },
  { key: 'licence_front', label: t('Driving licence (front)', 'Laesense ea ho khanna (ka pele)'), type: 'document', required: true, types: [], expires: true,
    help: t('With the expiry date.', 'Le letsatsi leo e felang ka lona.') },
  { key: 'licence_back', label: t('Driving licence (back)', 'Laesense ea ho khanna (ka morao)'), type: 'document', required: true, types: [], expires: false },
  { key: 'disc', label: t('Licence disc', 'Disc ea koloi'), type: 'document', required: true, types: [], expires: true },
  { key: CAR_PHOTO_KEY, label: t('Car from the front (plate visible)', 'Koloi ka pele (nomoro e bonahala)'), type: 'photo', required: true, types: [], expires: false,
    help: t('Passengers see this photo to find your car.', 'Bapalami ba bona setšoantšo sena ho fumana koloi ea hau.') },
  { key: 'car_side', label: t('Car from the side', 'Koloi ka lehlakoreng'), type: 'photo', required: true, types: [], expires: false },
  { key: 'car_interior', label: t('Inside the car', 'Ka hare ho koloi'), type: 'photo', required: true, types: ['comfort'], expires: false,
    help: t('Seats clean and in good condition.', 'Litulo li hloekile, li le boemong bo botle.') },
  { key: 'insurance', label: t('Insurance certificate', 'Setifikeiti sa inshorense'), type: 'document', required: false, types: [], expires: true },
]

const isFile = (d: RideDriverItemDef) => d.type === 'photo' || d.type === 'document'
const todayIso = () => new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10)
const DAY = 86_400_000

/** Validates the portal's list and stamps when each item became required (for the grace period). */
export function stampItemDefs(next: RideDriverItemDef[], prev: RideDriverItemDef[], now = new Date()): RideDriverItemDef[] {
  const keys = next.map((d) => d.key)
  if (new Set(keys).size !== keys.length) throw validation('Each driver item needs its own key')
  if (!keys.includes(CAR_PHOTO_KEY)) throw validation(`Keep the car front photo (${CAR_PHOTO_KEY}): passengers need it to find the car`)
  const before = new Map(prev.map((d) => [d.key, d]))
  return next.map((d) => {
    if (d.type === 'select' && !(d.options ?? []).length) throw validation(`“${d.label.en}”: add the choices`)
    const old = before.get(d.key)
    const out: RideDriverItemDef = { ...d, options: d.type === 'select' ? d.options : undefined }
    if (!out.options) delete out.options
    if (!d.required) delete out.requiredSince
    // Newly required (new item, or switched to required, or now for more ride types): the grace period starts now.
    else if (!old || !old.required || (old.types.length > 0 && (d.types.length === 0 || d.types.some((x) => !old.types.includes(x))))) out.requiredSince = now.toISOString()
    else if (old.requiredSince) out.requiredSince = old.requiredSince
    else delete out.requiredSince
    return out
  })
}

export const applicableDefs = (defs: RideDriverItemDef[], types: RideType[]) => defs.filter((d) => !d.types.length || d.types.some((x) => types.includes(x)))

interface ItemRow {
  user_id: string; key: string; value_text: string | null; upload_id: string | null; expires_on: string | Date | null
  status: RideDriverItemStatus; note: string | null; submitted_at: Date; decided_at: Date | null; reminded_at: Date | null
}
const dateOnly = (d: string | Date | null) => (d == null ? undefined : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10))

async function itemRows(q: Queryable, userId: string): Promise<Map<string, ItemRow>> {
  const rows = await q.query<ItemRow>('SELECT * FROM ride_driver_items WHERE user_id = $1', [userId])
  return new Map(rows.map((r) => [r.key, r]))
}

/**
 * Saves what the driver gave. 'register': every required item for the ride types they asked for must be there.
 * 'update': only the items sent (a replacement after a rejection, a newly required item, a renewed document).
 */
export async function saveDriverItems(q: Queryable, userId: string, defs: RideDriverItemDef[], types: RideType[], values: RideDriverItemValue[], mode: 'register' | 'update') {
  const byKey = new Map(defs.map((d) => [d.key, d]))
  const given = new Map<string, RideDriverItemValue>()
  for (const v of values) {
    if (!byKey.has(v.key)) throw validation(`Unknown item: ${v.key}`)
    given.set(v.key, v)
  }
  const wanted = applicableDefs(defs, types)
  if (mode === 'register') {
    const missing = wanted.filter((d) => d.required && !given.has(d.key))
    if (missing.length) throw validation(`Still needed: ${missing.map((d) => d.label.en).join(', ')}`)
  }
  const uploads: { label: string; uploadId: string }[] = []
  for (const v of given.values()) {
    const d = byKey.get(v.key)!
    if (isFile(d)) {
      if (!v.uploadId) throw validation(`Add the ${d.label.en.toLowerCase()}`)
      uploads.push({ label: d.label.en, uploadId: v.uploadId })
    } else {
      const value = v.value?.trim() ?? ''
      if (!value && d.required) throw validation(`Fill in: ${d.label.en}`)
      if (d.type === 'number' && value && !Number.isFinite(Number(value))) throw validation(`${d.label.en}: enter a number`)
      if (d.type === 'date' && value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw validation(`${d.label.en}: enter the date as YYYY-MM-DD`)
      if (d.type === 'select' && value && !(d.options ?? []).includes(value)) throw validation(`${d.label.en}: choose one of the options`)
    }
    if (d.expires) {
      if (!v.expiresOn || !/^\d{4}-\d{2}-\d{2}$/.test(v.expiresOn) || Number.isNaN(Date.parse(v.expiresOn))) throw validation(`${d.label.en}: enter the expiry date (YYYY-MM-DD)`)
      if (v.expiresOn <= todayIso()) throw validation(`${d.label.en} has expired. Renew it first`)
    }
  }
  if (uploads.length) await requireOwnUploads(q, userId, uploads)
  for (const v of given.values()) {
    const d = byKey.get(v.key)!
    await q.query(
      `INSERT INTO ride_driver_items (user_id, key, value_text, upload_id, expires_on, status, note, submitted_at, decided_at, reminded_at)
       VALUES ($1, $2, $3, $4, $5, 'submitted', NULL, now(), NULL, NULL)
       ON CONFLICT (user_id, key) DO UPDATE SET value_text = $3, upload_id = $4, expires_on = $5, status = 'submitted', note = NULL,
         submitted_at = now(), decided_at = NULL, reminded_at = NULL`,
      [userId, v.key, isFile(d) ? null : v.value?.trim().slice(0, 200) || null, isFile(d) ? v.uploadId : null, d.expires ? v.expiresOn : null],
    )
  }
  if (uploads.length) await markUsed(q, uploads.map((u) => u.uploadId))
  return given
}

/**
 * What the driver still has to give or replace. Blocking (can't go online) once the grace period is over: it starts
 * when the item became required, when they were already a driver (items_since), or when an item was rejected.
 * Expired documents block straight away; documents expiring soon are a reminder only.
 */
export async function neededItems(q: Queryable, d: { user_id: string; items_since: Date | string }, defs: RideDriverItemDef[], types: RideType[], graceDays: number, reminderDays: number, now = Date.now()): Promise<RideDriverItemNeeded[]> {
  const have = await itemRows(q, d.user_id)
  const today = todayIso()
  const soon = new Date(now + 2 * 3_600_000 + reminderDays * DAY).toISOString().slice(0, 10)
  const out: RideDriverItemNeeded[] = []
  for (const def of applicableDefs(defs, types)) {
    const row = have.get(def.key)
    const exp = dateOnly(row?.expires_on ?? null)
    const grace = (from: number) => {
      const due = from + graceDays * DAY
      return { dueBy: new Date(due).toISOString(), blocking: now >= due }
    }
    if (def.required && (!row || (isFile(def) ? !row.upload_id : !row.value_text))) {
      const since = Math.max(def.requiredSince ? Date.parse(def.requiredSince) : 0, new Date(d.items_since).getTime())
      out.push({ key: def.key, label: def.label, why: 'missing', ...grace(since) })
    } else if (row?.status === 'rejected') {
      out.push({ key: def.key, label: def.label, why: 'rejected', ...(row.note ? { note: row.note } : {}), ...grace(new Date(row.decided_at ?? row.submitted_at).getTime()) })
    } else if (def.expires && exp && exp <= today) {
      out.push({ key: def.key, label: def.label, why: 'expired', blocking: def.required })
    } else if (def.expires && exp && exp <= soon) {
      out.push({ key: def.key, label: def.label, why: 'expiring', dueBy: new Date(`${exp}T00:00:00+02:00`).toISOString(), blocking: false })
    }
  }
  return out
}

export async function adminDriverItems(q: Queryable, userId: string, defs: RideDriverItemDef[], types: RideType[]): Promise<AdminRideDriverItem[]> {
  const have = await itemRows(q, userId)
  const today = todayIso()
  const wanted = new Set(applicableDefs(defs, types).map((d) => d.key))
  // Every item the portal lists for this driver's types, plus anything they gave earlier.
  return defs.filter((d) => wanted.has(d.key) || have.has(d.key)).map((d) => {
    const row = have.get(d.key)
    const exp = dateOnly(row?.expires_on ?? null)
    const a: AdminRideDriverItem = {
      key: d.key, label: d.label.en, type: d.type, required: d.required && wanted.has(d.key), hasFile: !!row?.upload_id, expired: !!exp && exp <= today,
      status: row?.status ?? 'missing',
    }
    if (row?.value_text) a.value = row.value_text
    if (exp) a.expiresOn = exp
    if (row?.note) a.note = row.note
    if (row) a.submittedAt = iso(row.submitted_at)
    return a
  })
}

/** Rejects one item with a reason; the driver replaces only that item. */
export async function rejectDriverItem(q: Queryable, userId: string, key: string, reason: string) {
  const r = await q.query<{ key: string }>(
    `UPDATE ride_driver_items SET status = 'rejected', note = $3, decided_at = now() WHERE user_id = $1 AND key = $2 RETURNING key`, [userId, key, reason])
  if (!r.length) throw notFound('The driver hasn’t given this item')
}

/** When EcoCash approves the driver, everything they gave is approved (rejected items stay rejected). */
export async function approveDriverItems(q: Queryable, userId: string) {
  await q.query(`UPDATE ride_driver_items SET status = 'approved', decided_at = now() WHERE user_id = $1 AND status = 'submitted'`, [userId])
}

export async function driverItemUpload(q: Queryable, userId: string, key: string): Promise<string | null> {
  const [r] = await q.query<{ upload_id: string | null }>('SELECT upload_id FROM ride_driver_items WHERE user_id = $1 AND key = $2', [userId, key])
  return r?.upload_id ?? null
}

/** Drivers with a car photo, for the passenger's driver card. */
export async function carPhotoOwners(q: Queryable, userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set()
  const rows = await q.query<{ user_id: string }>(`SELECT user_id FROM ride_driver_items WHERE key = $1 AND upload_id IS NOT NULL AND status <> 'rejected' AND user_id = ANY($2)`, [CAR_PHOTO_KEY, userIds])
  return new Set(rows.map((r) => r.user_id))
}

/** Reminds drivers once, `reminderDays` before a document expires. */
export async function remindExpiringItems(ctx: Ctx, defs: RideDriverItemDef[], reminderDays: number) {
  const soon = new Date(Date.now() + 2 * 3_600_000 + reminderDays * DAY).toISOString().slice(0, 10)
  const rows = await ctx.db.query<{ user_id: string; key: string; expires_on: string | Date }>(
    `SELECT i.user_id, i.key, i.expires_on FROM ride_driver_items i JOIN ride_drivers d ON d.user_id = i.user_id
     WHERE d.status = 'approved' AND i.expires_on IS NOT NULL AND i.expires_on <= $1 AND i.reminded_at IS NULL LIMIT 200`,
    [soon],
  )
  const labels = new Map(defs.map((d) => [d.key, d.label.en]))
  for (const r of rows) {
    await ctx.tx(async (q, out) => {
      await q.query('UPDATE ride_driver_items SET reminded_at = now() WHERE user_id = $1 AND key = $2', [r.user_id, r.key])
      const exp = dateOnly(r.expires_on)!
      out.notify({
        userIds: [r.user_id], category: 'requests', title: 'Document expiring', data: { url: '/rides/driver' },
        body: `Your ${(labels.get(r.key) ?? r.key).toLowerCase()} ${exp <= todayIso() ? 'has expired' : `expires on ${exp}`}. Upload the new one in Rides › Driver to keep driving.`,
      })
    }).catch(() => {})
  }
}
