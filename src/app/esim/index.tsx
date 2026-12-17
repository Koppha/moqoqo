import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { ESIM_DESTINATION_TYPES, type EsimCatalogue, type EsimDestination, type EsimDestinationType } from '../../../shared/api'
import { Card, Header, Icon, ListRow, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { ESIM, flagOf } from '../../lib/esim'
import { fmt } from '../../lib/format'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** Travel eSIM: find a destination (search, countries / regions / global), popular ones, my eSIMs and help. */
export default function EsimHome() {
  const t = useT()
  const e = t.esim
  const { fail } = useMoqoqo()
  const [cat, setCat] = useState<EsimCatalogue | null>(null)
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<EsimDestinationType>('local')

  useEffect(() => {
    api<EsimCatalogue>('/v1/esim').then(setCat).catch(fail)
  }, [fail])

  const q = query.trim().toLowerCase()
  const list = useMemo(() => (cat?.destinations ?? []).filter((d) => (q ? d.name.toLowerCase().includes(q) || d.region?.toLowerCase().includes(q) : d.type === tab)), [cat, q, tab])
  const popular = (cat?.destinations ?? []).filter((d) => d.popular)
  const open = (d: EsimDestination) => router.push({ pathname: '/esim/[id]', params: { id: d.id } })

  return (
    <Screen>
      <Header title={e.title} right={
        <Pressable accessibilityRole="button" accessibilityLabel={e.mine} onPress={() => router.push('/esim/mine')} hitSlop={10}>
          <Icon name="albums-outline" size={24} color={colors.text} />
        </Pressable>
      } />
      <View style={s.hero}>
        <Icon name="airplane" size={28} color="#fff" />
        <Text style={s.heroText}>{e.tagline}</Text>
      </View>
      <View style={s.search}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput style={s.searchInput} value={query} onChangeText={setQuery} placeholder={e.search} placeholderTextColor={colors.muted} accessibilityLabel={e.search} autoCorrect={false} />
      </View>

      {!cat ? <ActivityIndicator color={ESIM} style={{ marginTop: 32 }} /> : cat.destinations.length === 0 ? <Text style={s.empty}>{e.closed}</Text> : (
        <>
          {!q && popular.length > 0 && (
            <>
              <SectionTitle title={e.popular} />
              <View style={s.grid}>
                {popular.map((d) => (
                  <Pressable key={d.id} accessibilityRole="button" accessibilityLabel={`${d.name}, ${e.from(fmt(d.fromPrice))}`} onPress={() => open(d)}
                    style={({ pressed }) => [s.pop, pressed && { opacity: 0.7 }]}>
                    <Text style={s.flagBig}>{flagOf(d)}</Text>
                    <Text style={s.popName} numberOfLines={1}>{d.name}</Text>
                    <Text style={s.popPrice}>{e.from(fmt(d.fromPrice))}</Text>
                  </Pressable>
                ))}
              </View>
            </>
          )}
          {!q && (
            <View style={s.tabs} accessibilityRole="tablist">
              {ESIM_DESTINATION_TYPES.map((k) => (
                <Pressable key={k} accessibilityRole="tab" accessibilityState={{ selected: tab === k }} onPress={() => setTab(k)} style={[s.tab, tab === k && s.tabOn]}>
                  <Text style={[s.tabText, tab === k && { color: '#fff' }]}>{e.tabs[k]}</Text>
                </Pressable>
              ))}
            </View>
          )}
          <Card style={{ paddingVertical: 4, marginTop: q ? 14 : 0 }}>
            {list.length === 0 ? <Text style={s.empty}>{e.none}</Text> : list.map((d, i) => (
              <ListRow key={d.id} last={i === list.length - 1} onPress={() => open(d)}
                left={<Text style={s.flag}>{flagOf(d)}</Text>}
                title={d.name} subtitle={e.plans(d.planCount)}
                right={<Text style={s.from}>{e.from(fmt(d.fromPrice))}</Text>} />
            ))}
          </Card>

          <Card style={{ paddingVertical: 4, marginTop: 14 }}>
            <ListRow title={e.mine} left={<Icon name="albums-outline" size={22} color={ESIM} />} onPress={() => router.push('/esim/mine')} />
            <ListRow last title={e.compatible} left={<Icon name="phone-portrait-outline" size={22} color={ESIM} />} onPress={() => router.push('/esim/compatible')} />
          </Card>

          <SectionTitle title={e.help} />
          <View style={s.help}>
            <HelpButton icon="logo-whatsapp" label={e.whatsapp} onPress={() => Linking.openURL(`https://wa.me/${cat.support.whatsapp.replace(/\D/g, '')}`)} />
            <HelpButton icon="call-outline" label={e.call(cat.support.phone)} onPress={() => Linking.openURL(`tel:${cat.support.phone}`)} />
            <HelpButton icon="mail-outline" label={e.email} onPress={() => Linking.openURL(`mailto:${cat.support.email}`)} />
          </View>
        </>
      )}
    </Screen>
  )
}

function HelpButton({ icon, label, onPress }: { icon: 'logo-whatsapp' | 'call-outline' | 'mail-outline'; label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [s.helpBtn, pressed && { opacity: 0.7 }]}>
      <Icon name={icon} size={20} color={ESIM} />
      <Text style={s.helpText} numberOfLines={1}>{label}</Text>
    </Pressable>
  )
}

const s = StyleSheet.create({
  hero: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: ESIM, borderRadius: radius.lg, padding: 16 },
  heroText: { flex: 1, color: '#fff', fontSize: 14.5, lineHeight: 20, fontWeight: '600' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14, height: 50, paddingHorizontal: 14, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface },
  searchInput: { flex: 1, fontSize: 16, color: colors.text },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  pop: { width: '31%', flexGrow: 1, alignItems: 'center', gap: 4, paddingVertical: 14, paddingHorizontal: 6, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  flagBig: { fontSize: 30 },
  popName: { fontSize: 13.5, fontWeight: '700', color: colors.text },
  popPrice: { fontSize: 12, color: ESIM, fontWeight: '700' },
  tabs: { flexDirection: 'row', gap: 8, marginTop: 18, marginBottom: 12 },
  tab: { flex: 1, height: 38, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  tabOn: { backgroundColor: ESIM, borderColor: ESIM },
  tabText: { fontSize: 13.5, fontWeight: '700', color: colors.text },
  flag: { fontSize: 26, width: 40, textAlign: 'center' },
  from: { fontSize: 13.5, fontWeight: '700', color: ESIM },
  empty: { textAlign: 'center', color: colors.muted, marginVertical: 24, fontSize: 14 },
  help: { flexDirection: 'row', gap: 8, marginBottom: 20 },
  helpBtn: { flex: 1, alignItems: 'center', gap: 6, paddingVertical: 12, borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  helpText: { fontSize: 12.5, fontWeight: '600', color: colors.text },
})
