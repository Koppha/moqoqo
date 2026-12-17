import type { EsimDestination } from '../../shared/api'

/** Travel eSIM's colour (the tile's). */
export const ESIM = '#0284C7'

/** 🇿🇦 from "ZA"; a globe for regions and Global. */
export function flagOf(d: Pick<EsimDestination, 'countryCode' | 'type'>): string {
  if (d.countryCode && /^[A-Z]{2}$/.test(d.countryCode)) return String.fromCodePoint(...[...d.countryCode].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65))
  return d.type === 'global' ? '🌐' : '🌍'
}

/** 1024 → "1 GB", 500 → "500 MB". */
export function dataLabel(mb: number): string {
  if (mb >= 1024) {
    const gb = mb / 1024
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`
  }
  return `${Math.round(mb)} MB`
}
