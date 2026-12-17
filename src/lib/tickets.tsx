// Events & tickets (mini app): shared bits for its screens.
import { Image, View } from 'react-native'
import { Icon } from '../components/ui'
import type { Strings } from '../i18n'

/** The mini app's colour (its tile in the registry). */
export const TICKETS = '#EA580C'
export const TICKETS_SOFT = '#FFF1E6'

const pad = (n: number) => String(n).padStart(2, '0')

/** "Sat 19 Dec · 10:00" in the phone's time zone. */
export function whenLabel(iso: string, t: Strings) {
  const d = new Date(iso)
  return `${t.common.weekdays[d.getDay()]} ${d.getDate()} ${t.tx.monthsShort[d.getMonth()]} · ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** "19 Dec 2026" */
export function dayLabel(iso: string, t: Strings) {
  const d = new Date(iso)
  return `${d.getDate()} ${t.tx.monthsShort[d.getMonth()]} ${d.getFullYear()}`
}

/** One day: "Sat 19 Dec · 10:00–23:00"; several: "19 Dec – 20 Dec". */
export function rangeLabel(startIso: string, endIso: string, t: Strings) {
  const a = new Date(startIso)
  const b = new Date(endIso)
  if (a.toDateString() === b.toDateString()) return `${whenLabel(startIso, t)}–${pad(b.getHours())}:${pad(b.getMinutes())}`
  return `${a.getDate()} ${t.tx.monthsShort[a.getMonth()]} – ${b.getDate()} ${t.tx.monthsShort[b.getMonth()]} ${b.getFullYear()}`
}

/** A ticket's code from what a QR holds (moqoqo://ticket/<code>) or what was typed. */
export const ticketCode = (raw: string) => raw.trim().replace(/^moqoqo:\/\/ticket\//i, '').toUpperCase()

/** An event's picture (a link set in the portal), or a ticket placeholder. */
export function EventImage({ uri, style }: { uri?: string; style: object }) {
  if (uri) return <Image source={{ uri }} style={style} resizeMode="cover" accessibilityIgnoresInvertColors />
  return <View style={[style, { backgroundColor: TICKETS_SOFT, alignItems: 'center', justifyContent: 'center' }]}><Icon name="ticket" size={40} color={TICKETS} /></View>
}