import { useSegments } from 'expo-router'
import { useEffect } from 'react'
import { startAnalytics, trackLaunch, trackScreen } from '../lib/analytics'

let started = false

/**
 * Reports the launch time and each screen opened (App analytics). Screen names are routes with groups removed and
 * ids left as placeholders ("/chat/[id]"), so nothing personal is sent. Mounted once the navigator exists.
 */
export function AppUsage() {
  const segments = useSegments()
  const route = `/${segments.filter((s) => !s.startsWith('(')).join('/')}`
  useEffect(() => {
    if (!started) {
      started = true
      startAnalytics()
    }
    trackLaunch()
  }, [])
  useEffect(() => {
    trackScreen(route)
  }, [route])
  return null
}
