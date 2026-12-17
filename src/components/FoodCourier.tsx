import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import type { FoodCourierHome, FoodOffer, FoodOrder } from '../../shared/api'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { FOOD } from '../lib/food'
import { fmt } from '../lib/format'
import { km } from '../lib/rides'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors } from '../theme'
import { Button, Card, Icon, SectionTitle } from './ui'

/**
 * Food deliveries inside Rides › Driver: the Deliveries switch, the current delivery, and delivery requests near
 * the driver (polled every 5 s while online, free and on this screen). `rideBusy`: a ride is in progress.
 */
export function FoodCourier({ online, rideBusy }: { online: boolean; rideBusy: boolean }) {
  const f = useT().food
  const { fail, toast } = useMoqoqo()
  const [home, setHome] = useState<FoodCourierHome | null>(null)
  const [offers, setOffers] = useState<FoodOffer[]>([])
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<FoodCourierHome>('/v1/food/courier').then(setHome), [])
  useFocusEffect(useCallback(() => { load().catch(() => {}) }, [load]))

  const delivers = !!home?.delivers
  const current = home?.current ?? null
  useEffect(() => {
    if (!online || !delivers || current || rideBusy) return
    let alive = true
    const poll = () => api<FoodOffer[]>('/v1/food/courier/offers').then((o) => alive && setOffers(o)).catch(() => {})
    poll()
    const timer = setInterval(poll, 5000)
    return () => { alive = false; clearInterval(timer) }
  }, [online, delivers, current, rideBusy])

  if (!home?.approved) return null

  const toggle = async (on: boolean) => {
    setBusy(true)
    try {
      setHome(await api<FoodCourierHome>('/v1/food/courier/deliveries', { body: { on } }))
      if (!on) setOffers([])
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const take = async (o: FoodOffer) => {
    setBusy(true)
    try {
      const order = await api<FoodOrder>(`/v1/food/orders/${o.id}/take`, { body: {} })
      toast(f.taken)
      setOffers([])
      await load()
      router.push({ pathname: '/food/order/[id]', params: { id: order.id } })
    } catch (e) {
      fail(e)
      setOffers((x) => x.filter((y) => y.id !== o.id))
    } finally {
      setBusy(false)
    }
  }
  const decline = (o: FoodOffer) => {
    setOffers((x) => x.filter((y) => y.id !== o.id))
    api(`/v1/food/orders/${o.id}/decline`, { body: {} }).catch(() => {})
  }

  return (
    <>
      <Card style={s.row}>
        <Icon name="fast-food" size={22} color={FOOD} />
        <View style={{ flex: 1 }}>
          <Text style={s.title}>{f.deliveries}</Text>
          <Text style={s.small}>{f.deliveriesHint}{home.earnedToday ? ` · ${f.earnedToday(fmt(home.earnedToday))}` : ''}</Text>
        </View>
        <Switch value={delivers} onValueChange={toggle} disabled={busy} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={f.deliveries} />
      </Card>
      {home.cashOwed > 0 ? <Text style={[s.small, home.cashOwed > home.debtLimit && { color: colors.danger }]}>{f.cashOwed(fmt(home.cashOwed), fmt(home.debtLimit))}</Text> : null}

      {current ? (
        <Pressable onPress={() => router.push({ pathname: '/food/order/[id]', params: { id: current.id } })}>
          <Card style={[s.offer, { borderColor: FOOD, borderWidth: 1.5 }]}>
            <Text style={s.label}>{f.currentDelivery} · {f.status[current.status]}</Text>
            <Text style={s.route} numberOfLines={1}>{current.restaurant.name} → {current.drop.name}</Text>
            <Text style={s.small}>{current.customerName} · {f.fee(fmt(current.payout ?? 0))}</Text>
            {current.cashToCollect ? <Text style={s.cash}>{f.collectCash(fmt(current.cashToCollect))}</Text> : null}
          </Card>
        </Pressable>
      ) : online && delivers && !rideBusy ? (
        <>
          <SectionTitle title={f.deliveryOffers} />
          {offers.length === 0 ? <Text style={s.empty}>{f.noDeliveries}</Text> : offers.map((o) => (
            <Card key={o.id} style={s.offer}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <Text style={s.fee}>{fmt(o.fee)}</Text>
                <Text style={s.small}>{f.items(o.items)}</Text>
              </View>
              <Text style={s.route} numberOfLines={1}>{o.restaurant.name} → {o.drop.name}</Text>
              <Text style={s.small}>{f.toRestaurant(km(o.toRestaurantKm))} · {f.toCustomer(km(o.distanceKm))}</Text>
              {o.cashToCollect ? <Text style={s.cash}>{f.collectCash(fmt(o.cashToCollect))}</Text> : null}
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Button label={f.decline} variant="ghost" onPress={() => decline(o)} style={{ flex: 1, marginTop: 4 }} />
                <Button label={f.take} onPress={() => take(o)} disabled={busy} style={{ flex: 1, marginTop: 4, backgroundColor: FOOD }} />
              </View>
            </Card>
          ))}
        </>
      ) : null}
    </>
  )
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 16, fontWeight: '800', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  label: { fontSize: 12.5, fontWeight: '700', color: colors.muted },
  offer: { gap: 6 },
  fee: { fontSize: 22, fontWeight: '800', color: colors.text },
  route: { fontSize: 15, fontWeight: '700', color: colors.text },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 12 },
  cash: { fontSize: 13.5, fontWeight: '800', color: colors.success },
})
