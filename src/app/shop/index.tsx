import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { MarketOrders, MarketShop } from '../../../shared/api'
import { MARKET, ProductPhoto } from '../../components/Market'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api, errorCode } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** A merchant's marketplace shop: items for sale and orders to fulfil. */
export default function Shop() {
  const t = useT()
  const sh = t.shop
  const { fail } = useMoqoqo()
  const [shop, setShop] = useState<MarketShop | null>(null)
  const [toDo, setToDo] = useState(0)
  const [denied, setDenied] = useState(false)

  const load = useCallback(async () => {
    try {
      setShop(await api<MarketShop>('/v1/market/mine'))
      const o = await api<MarketOrders>('/v1/market/orders')
      setToDo(o.selling.filter((x) => x.status === 'paid').length)
    } catch (e) {
      if (errorCode(e) === 'FORBIDDEN') setDenied(true)
      else fail(e)
    }
  }, [fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  if (denied) return <Screen><Header title={sh.title} /><Text style={s.muted}>{sh.sellOnly}</Text></Screen>
  if (!shop) return <Screen><Header title={sh.title} /><ActivityIndicator color={MARKET} style={{ marginTop: 32 }} /></Screen>
  return (
    <Screen style={{ gap: 12 }}>
      <Header title={sh.title} />
      {shop.etlShop ? <Text style={s.badge}>✓ {sh.etlShop}</Text> : null}
      <Pressable accessibilityRole="button" onPress={() => router.push('/market/orders')} style={({ pressed }) => [s.orders, pressed && { opacity: 0.7 }]}>
        <Icon name="receipt-outline" size={22} color={MARKET} />
        <Text style={s.ordersText}>{sh.orders}</Text>
        {toDo > 0 ? <Text style={s.count}>{toDo}</Text> : null}
        <Icon name="chevron-forward" size={18} color={colors.muted} />
      </Pressable>
      <Button label={sh.add} icon="add" onPress={() => router.push('/shop/product')} style={{ backgroundColor: MARKET, marginTop: 0 }} />
      <SectionTitle title={t.market.title} />
      {shop.products.length === 0 ? <Text style={s.muted}>{sh.noItems}</Text> : (
        <Card style={{ paddingVertical: 4 }}>
          {shop.products.map((p, i) => (
            <Pressable key={p.id} accessibilityRole="button" onPress={() => router.push({ pathname: '/shop/product', params: { id: p.id } })}
              style={({ pressed }) => [s.row, i < shop.products.length - 1 && s.border, pressed && { opacity: 0.6 }]}>
              <ProductPhoto photo={p.photo} kind={p.kind} style={s.thumb} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.title} numberOfLines={1}>{p.title}</Text>
                <Text style={s.muted}>
                  {sh.kinds[p.kind]}{p.status === 'hidden' ? ` · ${sh.hidden}` : ''}
                  {p.kind === 'digital' ? ` · ${sh.codesLeft(p.stock ?? 0)}` : p.stock != null ? ` · ${t.market.left(p.stock)}` : ''}
                </Text>
              </View>
              <Text style={s.price}>{fmt(p.price)}</Text>
            </Pressable>
          ))}
        </Card>
      )}
    </Screen>
  )
}

const s = StyleSheet.create({
  muted: { color: colors.muted, fontSize: 13 },
  badge: { color: colors.success, fontWeight: '700' },
  orders: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: colors.surface, borderRadius: radius.lg, padding: 14 },
  ordersText: { flex: 1, color: colors.text, fontSize: 16, fontWeight: '600' },
  count: { backgroundColor: MARKET, color: '#fff', borderRadius: radius.pill, paddingHorizontal: 9, paddingVertical: 1, fontWeight: '700', overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  border: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  thumb: { width: 52, height: 52, borderRadius: radius.md },
  title: { color: colors.text, fontSize: 15, fontWeight: '600' },
  price: { color: colors.text, fontSize: 15, fontWeight: '700' },
})
