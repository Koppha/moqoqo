import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { TicketEventSummary, TicketHome } from '../../../shared/api'
import { CircleIconButton, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useLocalized } from '../../lib/services'
import { EventImage, rangeLabel, TICKETS, TICKETS_SOFT } from '../../lib/tickets'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

type When = '' | 'today' | 'tomorrow' | 'week'
type Mode = '' | 'venue' | 'online'

/** Events & tickets: browse by category, online or at a venue, when, or search; then pick an event. */
export default function Tickets() {
  const t = useT()
  const k = t.tickets
  const loc = useLocalized()
  const { fail } = useMoqoqo()
  const [home, setHome] = useState<TicketHome | null>(null)
  const [cat, setCat] = useState('')
  const [mode, setMode] = useState<Mode>('')
  const [when, setWhen] = useState<When>('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')

  useEffect(() => {
    const id = setTimeout(() => setSearch(q), 350)
    return () => clearTimeout(id)
  }, [q])
  const load = useCallback(() => {
    const p = new URLSearchParams()
    if (cat) p.set('category', cat)
    if (mode) p.set('mode', mode)
    if (when) p.set('when', when)
    if (search.trim()) p.set('q', search.trim())
    return api<TicketHome>(`/v1/tickets/events?${p}`).then(setHome).catch(fail)
  }, [cat, mode, when, search, fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const mine = <CircleIconButton icon="ticket-outline" label={k.myTickets} onPress={() => router.push('/tickets/mine')} />
  if (!home) return <Screen><Header title={k.title} right={mine} /><ActivityIndicator color={TICKETS} style={{ marginTop: 32 }} /></Screen>
  if (!home.enabled) return <Screen><Header title={k.title} /><Text style={s.muted}>{k.off}</Text></Screen>

  return (
    <Screen>
      <Header title={k.title} right={mine} />
      {home.gateEvents.map((g) => (
        <Pressable key={g.id} accessibilityRole="button" onPress={() => router.push({ pathname: '/tickets/scan/[id]', params: { id: g.id } })} style={s.gate}>
          <Icon name="scan" size={22} color="#fff" />
          <View style={{ flex: 1 }}>
            <Text style={s.gateTitle}>{k.gate}</Text>
            <Text style={s.gateSub} numberOfLines={1}>{k.gateFor(g.title)}</Text>
          </View>
          <Icon name="chevron-forward" size={18} color="#fff" />
        </Pressable>
      ))}
      <View style={s.search}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput style={s.searchInput} value={q} onChangeText={setQ} placeholder={k.search} placeholderTextColor={colors.muted} accessibilityLabel={k.search} returnKeyType="search" />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.chips} style={{ marginHorizontal: -16 }}>
        {[{ id: '', icon: 'apps', name: { en: k.all, st: k.all } }, ...home.categories].map((c) => {
          const on = c.id === cat
          return (
            <Pressable key={c.id || 'all'} accessibilityRole="tab" accessibilityState={{ selected: on }} onPress={() => setCat(c.id)} style={[s.chip, on && s.chipOn]}>
              <Icon name={c.icon as never} size={16} color={on ? '#fff' : TICKETS} />
              <Text style={[s.chipText, on && { color: '#fff' }]}>{loc(c.name)}</Text>
            </Pressable>
          )
        })}
      </ScrollView>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={[s.chips, { paddingTop: 0 }]} style={{ marginHorizontal: -16 }}>
        {([['', k.all], ['today', k.today], ['tomorrow', k.tomorrow], ['week', k.week]] as [When, string][]).map(([v, label]) => (
          <Pill key={`w${v}`} on={when === v} label={label} onPress={() => setWhen(v)} />
        ))}
        <View style={s.divider} />
        {([['online', k.online], ['venue', k.venue]] as [Mode, string][]).map(([v, label]) => (
          <Pill key={`m${v}`} on={mode === v} label={label} onPress={() => setMode(mode === v ? '' : v)} />
        ))}
      </ScrollView>
      {home.events.length === 0 ? <Text style={[s.muted, { marginTop: 24, textAlign: 'center' }]}>{k.none}</Text> : (
        <View style={{ gap: 14, marginTop: 4, marginBottom: 16 }}>
          {home.events.map((e) => <EventCard key={e.id} e={e} />)}
        </View>
      )}
    </Screen>
  )
}

function Pill({ on, label, onPress }: { on: boolean; label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: on }} onPress={onPress} style={[s.pill, on && s.pillOn]}>
      <Text style={[s.pillText, on && { color: TICKETS }]}>{label}</Text>
    </Pressable>
  )
}

function EventCard({ e }: { e: TicketEventSummary }) {
  const t = useT()
  const k = t.tickets
  const tag = e.status === 'cancelled' ? k.cancelled : e.soldOut ? k.soldOut : e.limited ? k.limited : null
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={e.title} onPress={() => router.push({ pathname: '/tickets/event/[id]', params: { id: e.id } })}
      style={({ pressed }) => [s.card, pressed && { opacity: 0.75 }]}>
      <View>
        <EventImage uri={e.image} style={s.image} />
        {tag ? <Text style={[s.tag, (e.soldOut || e.status === 'cancelled') && { backgroundColor: colors.danger }]}>{tag}</Text> : null}
      </View>
      <View style={{ padding: 12, gap: 4 }}>
        <Text style={s.title} numberOfLines={2}>{e.title}</Text>
        <View style={s.row}><Icon name="calendar-outline" size={14} color={colors.muted} /><Text style={s.small}>{rangeLabel(e.startsAt, e.endsAt, t)}</Text></View>
        <View style={s.row}>
          <Icon name={e.mode === 'online' ? 'globe-outline' : 'location-outline'} size={14} color={colors.muted} />
          <Text style={s.small} numberOfLines={1}>{e.mode === 'online' ? k.onlineEvent : e.venue}</Text>
        </View>
        {e.fromPrice != null && !e.soldOut ? <Text style={s.price}>{k.from(fmt(e.fromPrice))}</Text> : null}
      </View>
    </Pressable>
  )
}

const s = StyleSheet.create({
  muted: { color: colors.muted, fontSize: 14 },
  gate: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: TICKETS, borderRadius: radius.lg, padding: 14, marginBottom: 12 },
  gateTitle: { color: '#fff', fontSize: 15, fontWeight: '800' },
  gateSub: { color: '#fff', opacity: 0.9, fontSize: 12.5 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 12, height: 46 },
  searchInput: { flex: 1, fontSize: 15, color: colors.text },
  chips: { gap: 8, paddingHorizontal: 16, paddingVertical: 12, alignItems: 'center' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, borderWidth: 1, borderColor: '#FED7AA', backgroundColor: colors.surface },
  chipOn: { backgroundColor: TICKETS, borderColor: TICKETS },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  pill: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  pillOn: { borderColor: TICKETS, backgroundColor: TICKETS_SOFT },
  pillText: { fontSize: 13, fontWeight: '600', color: colors.muted },
  divider: { width: 1, height: 20, backgroundColor: colors.border, marginHorizontal: 2 },
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, overflow: 'hidden', borderWidth: 1, borderColor: colors.border },
  image: { width: '100%', aspectRatio: 16 / 9 },
  tag: { position: 'absolute', top: 10, left: 10, backgroundColor: TICKETS, color: '#fff', fontSize: 12, fontWeight: '800', paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.pill, overflow: 'hidden' },
  title: { color: colors.text, fontSize: 17, fontWeight: '800' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  small: { color: colors.muted, fontSize: 13, flexShrink: 1 },
  price: { color: TICKETS, fontSize: 15, fontWeight: '800', marginTop: 2 },
})
