import { useEffect, useState } from 'react'
import { Image, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native'
import type { AdvertPlacement, AppAdvert } from '../../shared/api'
import { useT } from '../i18n'
import { trackAdvert, useAdverts, useViewTracker } from '../lib/adverts'
import { useAutoSlide } from '../lib/useAutoSlide'
import { assetUri, openTarget } from '../lib/home'
import { colors, radius } from '../theme'

/** Advert banners for a place (portal › Adverts), swiped sideways when there are several and moving on their own. Counts views and taps. */
export function AdvertBanners({ placement, style }: { placement: AdvertPlacement; style?: object }) {
  const ads = useAdverts(placement)
  const seen = useViewTracker()
  const [width, setWidth] = useState(0)
  const { ref, page, scrollProps } = useAutoSlide(ads.length, width)
  const current = ads[Math.min(page, ads.length - 1)]
  // Only the banner on screen counts as viewed.
  useEffect(() => {
    if (current && width > 0) seen(current.id)
  }, [current, width, seen])
  if (!ads.length) return null
  return (
    <View onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)} style={[{ marginTop: 16 }, style]}>
      {width > 0 && (
        <ScrollView ref={ref} horizontal pagingEnabled showsHorizontalScrollIndicator={false} {...scrollProps}>
          {ads.map((a) => <View key={a.id} style={{ width }}><AdvertCard ad={a} /></View>)}
        </ScrollView>
      )}
      {ads.length > 1 && (
        <View style={s.dots}>{ads.map((a, i) => <View key={a.id} style={[s.dot, i === page && s.dotOn]} />)}</View>
      )}
    </View>
  )
}

export function AdvertCard({ ad }: { ad: AppAdvert }) {
  const t = useT()
  return (
    <Pressable
      accessibilityRole={ad.target ? 'link' : 'image'}
      accessibilityLabel={`${t.adverts.label}, ${ad.advertiser}. ${ad.alt}`}
      disabled={!ad.target}
      onPress={() => {
        trackAdvert(ad.id, 'tap')
        openTarget(ad.target)
      }}
      style={({ pressed }) => [s.card, pressed && { opacity: 0.85 }]}
    >
      <Image source={{ uri: assetUri(ad.image) }} style={s.image} resizeMode="cover" accessibilityIgnoresInvertColors />
      <View style={s.tag}><Text style={s.tagText}>{t.adverts.label} · {ad.advertiser}</Text></View>
    </Pressable>
  )
}

const s = StyleSheet.create({
  card: { borderRadius: radius.lg, overflow: 'hidden', backgroundColor: colors.border },
  image: { width: '100%', aspectRatio: 3 },
  tag: { position: 'absolute', left: 8, bottom: 8, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 3 },
  tagText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 6, marginTop: 8 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.border },
  dotOn: { width: 16, backgroundColor: colors.primary },
})
