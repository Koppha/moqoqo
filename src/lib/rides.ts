import type { Ride, RidePoint, RideType } from '../../shared/api'
import { getApiToken } from './api'
import { apiUrl } from './server'

// Small helpers shared by the Rides screens (passenger and Driver mode).

/** Rides accent: EcoCash purple (the brand colour), not another app's look. */
export const RIDES = '#5B2C9F'
export const ACTIVE_RIDE: Ride['status'][] = ['awaiting_payer', 'requested', 'accepted', 'arrived', 'in_trip']

/** "+266 5812 3456" for showing a Lesotho number. */
export const showNumber = (msisdn: string) => (msisdn.startsWith('+266') ? `+266 ${msisdn.slice(4, 8)} ${msisdn.slice(8)}` : msisdn)
export const RIDE_TYPE_ICON: Record<RideType, 'car' | 'car-sport' | 'bus' | 'woman'> = { express: 'car', comfort: 'car-sport', xl: 'bus', women: 'woman' }

export const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** Opens turn-by-turn directions in the phone's maps app (the BRS's in-app navigation, without a native map SDK). */
export const directionsUrl = (to: RidePoint) => `https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lng}&travelmode=driving`

export const km = (n: number) => (n < 10 ? n.toFixed(1) : String(Math.round(n)))

/** Minutes until an ISO time (rounded up; 0 when past). */
export const minutesUntil = (at: string) => Math.max(0, Math.ceil((new Date(at).getTime() - Date.now()) / 60_000))
/** Seconds until an ISO time (0 when past). */
export const secondsUntil = (at: string) => Math.max(0, Math.ceil((new Date(at).getTime() - Date.now()) / 1000))

/** The public share-trip link (read-only, no phone numbers), on the API address the app talks to. */
export const shareLink = (path: string) => `${apiUrl().replace(/\/+$/, '')}${path}`

/** An image the API serves only to the signed-in person (the driver's car photo): the session goes in the header, never the URL. */
export const authedImage = (path: string) => {
  const token = getApiToken()
  return { uri: shareLink(path), headers: token ? { Authorization: `Bearer ${token}` } : undefined }
}

/** "When" choices for booking ahead: minutes from now, or tomorrow at 07:00 Lesotho time (UTC+2). */
export type RideWhen = 'now' | 30 | 60 | 120 | 'tomorrow7'
export const RIDE_WHENS: RideWhen[] = ['now', 30, 60, 120, 'tomorrow7']
export function whenToIso(w: RideWhen): string | undefined {
  if (w === 'now') return undefined
  if (w !== 'tomorrow7') return new Date(Date.now() + w * 60_000).toISOString()
  const maseru = new Date(Date.now() + 2 * 3600_000)
  return new Date(Date.UTC(maseru.getUTCFullYear(), maseru.getUTCMonth(), maseru.getUTCDate() + 1, 5, 0)).toISOString()
}

/** Lesotho time (HH:MM) for a booked ride. */
export const timeLabel = (iso: string) => new Date(iso).toLocaleString('en-GB', { timeZone: 'Africa/Maseru', weekday: 'short', hour: '2-digit', minute: '2-digit' })
