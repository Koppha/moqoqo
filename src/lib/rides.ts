import type { Ride, RidePoint } from '../../shared/api'

// Small helpers shared by the Rides screens (passenger and Driver mode).

export const RIDES = '#111827'
export const ACTIVE_RIDE: Ride['status'][] = ['requested', 'accepted', 'arrived', 'in_trip']

export const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** Opens turn-by-turn directions in the phone's maps app (the BRS's in-app navigation, without a native map SDK). */
export const directionsUrl = (to: RidePoint) => `https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lng}&travelmode=driving`

export const km = (n: number) => (n < 10 ? n.toFixed(1) : String(Math.round(n)))

/** Minutes until an ISO time (rounded up; 0 when past). */
export const minutesUntil = (at: string) => Math.max(0, Math.ceil((new Date(at).getTime() - Date.now()) / 60_000))
