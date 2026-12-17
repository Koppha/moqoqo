// The "New" tag on mini app tiles. The portal (Branding › Mini app icons) sets how long it shows: a date (the last day
// it shows, Lesotho time), 'off', or nothing for the tag the app ships with. Once this person has opened a mini app, its
// tag goes away for them (kept on this phone).
import * as SecureStore from 'expo-secure-store'
import { useSyncExternalStore } from 'react'
import { Platform } from 'react-native'
import type { MiniAppNewUntil } from '../../shared/api'

const KEY = 'mini_apps_opened_v1'
let opened = new Set<string>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

async function read(): Promise<string[]> {
  const raw = Platform.OS === 'web' ? globalThis.localStorage?.getItem(KEY) : await SecureStore.getItemAsync(KEY)
  const v = raw ? JSON.parse(raw) : []
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}
read().then((v) => { opened = new Set(v) }).catch(() => {}).finally(emit)

/** Opening a mini app: its New tag stops showing for this person. Best effort (losing it only shows the tag again). */
export function markMiniAppOpened(id: string) {
  if (opened.has(id)) return
  opened = new Set(opened).add(id)
  emit()
  const value = JSON.stringify([...opened])
  try {
    if (Platform.OS === 'web') globalThis.localStorage?.setItem(KEY, value)
    else SecureStore.setItemAsync(KEY, value).catch(() => {})
  } catch {
    // Not saved; see above.
  }
}

function useOpened(): Set<string> {
  return useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l) } }, () => opened)
}

/** Today in Lesotho (UTC+2, no daylight saving) as YYYY-MM-DD. */
const lesothoToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10)

/** Whether a mini app's tile shows "New": the portal's date or off first, else the app's default; never once opened. */
export function useShowNew(id: string, appDefault: boolean | undefined, portal: MiniAppNewUntil | undefined): boolean {
  const seen = useOpened()
  if (seen.has(id)) return false
  const until = portal?.[id as keyof MiniAppNewUntil]
  if (until === 'off') return false
  if (until) return lesothoToday() <= until
  return !!appDefault
}
