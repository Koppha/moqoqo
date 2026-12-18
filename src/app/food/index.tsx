import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { FoodHome, FoodRestaurantCard } from '../../../shared/api'
import { Button, Card, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { cartCount, cartTotal, FOOD, FOOD_SOFT, useCart } from '../../lib/food'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { photoUri } from '../../lib/server'
import { km } from '../../lib/rides'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/**
 * Food delivery (customer): restaurants near the phone (open first, then nearest), search by restaurant or dish,
 * cuisine chips. Orders on the way show at the top.
 */
export default function Food() {
  const t = useT()
  const f = t.food
  const { fail } = useMoqoqo()
  const { here, status } = useHere()
  const cart = useCart()
  const [home, setHome] = useState<FoodHome | null>(null)
  const [search, setSearch] = useState('')
  const [cuisine, setCuisine] = useState('')
  const [tick, setTick] = useState(0)

  useFocusEffect(useCallback(() => setTick((n) => n + 1), []))
  const lat = here?.lat.toFixed(3)
  const lng = here?.lng.toFixed(3)
  useEffect(() => {
    let alive = true
    const timer = setTimeout(() => {
      const qs = new URLSearchParams({ q: search.trim(), cuisine })
      if (lat && lng) { qs.set('lat', lat); qs.set('lng', lng) }
      api<FoodHome>(`/v1/food?${qs.toString()}`).then((h) => alive && setHome(h)).catch(fail)
    }, search ? 300 : 0)
    return () => { alive = false; clearTimeout(timer) }
  }, [search, cuisine, lat, lng, tick, fail])

  const ordersButton = (
    <Pressable accessibilityRole="button" onPress={() => router.push('/food/orders')} style={s.headerBtn}>
      <Icon name="receipt-outline" size={16} color="#fff" />
      <Text style={s.headerBtnText}>{f.myOrders}</Text>
    </Pressable>
  )

  const n = cartCount(cart)
  return (
    <Screen style={{ gap: 12 }} footer={n ? (
      <View style={s.footer}>
        <Button label={f.viewCart(n, fmt(cartTotal(cart)))} onPress={() => router.push('/food/checkout')} style={{ marginTop: 0, backgroundColor: FOOD }} />
      </View>
    ) : undefined}>
      <Header title={f.title} right={ordersButton} />
      <View style={s.search}>
        <Icon name="search" size={18} color={colors.muted} />
        <TextInput value={search} onChangeText={setSearch} placeholder={f.search} placeholderTextColor={colors.muted} style={s.searchInput}
          accessibilityLabel={f.search} returnKeyType="search" />
      </View>
      {home ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {[{ id: '', name: f.all }, ...home.cuisines].map((c) => (
            <Pressable key={c.id || 'all'} accessibilityRole="button" onPress={() => setCuisine(c.id)} style={[s.chip, cuisine === c.id && s.chipOn]}>
              <Text style={[s.chipText, cuisine === c.id && { color: '#fff' }]}>{c.name}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      {home?.current.map((o) => (
        <Pressable key={o.id} onPress={() => router.push({ pathname: '/food/order/[id]', params: { id: o.id } })}>
          <Card style={s.current}>
            <Icon name="bicycle" size={22} color="#fff" />
            <View style={{ flex: 1 }}>
              <Text style={s.currentTitle}>{o.restaurant.name} · {f.status[o.status]}</Text>
              <Text style={s.currentSub}>{o.etaMinutes ? f.eta(o.etaMinutes) : f.current}</Text>
            </View>
            <Icon name="chevron-forward" size={18} color="#fff" />
          </Card>
        </Pressable>
      ))}

      {status === 'denied' ? <Text style={s.hint}>{f.noLocation}</Text> : null}
      {!home ? <ActivityIndicator color={FOOD} style={{ marginTop: 24 }} />
        : home.restaurants.length === 0 ? <Text style={s.empty}>{f.noRestaurants}</Text>
          : home.restaurants.map((r) => <RestaurantCard key={r.id} r={r} />)}
    </Screen>
  )
}

function RestaurantCard({ r }: { r: FoodRestaurantCard }) {
  const f = useT().food
  const dim = !r.openNow || r.delivers === false
  return (
    <Pressable accessibilityRole="button" onPress={() => router.push({ pathname: '/food/[id]', params: { id: r.id } })}>
      <Card style={[s.card, dim && { opacity: 0.6 }]}>
        {r.photo ? <Image source={{ uri: photoUri(r.photo) }} style={s.photo} /> : <View style={[s.photo, s.photoPh]}><Icon name="restaurant" size={28} color={FOOD} /></View>}
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={s.name} numberOfLines={1}>{r.name}</Text>
          <Text style={s.small} numberOfLines={1}>{r.description}</Text>
          <Text style={s.meta} numberOfLines={1}>
            {[
              r.etaMinutes ? f.minutes(r.etaMinutes) : null,
              r.distanceKm != null ? f.kmAway(km(r.distanceKm)) : null,
              r.deliveryFee != null ? f.deliveryFee(fmt(r.deliveryFee)) : null,
              r.minOrder ? f.min(fmt(r.minOrder)) : null,
            ].filter(Boolean).join(' · ')}
          </Text>
          <Text style={[s.badge, { color: r.openNow ? colors.success : colors.danger }]}>
            {!r.openNow ? `${f.closed} · ${f.hours(r.openTime, r.closeTime)}` : r.delivers === false ? f.tooFar : f.openNow}
          </Text>
        </View>
      </Card>
    </Pressable>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  headerBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: FOOD, paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill },
  headerBtnText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 12 },
  searchInput: { flex: 1, fontSize: 15, color: colors.text, paddingVertical: 11 },
  chip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipOn: { backgroundColor: FOOD, borderColor: FOOD },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  current: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FOOD },
  currentTitle: { color: '#fff', fontWeight: '800', fontSize: 15 },
  currentSub: { color: '#FEE2E2', fontSize: 13, marginTop: 2 },
  hint: { textAlign: 'center', color: colors.muted, fontSize: 13 },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 24 },
  card: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  photo: { width: 76, height: 76, borderRadius: radius.md },
  photoPh: { backgroundColor: FOOD_SOFT, alignItems: 'center', justifyContent: 'center' },
  name: { fontSize: 16, fontWeight: '800', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  meta: { fontSize: 12.5, color: colors.text },
  badge: { fontSize: 12.5, fontWeight: '700' },
})
