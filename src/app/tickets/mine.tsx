import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { EventTicket, MyTickets } from '../../../shared/api'
import { Button, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { EventImage, whenLabel, TICKETS, TICKETS_SOFT } from '../../lib/tickets'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** My tickets: upcoming first (soonest first), then past and refunded ones. One row per ticket; tap for its QR. */
export default function MyTicketsScreen() {
  const t = useT()
  const k = t.tickets
  const { fail } = useMoqoqo()
  const [data, setData] = useState<MyTickets | null>(null)
  const [tab, setTab] = useState<'upcoming' | 'past'>('upcoming')
  useFocusEffect(useCallback(() => { api<MyTickets>('/v1/tickets/mine').then(setData).catch(fail) }, [fail]))

  if (!data) return <Screen><Header title={k.myTickets} /><ActivityIndicator color={TICKETS} style={{ marginTop: 32 }} /></Screen>
  const list = data[tab]
  return (
    <Screen>
      <Header title={k.myTickets} />
      <View style={s.tabs}>
        {(['upcoming', 'past'] as const).map((v) => (
          <Pressable key={v} accessibilityRole="tab" accessibilityState={{ selected: tab === v }} onPress={() => setTab(v)} style={[s.tab, tab === v && s.tabOn]}>
            <Text style={[s.tabText, tab === v && { color: '#fff' }]}>{v === 'upcoming' ? k.upcoming : k.past} ({data[v].length})</Text>
          </Pressable>
        ))}
      </View>
      {list.length === 0 ? (
        <View style={{ alignItems: 'center', gap: 12, marginTop: 32 }}>
          <Icon name="ticket-outline" size={44} color={colors.muted} />
          <Text style={s.muted}>{k.noTickets}</Text>
          <Button label={k.browse} variant="ghost" onPress={() => (router.canGoBack() ? router.back() : router.replace('/tickets'))} />
        </View>
      ) : (
        <View style={{ gap: 10, marginBottom: 16 }}>
          {list.map((x) => <Row key={x.id} x={x} />)}
        </View>
      )}
    </Screen>
  )
}

function Row({ x }: { x: EventTicket }) {
  const t = useT()
  const k = t.tickets
  const tone = x.status === 'valid' ? colors.success : x.status === 'used' ? colors.muted : colors.danger
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${x.event.title}, ${x.tier}`} onPress={() => router.push({ pathname: '/tickets/ticket/[id]', params: { id: x.id } })}
      style={({ pressed }) => [s.row, pressed && { opacity: 0.75 }]}>
      <EventImage uri={x.event.image} style={s.thumb} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.title} numberOfLines={1}>{x.event.title}</Text>
        <Text style={s.small}>{whenLabel(x.event.startsAt, t)}</Text>
        <Text style={s.small}>{x.tier} · {x.code}</Text>
      </View>
      <Text style={[s.status, { color: tone }]}>{k.status[x.status]}</Text>
    </Pressable>
  )
}

const s = StyleSheet.create({
  tabs: { flexDirection: 'row', gap: 8, marginBottom: 14 },
  tab: { flex: 1, height: 40, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  tabOn: { backgroundColor: TICKETS, borderColor: TICKETS },
  tabText: { fontSize: 14, fontWeight: '700', color: colors.text },
  muted: { color: colors.muted, fontSize: 14, textAlign: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 10, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  thumb: { width: 64, height: 64, borderRadius: radius.md, backgroundColor: TICKETS_SOFT },
  title: { color: colors.text, fontSize: 15, fontWeight: '800' },
  small: { color: colors.muted, fontSize: 12.5 },
  status: { fontSize: 12.5, fontWeight: '800' },
})
