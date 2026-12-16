import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { MarketHome, MarketProduct } from '../../../shared/api'
import { MARKET, ProductPhoto } from '../../components/Market'
import { CircleIconButton, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useLocalized } from '../../lib/services'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** Marketplace: browse by category or search; official ETL shops first. */
export default function Market() {
  const t = useT()
  const m = t.market
  const loc = useLocalized()
  const { fail } = useMoqoqo()
  const [home, setHome] = useState<MarketHome | null>(null)
  const [cat, setCat] = useState('')
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')

  useEffect(() => {
    const id = setTimeout(() => setSearch(q), 350)
    return () => clearTimeout(id)
  }, [q])
  const load = useCallback(() => {
    const params = new URLSearchParams()
    if (cat) params.set('category', cat)
    if (search.trim()) params.set('q', search.trim())
    return api<MarketHome>(`/v1/market?${params}`).then(setHome).catch(fail)
  }, [cat, search, fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const orders = <CircleIconButton icon="receipt-outline" label={m.myOrders} onPress={() => router.push('/market/orders')} />
  if (!home) return <Screen><Header title={m.title} right={orders} /><ActivityIndicator color={MARKET} style={{ marginTop: 32 }} /></Screen>
  if (!home.enabled) return <Screen><Header title={m.title} /><Text style={s.muted}>{m.off}</Text></Screen>

  return (
    <Screen>
      <Header title={m.title} right={orders} />
      <View style={s.search}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput style={s.searchInput} value={q} onChangeText={setQ} placeholder={m.search} placeholderTextColor={colors.muted} accessibilityLabel={m.search} returnKeyType="search" />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.chips} style={{ marginHorizontal: -16 }}>
        {[{ id: '', icon: 'apps', name: { en: m.all, st: m.all } }, ...home.categories].map((c) => {
          const on = c.id === cat
          return (
            <Pressable key={c.id || 'all'} accessibilityRole="tab" accessibilityState={{ selected: on }} onPress={() => setCat(c.id)} style={[s.chip, on && s.chipOn]}>
              <Icon name={c.icon as never} size={16} color={on ? '#fff' : MARKET} />
              <Text style={[s.chipText, on && { color: '#fff' }]}>{loc(c.name)}</Text>
            </Pressable>
          )
        })}
      </ScrollView>
      {home.products.length === 0 ? <Text style={[s.muted, { marginTop: 24, textAlign: 'center' }]}>{m.empty}</Text> : (
        <View style={s.grid}>
          {home.products.map((p) => <ProductCard key={p.id} p={p} />)}
        </View>
      )}
    </Screen>
  )
}

function ProductCard({ p }: { p: MarketProduct }) {
  const m = useT().market
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${p.title}, ${fmt(p.price)}`} onPress={() => router.push({ pathname: '/market/product/[id]', params: { id: p.id } })} style={({ pressed }) => [s.card, pressed && { opacity: 0.7 }]}>
      <ProductPhoto photo={p.photo} kind={p.kind} style={s.photo} />
      <View style={{ padding: 10, gap: 2 }}>
        <Text style={s.title} numberOfLines={2}>{p.title}</Text>
        <Text style={s.price}>{fmt(p.price)}</Text>
        <Text style={s.small} numberOfLines={1}>{p.seller.etlShop ? `✓ ${m.etlShop}` : (p.seller.businessName ?? p.seller.name)}</Text>
        {p.stock === 0 ? <Text style={[s.small, { color: colors.danger }]}>{m.soldOut}</Text> : null}
      </View>
    </Pressable>
  )
}

const s = StyleSheet.create({
  muted: { color: colors.muted, fontSize: 14 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 12, height: 46 },
  searchInput: { flex: 1, fontSize: 16, color: colors.text },
  chips: { gap: 8, paddingHorizontal: 16, paddingVertical: 12 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, height: 36, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: '#FBCFE8' },
  chipOn: { backgroundColor: MARKET, borderColor: MARKET },
  chipText: { color: colors.text, fontSize: 14, fontWeight: '600' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  card: { width: '47.5%', backgroundColor: colors.surface, borderRadius: radius.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  photo: { width: '100%', aspectRatio: 1 },
  title: { color: colors.text, fontSize: 14, fontWeight: '600' },
  price: { color: MARKET, fontSize: 16, fontWeight: '800' },
  small: { color: colors.muted, fontSize: 12 },
})
