import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import type { AppAdvert } from '../../../shared/api'
import { AdvertCard } from '../../components/AdvertBanners'
import { Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { openTarget } from '../../lib/home'
import { FORM_MAX } from '../../lib/layout'
import { colors } from '../../theme'

/** Opened from an advert's share link (moqoqo://ad/<id>): goes where the advert points. The open was counted by the link. */
export default function AdvertLink() {
  const t = useT()
  const { id } = useLocalSearchParams<{ id: string }>()
  const [ad, setAd] = useState<AppAdvert | null | 'ended'>(null)
  useEffect(() => {
    api<AppAdvert>(`/v1/adverts/${encodeURIComponent(id)}`).then((a) => {
      setAd(a)
      if (a.target && !a.target.startsWith('url:')) {
        router.back()
        openTarget(a.target)
      }
    }, () => setAd('ended'))
  }, [id])
  return (
    <Screen>
      <Header title={t.adverts.label} />
      <View style={s.body}>
        {ad === null ? (
          <View style={s.center}><ActivityIndicator color={colors.primary} /><Text style={s.muted}>{t.adverts.opening}</Text></View>
        ) : ad === 'ended' ? (
          <View style={s.center}><Icon name="megaphone-outline" size={44} color={colors.muted} /><Text style={s.muted}>{t.adverts.ended}</Text></View>
        ) : (
          <AdvertCard ad={ad} />
        )}
      </View>
    </Screen>
  )
}

const s = StyleSheet.create({
  body: { padding: 16, width: '100%', maxWidth: FORM_MAX, alignSelf: 'center' },
  center: { alignItems: 'center', gap: 10, marginTop: 50 },
  muted: { color: colors.muted, fontSize: 15 },
})
