import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { StayBooking, StayTrips } from '../../../shared/api'
import { StayPhoto, StayStatus, stayStyles as ss } from '../../components/Stays'
import { Header, Screen } from '../../components/ui'
import { useLanguage, useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { dayLabel, STAYS } from '../../lib/stays'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** My trips: upcoming stays first (code and QR on each), then past ones. */
export default function Trips() {
  const k = useT().stays
  const { fail } = useMoqoqo()
  const [trips, setTrips] = useState<StayTrips | null>(null)
  useFocusEffect(useCallback(() => { api<StayTrips>('/v1/stays/bookings').then(setTrips).catch(fail) }, [fail]))

  return (
    <Screen style={{ gap: 10 }}>
      <Header title={k.myTrips} />
      {!trips ? <ActivityIndicator color={STAYS} style={{ marginTop: 24 }} /> : (
        <>
          <Text style={ss.h}>{k.upcoming}</Text>
          {trips.upcoming.length === 0 ? <Text style={ss.small}>{k.noTrips}</Text> : trips.upcoming.map((b) => <TripRow key={b.id} b={b} />)}
          {trips.past.length > 0 && <Text style={[ss.h, { marginTop: 8 }]}>{k.past}</Text>}
          {trips.past.map((b) => <TripRow key={b.id} b={b} />)}
        </>
      )}
    </Screen>
  )
}

function TripRow({ b }: { b: StayBooking }) {
  const k = useT().stays
  const { lang } = useLanguage()
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={b.property.name} onPress={() => router.push({ pathname: '/stays/booking/[id]', params: { id: b.id } })} style={s.row}>
      <StayPhoto uri={b.property.photo} style={s.photo} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.name} numberOfLines={1}>{b.property.name}</Text>
        <Text style={ss.small}>{dayLabel(b.checkIn, lang)} – {dayLabel(b.checkOut, lang)} · {k.nights(b.nights)}</Text>
        <Text style={ss.small}>{b.room.name} · {fmt(b.total)}</Text>
        <StayStatus status={b.status} />
      </View>
    </Pressable>
  )
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', gap: 10, padding: 10, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, alignItems: 'center' },
  photo: { width: 72, height: 72, borderRadius: radius.md },
  name: { color: colors.text, fontSize: 15, fontWeight: '700' },
})
