import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import type { FoodOrder } from '../../../shared/api'
import { Card, Header, Icon, ListRow, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { ACTIVE_FOOD, FOOD, FOOD_SOFT } from '../../lib/food'
import { fmt } from '../../lib/format'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors } from '../../theme'

/** The customer's food orders, newest first. */
export default function FoodOrders() {
  const f = useT().food
  const { fail } = useMoqoqo()
  const [orders, setOrders] = useState<FoodOrder[] | null>(null)
  useFocusEffect(useCallback(() => { api<FoodOrder[]>('/v1/food/orders').then(setOrders).catch(fail) }, [fail]))

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={f.myOrders} />
      {!orders ? <ActivityIndicator color={FOOD} style={{ marginTop: 24 }} /> : orders.length === 0 ? <Text style={s.empty}>{f.noOrders}</Text> : (
        <Card style={{ paddingVertical: 4 }}>
          {orders.map((o, i) => (
            <ListRow key={o.id} last={i === orders.length - 1} onPress={() => router.push({ pathname: '/food/order/[id]', params: { id: o.id } })}
              left={<View style={s.ic}><Icon name="fast-food" size={18} color={FOOD} /></View>}
              title={o.restaurant.name}
              subtitle={`${f.status[o.status]} · ${f.items(o.lines.reduce((a, l) => a + l.qty, 0))} · ${new Date(o.createdAt).toLocaleDateString()}`}
              right={<Text style={[s.amt, ACTIVE_FOOD.includes(o.status) && { color: FOOD }]}>{fmt(o.total)}</Text>} />
          ))}
        </Card>
      )}
    </Screen>
  )
}

const s = StyleSheet.create({
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 24 },
  ic: { width: 36, height: 36, borderRadius: 18, backgroundColor: FOOD_SOFT, alignItems: 'center', justifyContent: 'center' },
  amt: { fontSize: 14.5, fontWeight: '700', color: colors.text },
})
