import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import type { AdvertEventsBody, AdvertPlacement, AppAdvert } from '../../shared/api'
import { api } from './api'

// Adverts from the portal (portal › Adverts). Views and taps are sent in small batches so the portal can count
// views, hits and unique hits.

const cache: Partial<Record<AdvertPlacement, AppAdvert[]>> = {}

/** Live adverts for a place, refreshed whenever the screen comes into view. */
export function useAdverts(placement: AdvertPlacement): AppAdvert[] {
  const [list, setList] = useState<AppAdvert[]>(cache[placement] ?? [])
  useFocusEffect(useCallback(() => {
    let live = true
    api<AppAdvert[]>(`/v1/adverts?placement=${placement}`).then((l) => {
      cache[placement] = l
      if (live) setList(l)
    }, () => {})
    return () => {
      live = false
    }
  }, [placement]))
  return list
}

let queue: AdvertEventsBody['events'] = []
let timer: ReturnType<typeof setTimeout> | null = null

function flush() {
  timer = null
  const events = queue.splice(0, 30)
  if (events.length) api('/v1/adverts/events', { method: 'POST', body: { events } satisfies AdvertEventsBody }).catch(() => {})
  if (queue.length) timer = setTimeout(flush, 500)
}

export function trackAdvert(id: string, kind: 'view' | 'tap') {
  queue.push({ id, kind })
  if (queue.length > 200) queue = queue.slice(-200)
  if (!timer) timer = setTimeout(flush, kind === 'tap' ? 0 : 2000)
}

/** Counts a view once per advert each time the screen comes into view. */
export function useViewTracker(): (id: string) => void {
  const seen = useRef(new Set<string>())
  useFocusEffect(useCallback(() => {
    seen.current = new Set()
  }, []))
  return useCallback((id: string) => {
    if (seen.current.has(id)) return
    seen.current.add(id)
    trackAdvert(id, 'view')
  }, [])
}
