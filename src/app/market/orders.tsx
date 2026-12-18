import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { MarketOrder, MarketOrders } from '../../../shared/api'
import { MARKET, OrderStatus, ProductPhoto } from '../../components/Market'
import { Card, Header, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** Orders I placed and, for merchants, orders to fulfil. */
export default function Orders() {
  const m = useT().market
  const { fail } = useMoqoqo()
  const [data, setData] = useState<MarketOrders | null>(null)
  const [tab, setTab] = useState<'buying' | 'selling' | null>(null)

  const load = useCallback(() => api<MarketOrders>('/v1/market/orders').then((d) => {
    setData(d)
    setTab((t) => t ?? (d.selling.length && !d.buying.length ? 'selling' : 'buying'))
  }).catch(fail), [fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  if (!data || !tab) return <Screen><Header title={m.myOrders} /><ActivityIndicator color={MARKET} style={{ marginTop: 32 }} /></Screen>
  const list = data[tab]
  return (
    <Screen style={{ gap: 12 }}>
      <Header title={m.myOrders} />
      {data.selling.length > 0 && (
        <View style={s.tabs} accessibilityRole="tablist">
          {(['buying', 'selling'] as const).map((k) => (
            <Pressable key={k} accessibilityRole="tab" accessibilityState={{ selected: tab === k }} onPress={() => setTab(k)} style={[s.tab, tab === k && s.tabOn]}>
              <Text style={[s.tabText, tab === k && { color: '#fff' }]}>{k === 'buying' ? m.buying : m.selling}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {list.length === 0 ? <Text style={s.muted}>{m.noOrders}</Text> : (
        <Card style={{ paddingVertical: 4 }}>
          {list.map((o, i) => <OrderRow key={o.id} o={o} last={i === list.length - 1} />)}
        </Card>
      )}
    </Screen>
  )
}

function OrderRow({ o, last }: { o: MarketOrder; last: boolean }) {
  const m = useT().market
  const toDo = o.mine === 'seller' && o.status === 'paid'
  return (
    <Pressable accessibilityRole="button" onPress={() => router.push({ pathname: '/market/order/[id]', params: { id: o.id } })} style={({ pressed }) => [s.row, !last && s.border, pressed && { opacity: 0.6 }]}>
      <ProductPhoto photo={o.product.photo} kind={o.product.kind} style={s.thumb} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.title} numberOfLines={1}>{o.quantity > 1 ? `${o.quantity} × ` : ''}{o.product.title}</Text>
        <Text style={s.muted} numberOfLines={1}>{o.reference} · {o.mine === 'seller' ? o.buyer.name : (o.seller.businessName ?? o.seller.name)}</Text>
        {o.fulfilment === 'delivery' && (o.dropoff || o.address) ? (
          <Text style={s.muted} numberOfLines={1}>{m.deliverTo([o.dropoff?.name, o.address].filter(Boolean).join(' · '))}{o.distanceKm != null ? ` · ${o.distanceKm.toFixed(1)} km` : ''}</Text>
        ) : null}
        <View style={{ flexDirection: 'row' }}><OrderStatus status={o.status} toDo={toDo} /></View>
      </View>
      <Text style={s.amount}>{fmt(o.total)}</Text>
    </Pressable>
  )
}

const s = StyleSheet.create({
  muted: { color: colors.muted, fontSize: 13 },
  tabs: { flexDirection: 'row', gap: 8 },
  tab: { flex: 1, height: 40, borderRadius: radius.pill, borderWidth: 1, borderColor: '#FBCFE8', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  tabOn: { backgroundColor: MARKET, borderColor: MARKET },
  tabText: { color: colors.text, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  border: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  thumb: { width: 52, height: 52, borderRadius: radius.md },
  title: { color: colors.text, fontSize: 15, fontWeight: '600' },
  amount: { color: colors.text, fontSize: 15, fontWeight: '700' },
})
