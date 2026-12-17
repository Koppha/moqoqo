// Hotels & stays helpers (dates are Lesotho dates, YYYY-MM-DD; check-out is the morning after the last night).
import type { StayBookingStatus } from '../../shared/api'

/** The mini app's colour. */
export const STAYS = '#0F766E'
export const STAYS_SOFT = '#CCFBF1'

const DAY = 86_400_000
/** Today in Lesotho (UTC+2 all year). */
export const todayLs = () => new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10)
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10)
export const nightsBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY)

/** "Thu 24 Dec" in the app language. */
export function dayLabel(d: string, lang: string) {
  return new Date(`${d}T12:00:00Z`).toLocaleDateString(lang === 'st' ? 'en-ZA' : 'en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
}

export const directionsUrl = (lat: number, lng: number) => `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`
export const mapUrl = (lat: number, lng: number) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`

/** Search parameters carried between the stays screens. */
export interface StayQuery { district: string; checkIn: string; checkOut: string; adults: number; children: number; rooms: number }
export const defaultQuery = (): StayQuery => ({ district: '', checkIn: addDays(todayLs(), 1), checkOut: addDays(todayLs(), 2), adults: 2, children: 0, rooms: 1 })

export function queryFromParams(p: Record<string, string | string[] | undefined>): StayQuery {
  const d = defaultQuery()
  const str = (k: string) => (typeof p[k] === 'string' ? (p[k] as string) : '')
  const num = (k: string, fallback: number) => (str(k) && Number.isFinite(Number(str(k))) ? Number(str(k)) : fallback)
  const checkIn = /^\d{4}-\d{2}-\d{2}$/.test(str('checkIn')) && str('checkIn') >= todayLs() ? str('checkIn') : d.checkIn
  const checkOut = /^\d{4}-\d{2}-\d{2}$/.test(str('checkOut')) && str('checkOut') > checkIn ? str('checkOut') : addDays(checkIn, 1)
  return { district: str('district'), checkIn, checkOut, adults: num('adults', d.adults), children: num('children', d.children), rooms: num('rooms', d.rooms) }
}

export const toParams = (q: StayQuery) => ({ district: q.district, checkIn: q.checkIn, checkOut: q.checkOut, adults: String(q.adults), children: String(q.children), rooms: String(q.rooms) })

/** The QR on a booking: the property scans it to check the guest in. */
export const stayQr = (code: string) => `moqoqo://stay/${code}`

export const STATUS_TONE: Record<StayBookingStatus, [string, string]> = {
  confirmed: ['#DBEAFE', '#1D4ED8'], checked_in: [STAYS_SOFT, STAYS], completed: ['#DCFCE7', '#15803D'],
  cancelled: ['#F1F5F9', '#64748B'], no_show: ['#FEF3C7', '#B45309'], disputed: ['#FEE2E2', '#B91C1C'],
}
