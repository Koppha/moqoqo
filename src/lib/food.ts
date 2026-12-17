import { useSyncExternalStore } from 'react'
import type { FoodCartLine, FoodExtra, FoodItem, FoodOrderStatus } from '../../shared/api'

// Food delivery: the cart (kept in memory while the app is open, one restaurant at a time) and small helpers.

export const FOOD = '#DC2626'
export const FOOD_SOFT = '#FEE2E2'
export const ACTIVE_FOOD: FoodOrderStatus[] = ['placed', 'accepted', 'preparing', 'ready', 'picked_up']
/** The customer's progress steps (rejected / cancelled / expired are shown on their own). */
export const FOOD_STEPS: FoodOrderStatus[] = ['placed', 'accepted', 'preparing', 'ready', 'picked_up', 'delivered']

export interface CartLine { key: string; itemId: string; name: string; price: number; extras: FoodExtra[]; qty: number }
export interface Cart { restaurantId: string; restaurantName: string; lines: CartLine[] }

let cart: Cart | null = null
const subs = new Set<() => void>()
const set = (next: Cart | null) => {
  cart = next && next.lines.length ? next : null
  subs.forEach((f) => f())
}
const subscribe = (f: () => void) => {
  subs.add(f)
  return () => { subs.delete(f) }
}

export function useCart(): Cart | null {
  return useSyncExternalStore(subscribe, () => cart, () => cart)
}

/** Adds an item (with its chosen extras). False when the cart holds another restaurant's food (ask first). */
export function addToCart(restaurant: { id: string; name: string }, item: FoodItem, extras: FoodExtra[], force = false): boolean {
  if (cart && cart.restaurantId !== restaurant.id && !force) return false
  const base = cart && cart.restaurantId === restaurant.id ? cart : { restaurantId: restaurant.id, restaurantName: restaurant.name, lines: [] }
  const key = `${item.id}|${extras.map((e) => e.id).sort().join(',')}`
  const found = base.lines.find((l) => l.key === key)
  const lines = found
    ? base.lines.map((l) => (l.key === key ? { ...l, qty: Math.min(50, l.qty + 1) } : l))
    : [...base.lines, { key, itemId: item.id, name: item.name, price: item.price, extras, qty: 1 }]
  set({ ...base, lines })
  return true
}

export function setQty(key: string, qty: number) {
  if (!cart) return
  set({ ...cart, lines: cart.lines.map((l) => (l.key === key ? { ...l, qty: Math.min(50, qty) } : l)).filter((l) => l.qty > 0) })
}

export const clearCart = () => set(null)

/** How many of an item are in the cart (any extras). */
export const qtyOf = (c: Cart | null, itemId: string) => (c?.lines ?? []).filter((l) => l.itemId === itemId).reduce((a, l) => a + l.qty, 0)
export const cartCount = (c: Cart | null) => (c?.lines ?? []).reduce((a, l) => a + l.qty, 0)
export const lineTotal = (l: CartLine) => (l.price + l.extras.reduce((a, e) => a + e.price, 0)) * l.qty
export const cartTotal = (c: Cart | null) => Math.round((c?.lines ?? []).reduce((a, l) => a + lineTotal(l), 0) * 100) / 100
export const cartLines = (c: Cart): FoodCartLine[] => c.lines.map((l) => ({ itemId: l.itemId, qty: l.qty, ...(l.extras.length ? { extras: l.extras.map((e) => e.id) } : {}) }))
