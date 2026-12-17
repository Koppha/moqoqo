// The last few people or accounts paid, per kind of payment, kept on this phone and suggested next time:
// 'merchant' (merchant codes), 'agent' (agent codes for cash out), 'lec' (meters), 'service:<id>' (a portal service's
// account or number, e.g. a bill, airtime or M-Pesa). Newest first; paying the same one again moves it to the top.
import * as SecureStore from 'expo-secure-store'
import { useSyncExternalStore } from 'react'
import { Platform } from 'react-native'

export interface RecentPayee {
  /** What identifies it within its kind (merchant code, meter, account…). */
  key: string
  /** What it is called, e.g. "Pick n Pay Maseru" or the account number. */
  title: string
  /** Form values to fill in again (services: the fields other than the amount). */
  values?: Record<string, string>
  /** The last amount paid. */
  amount?: number
  at: string
}

/** How many to keep for each kind. */
export const RECENT_PAYEES_MAX = 4
const KEY = 'recent_payees_v1'
let all: Record<string, RecentPayee[]> = {}
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

async function read(): Promise<Record<string, RecentPayee[]>> {
  const raw = Platform.OS === 'web' ? globalThis.localStorage?.getItem(KEY) : await SecureStore.getItemAsync(KEY)
  const v = raw ? JSON.parse(raw) : {}
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

read()
  .then((v) => { all = v })
  .catch(() => { all = {} })
  .finally(emit)

/** Remembers a payment that went through. Saving is best effort: losing the list only removes the suggestions. */
export function rememberPayee(group: string, p: Omit<RecentPayee, 'at'>) {
  if (!p.key.trim()) return
  const list = [{ ...p, at: new Date().toISOString() }, ...(all[group] ?? []).filter((x) => x.key !== p.key)].slice(0, RECENT_PAYEES_MAX)
  all = { ...all, [group]: list }
  emit()
  const value = JSON.stringify(all)
  try {
    if (Platform.OS === 'web') globalThis.localStorage?.setItem(KEY, value)
    else SecureStore.setItemAsync(KEY, value).catch(() => {})
  } catch {
    // Not saved; see above.
  }
}

export function forgetPayee(group: string, key: string) {
  all = { ...all, [group]: (all[group] ?? []).filter((x) => x.key !== key) }
  emit()
  const value = JSON.stringify(all)
  if (Platform.OS === 'web') globalThis.localStorage?.setItem(KEY, value)
  else SecureStore.setItemAsync(KEY, value).catch(() => {})
}

const EMPTY: RecentPayee[] = []
export function useRecentPayees(group: string): RecentPayee[] {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    () => all[group] ?? EMPTY,
  )
}

/** Every kind at once (Pay bill › Pay last looks across the billers). */
export function useAllRecentPayees(): Record<string, RecentPayee[]> {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    () => all,
  )
}

/** The newest payment of a kind, outside React (opening a form with it). */
export const latestPayee = (group: string): RecentPayee | undefined => all[group]?.[0]
