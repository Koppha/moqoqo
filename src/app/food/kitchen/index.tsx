import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import type { FoodKitchen, FoodKitchenRestaurant, FoodOrder } from '../../../../shared/api'
import { Button, Card, Header, Icon, ListRow, Screen, SectionTitle } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api, ApiFailure } from '../../../lib/api'
import { FOOD, FOOD_SOFT } from '../../../lib/food'
import { fmt } from '../../../lib/format'
import { minutesUntil } from '../../../lib/rides'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

/**
 * Kitchen (EcoCash Business, merchant accounts): new orders to accept or reject, orders being cooked, the
 * "taking orders" switch per restaurant, and links to edit each restaurant and its menu. Refreshes every 5 s.
 */
export default function Kitchen() {
  const t = useT()
  const f = t.food
  const { fail, toast } = useMoqoqo()
  const [k, setK] = useState<FoodKitchen | null>(null)
  const [denied, setDenied] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(() => api<FoodKitchen>('/v1/food/kitchen').then(setK), [])
  useFocusEffect(useCallback(() => {
    load().catch((e) => (e instanceof ApiFailure && e.code === 'FORBIDDEN' ? setDenied(true) : fail(e)))
    const timer = setInterval(() => { load().catch(() => {}) }, 5000)
    return () => clearInterval(timer)
  }, [load, fail]))

  const step = async (o: FoodOrder, path: string, body: object = {}) => {
    setBusy(o.id)
    try {
      await api(`/v1/food/orders/${o.id}/${path}`, { body })
      await load()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(null)
    }
  }
  const reject = (o: FoodOrder) => Alert.alert(f.reject, undefined, [
    { text: f.rejectWhy, onPress: () => step(o, 'reject', { reason: f.rejectWhy }) },
    { text: f.outOfStock, onPress: () => step(o, 'reject', { reason: f.outOfStock }) },
    { text: f.closingSoon, onPress: () => step(o, 'reject', { reason: f.closingSoon }) },
    { text: f.cancel, style: 'cancel' },
  ])
  const toggleOpen = async (r: FoodKitchenRestaurant, on: boolean) => {
    try {
      await api(`/v1/food/kitchen/restaurants/${r.id}`, {
        method: 'PUT',
        body: {
          name: r.name, cuisine: r.cuisine, description: r.description, photo: r.photo ?? null, address: r.address, lat: r.lat, lng: r.lng,
          openTime: r.openTime, closeTime: r.closeTime, prepMinutes: r.prepMinutes, radiusKm: r.radiusKm, minOrder: r.minOrder, isOpen: on,
        },
      })
      await load()
      toast(f.saved)
    } catch (e) {
      fail(e)
    }
  }

  if (denied) return <Screen><Header title={f.kitchenTitle} /><Text style={s.empty}>{f.onlyMerchants}</Text></Screen>
  if (!k) return <Screen><Header title={f.kitchenTitle} /><ActivityIndicator color={FOOD} style={{ marginTop: 32 }} /></Screen>

  const placed = k.active.filter((o) => o.status === 'placed')
  const cooking = k.active.filter((o) => o.status !== 'placed')
  const open = (o: FoodOrder) => router.push({ pathname: '/food/order/[id]', params: { id: o.id } })

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={f.kitchenTitle} />

      <SectionTitle title={`${f.newOrders} (${placed.length})`} />
      {placed.length === 0 ? <Text style={s.empty}>{f.noActive}</Text> : placed.map((o) => (
        <Card key={o.id} style={[s.order, { borderColor: FOOD, borderWidth: 1.5 }]}>
          <Pressable onPress={() => open(o)} style={{ gap: 4 }}>
            <View style={s.rowBetween}>
              <Text style={s.ref}>{o.reference} · {o.restaurant.name}</Text>
              <Text style={s.urgent}>{f.acceptWithin(minutesUntil(o.acceptBy))}</Text>
            </View>
            <Lines o={o} />
            <Text style={s.small}>{o.customerName} · {f.youGet(fmt(o.payout ?? 0))}</Text>
          </Pressable>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Button label={f.reject} variant="ghost" onPress={() => reject(o)} disabled={busy === o.id} style={{ flex: 1, marginTop: 4 }} />
            <Button label={f.accept} onPress={() => step(o, 'accept')} disabled={busy === o.id} style={{ flex: 1, marginTop: 4, backgroundColor: colors.success }} />
          </View>
        </Card>
      ))}

      <SectionTitle title={`${f.inKitchen} (${cooking.length})`} />
      {cooking.map((o) => (
        <Card key={o.id} style={s.order}>
          <Pressable onPress={() => open(o)} style={{ gap: 4 }}>
            <View style={s.rowBetween}>
              <Text style={s.ref}>{o.reference} · {o.restaurant.name}</Text>
              <Text style={s.status}>{f.status[o.status]}</Text>
            </View>
            <Lines o={o} />
            <Text style={s.small}>{o.courier ? f.courierIs(o.courier.name, o.courier.plate) : f.waitingCourier}</Text>
          </Pressable>
          {o.status === 'accepted' ? <Button label={f.startPreparing} onPress={() => step(o, 'preparing')} disabled={busy === o.id} style={{ backgroundColor: FOOD }} />
            : o.status === 'preparing' ? <Button label={f.markReady} onPress={() => step(o, 'ready')} disabled={busy === o.id} style={{ backgroundColor: FOOD }} /> : null}
        </Card>
      ))}

      <SectionTitle title={f.myRestaurants} />
      {k.restaurants.map((r) => (
        <Card key={r.id} style={{ gap: 8 }}>
          <View style={s.rowBetween}>
            <View style={{ flex: 1 }}>
              <Text style={s.ref}>{r.name}</Text>
              <Text style={[s.small, { color: r.status === 'approved' ? colors.success : r.status === 'pending' ? colors.warn : colors.danger }]}>
                {f.restaurantStatus[r.status]}{r.note ? ` · ${r.note}` : ''}
              </Text>
              <Text style={s.small}>{f.hours(r.openTime, r.closeTime)}</Text>
            </View>
            <View style={{ alignItems: 'center' }}>
              <Switch value={r.isOpen} onValueChange={(v) => toggleOpen(r, v)} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={f.takingOrders} />
              <Text style={s.tiny}>{f.takingOrders}</Text>
            </View>
          </View>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Pressable accessibilityRole="button" onPress={() => router.push({ pathname: '/food/kitchen/menu', params: { id: r.id } })} style={s.pill}>
              <Icon name="list" size={15} color={FOOD} /><Text style={s.pillText}>{f.editMenu}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => router.push({ pathname: '/food/kitchen/restaurant', params: { id: r.id } })} style={s.pill}>
              <Icon name="create-outline" size={15} color={FOOD} /><Text style={s.pillText}>{f.editRestaurant}</Text>
            </Pressable>
          </View>
        </Card>
      ))}
      <Button label={f.addRestaurant} variant="ghost" icon="add" onPress={() => router.push('/food/kitchen/restaurant')} />

      {k.recent.length ? (
        <>
          <SectionTitle title={f.recentOrders} />
          <Card style={{ paddingVertical: 4 }}>
            {k.recent.map((o, i) => (
              <ListRow key={o.id} last={i === k.recent.length - 1} onPress={() => open(o)} title={`${o.reference} · ${o.customerName ?? ''}`}
                subtitle={`${f.status[o.status]} · ${new Date(o.createdAt).toLocaleString()}`}
                right={<Text style={[s.amt, o.status !== 'delivered' && { color: colors.muted }]}>{o.status === 'delivered' ? `+${fmt(o.payout ?? 0)}` : '—'}</Text>} />
            ))}
          </Card>
        </>
      ) : null}
    </Screen>
  )
}

function Lines({ o }: { o: FoodOrder }) {
  return (
    <View style={{ gap: 2 }}>
      {o.lines.map((l, i) => (
        <Text key={`${l.itemId}-${i}`} style={s.line}>
          <Text style={{ fontWeight: '800', color: FOOD }}>{l.qty}× </Text>{l.name}{l.extras.length ? ` (+ ${l.extras.map((e) => e.name).join(', ')})` : ''}
        </Text>
      ))}
      {o.note ? <Text style={s.note}>“{o.note}”</Text> : null}
    </View>
  )
}

const s = StyleSheet.create({
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 12 },
  order: { gap: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  ref: { fontSize: 15, fontWeight: '800', color: colors.text, flexShrink: 1 },
  urgent: { fontSize: 12.5, fontWeight: '800', color: FOOD },
  status: { fontSize: 12.5, fontWeight: '700', color: colors.muted },
  line: { fontSize: 14.5, color: colors.text },
  note: { fontSize: 13, color: colors.warn, fontStyle: 'italic' },
  small: { fontSize: 13, color: colors.muted },
  tiny: { fontSize: 11, color: colors.muted },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: FOOD_SOFT },
  pillText: { color: FOOD, fontWeight: '700', fontSize: 13 },
  amt: { fontSize: 14, fontWeight: '700', color: colors.success },
})
