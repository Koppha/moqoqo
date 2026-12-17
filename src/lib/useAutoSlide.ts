import { useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollView } from 'react-native'

/**
 * Banners that move on their own: the next one every few seconds, back to the first after the last.
 * Waits while the user is swiping, and stays still when the phone asks for reduced motion.
 */
export function useAutoSlide(count: number, width: number, everyMs = 5000) {
  const ref = useRef<ScrollView>(null)
  const [page, setPage] = useState(0)
  const [touching, setTouching] = useState(false)
  const [reduceMotion, setReduceMotion] = useState(false)

  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion).catch(() => {})
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion)
    return () => sub.remove()
  }, [])

  useEffect(() => {
    if (count < 2 || width <= 0 || touching || reduceMotion) return
    const timer = setInterval(() => {
      setPage((p) => {
        const next = (p + 1) % count
        ref.current?.scrollTo({ x: next * width, animated: true })
        return next
      })
    }, everyMs)
    return () => clearInterval(timer)
  }, [count, width, touching, reduceMotion, everyMs])

  return {
    ref,
    page: Math.min(page, Math.max(0, count - 1)),
    scrollProps: {
      onScrollBeginDrag: () => setTouching(true),
      onScrollEndDrag: () => setTouching(false),
      onMomentumScrollEnd: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        if (width > 0) setPage(Math.round(e.nativeEvent.contentOffset.x / width))
      },
    },
  }
}
