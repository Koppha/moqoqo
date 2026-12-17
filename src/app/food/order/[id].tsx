import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Linking, StyleSheet, Text, TextInput, View } from 'react-native'
import type { FoodOrder } from '../../../../shared/api'
import { RideMap, type RidePin } from '../../../components/RideMap'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { ACTIVE_FOOD, FOOD, FOOD_SOFT, FOOD_STEPS } from '../../../lib/food'
import { fmt } from '../../../lib/format'
import { directionsUrl } from '../../../lib/rides'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

/**
 * One order, for whoever is looking: the customer (progress, courier on the map, delivery code), the restaurant
 * (accept, cook, ready) or the courier (directions, pickup, the customer's code). Refreshes every 5 s while active.
 */
export default function FoodOrderScreen() {
  const t = useT()
  const f = t.food
  const { id } = useLocalSearchParams<{ id: string }>()
  const { fail, toast } = useMoqoqo()
  const [o, setO] = useState<FoodOrder | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<FoodOrder>(`/v1/food/orders/${id}`).then(setO), [id])
  const active = !!o && ACTIVE_FOOD.includes(o.status)
  useFocusEffect(useCallback(() => {
    load().catch(fail)
    if (!active) return
    const timer = setInterval(() => { load().catch(() => {}) }, 5000)
    return () => clearInterval(timer)
  }, [load, fail, active]))

  const pins = useMemo(() => {
    if (!o) return []
    const p: RidePin[] = [{ lat: o.restaurant.lat, lng: o.restaurant.lng, kind: 'pickup', label: o.restaurant.name }, { ...o.drop, kind: 'drop', label: o.drop.name }]
    if (o.courier?.position) p.push({ ...o.courier.position, kind: 'driver' })
    return p
  }, [o])

  if (!o) return <Screen><Header title={f.title} /><ActivityIndicator color={FOOD} style={{ marginTop: 32 }} /></Screen>

  const act = async (path: string, body: object = {}, done?: string) => {
    setBusy(true)
    try {
      const next = await api<FoodOrder>(`/v1/food/orders/${o.id}/${path}`, { body })
      setO(next)
      if (done) toast(done)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const cancel = () => Alert.alert(f.cancelOrder, f.cancelAsk, [
    { text: f.cancel, style: 'cancel' },
    { text: f.cancelOrder, style: 'destructive', onPress: () => act('cancel', {}, f.cancelled) },
  ])
  const reject = () => Alert.alert(f.reject, undefined, [
    { text: f.rejectWhy, onPress: () => act('reject', { reason: f.rejectWhy }) },
    { text: f.outOfStock, onPress: () => act('reject', { reason: f.outOfStock }) },
    { text: f.closingSoon, onPress: () => act('reject', { reason: f.closingSoon }) },
    { text: f.cancel, style: 'cancel' },
  ])
  const handBack = () => act('cancel', {}).then(() => router.back())

  const failed = ['rejected', 'cancelled', 'expired'].includes(o.status)
  const step = FOOD_STEPS.indexOf(o.status)
  const count = o.lines.reduce((a, l) => a + l.qty, 0)

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={o.reference} />
      <Card style={[s.statusCard, failed ? { backgroundColor: colors.danger } : o.status === 'delivered' ? { backgroundColor: colors.success } : null]}>
        <Text style={s.statusTitle}>{f.status[o.status]}</Text>
        <Text style={s.statusSub}>{o.restaurant.name}{o.etaMinutes && active ? ` · ${f.eta(o.etaMinutes)}` : ''}</Text>
        {o.cancelReason ? <Text style={s.statusSub}>{f.reason(o.cancelReason)}</Text> : null}
        {failed && o.as === 'customer' && o.payMethod !== 'cash' ? <Text style={s.statusSub}>{f.refunded(fmt(o.total))}</Text> : null}
      </Card>

      {!failed ? (
        <View style={s.steps}>
          {FOOD_STEPS.map((st, i) => (
            <View key={st} style={s.stepCol}>
              <View style={[s.stepDot, i <= step && { backgroundColor: FOOD, borderColor: FOOD }]}>
                {i < step || o.status === 'delivered' ? <Icon name="checkmark" size={12} color="#fff" /> : null}
              </View>
              <Text style={[s.stepText, i === step && { color: colors.text, fontWeight: '700' }]} numberOfLines={2}>{f.status[st]}</Text>
            </View>
          ))}
        </View>
      ) : null}

      {o.as === 'customer' && o.code ? (
        <Card style={s.codeCard}>
          <Text style={s.label}>{f.code}</Text>
          <Text style={s.code}>{o.code}</Text>
          <Text style={s.small}>{f.codeHint}</Text>
          {o.payMethod === 'cash' ? <Text style={s.strong}>{f.cashOrder(fmt(o.total))}</Text> : null}
        </Card>
      ) : null}

      {active ? <RideMap pins={pins} fitKey={o.status} /> : null}

      {o.courier ? (
        <Card style={s.row}>
          <View style={s.ic}><Icon name="bicycle" size={20} color={FOOD} /></View>
          <View style={{ flex: 1 }}>
            <Text style={s.strong}>{f.courier}: {o.courier.name}</Text>
            <Text style={s.small}>{o.courier.vehicle} · {o.courier.plate}</Text>
          </View>
        </Card>
      ) : active && o.status !== 'placed' ? <Text style={s.hint}>{o.as === 'restaurant' ? f.waitingCourier : f.findingCourier}</Text> : null}

      {/* Restaurant: move the order along. */}
      {o.as === 'restaurant' && active ? (
        <View style={{ gap: 8 }}>
          {o.status === 'placed' ? (
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button label={f.reject} variant="ghost" onPress={reject} disabled={busy} style={{ flex: 1 }} />
              <Button label={f.accept} onPress={() => act('accept')} disabled={busy} style={{ flex: 1, backgroundColor: colors.success }} />
            </View>
          ) : o.status === 'accepted' ? <Button label={f.startPreparing} onPress={() => act('preparing')} disabled={busy} style={{ backgroundColor: FOOD }} />
            : o.status === 'preparing' ? <Button label={f.markReady} onPress={() => act('ready')} disabled={busy} style={{ backgroundColor: FOOD }} /> : null}
          {o.status === 'accepted' ? <Button label={f.markReady} variant="ghost" onPress={() => act('ready')} disabled={busy} /> : null}
        </View>
      ) : null}

      {/* Courier: directions, pickup, the customer's code. */}
      {o.as === 'courier' && active ? (
        <Card style={{ gap: 10 }}>
          <Text style={s.strong}>{o.customerName} · {o.drop.name}</Text>
          {o.note ? <Text style={s.small}>“{o.note}”</Text> : null}
          {o.status === 'picked_up' ? (
            <>
              <Button label={f.toTheCustomer} variant="ghost" icon="navigate" onPress={() => Linking.openURL(directionsUrl(o.drop))} />
              {o.cashToCollect ? <Text style={[s.strong, { color: colors.success }]}>{f.collectCash(fmt(o.cashToCollect))}</Text> : null}
              <Text style={s.label}>{f.enterCode}</Text>
              <TextInput value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={4} style={s.codeInput}
                accessibilityLabel={f.enterCode} placeholder="••••" placeholderTextColor={colors.muted} />
              <Button label={f.deliver} onPress={() => act('deliver', { code })} disabled={busy || code.length !== 4} style={{ backgroundColor: colors.success }} />
            </>
          ) : (
            <>
              <Button label={f.toTheRestaurant} variant="ghost" icon="navigate" onPress={() => Linking.openURL(directionsUrl({ lat: o.restaurant.lat, lng: o.restaurant.lng }))} />
              {o.status !== 'ready' ? <Text style={s.small}>{f.waitReady}</Text> : null}
              <Button label={f.confirmPickup} onPress={() => act('pickup')} disabled={busy || o.status !== 'ready'} style={{ backgroundColor: FOOD }} />
              <Button label={f.handBack} variant="ghost" onPress={handBack} disabled={busy} />
            </>
          )}
        </Card>
      ) : null}

      <SectionTitle title={`${f.cart} · ${f.items(count)}`} />
      <Card style={{ gap: 8 }}>
        {o.lines.map((l, i) => (
          <View key={`${l.itemId}-${i}`} style={s.line}>
            <Text style={s.qty}>{l.qty}×</Text>
            <View style={{ flex: 1 }}>
              <Text style={s.strong}>{l.name}</Text>
              {l.extras.length ? <Text style={s.small}>+ {l.extras.map((e) => e.name).join(', ')}</Text> : null}
            </View>
            <Text style={s.strong}>{fmt(l.lineTotal)}</Text>
          </View>
        ))}
        <View style={s.sep} />
        {o.as === 'customer' ? (
          <>
            <Row label={f.subtotal} value={fmt(o.subtotal)} />
            <Row label={f.delivery} value={fmt(o.deliveryFee)} />
            <Row label={f.service} value={fmt(o.serviceFee)} />
            <Row label={f.total} value={fmt(o.total)} bold />
          </>
        ) : (
          <Row label={o.as === 'restaurant' ? f.youGet('') : f.fee('')} value={fmt(o.payout ?? 0)} bold />
        )}
        {o.note && o.as !== 'courier' ? <Text style={s.small}>“{o.note}”</Text> : null}
      </Card>

      {o.as === 'customer' && o.status === 'placed' ? <Button label={f.cancelOrder} variant="ghost" onPress={cancel} disabled={busy} /> : null}
    </Screen>
  )
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
      <Text style={[s.small, bold && { fontWeight: '800', color: colors.text }]}>{label}</Text>
      <Text style={[s.strong, bold && { fontSize: 16 }]}>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  statusCard: { backgroundColor: FOOD, gap: 4 },
  statusTitle: { color: '#fff', fontSize: 19, fontWeight: '800' },
  statusSub: { color: '#fff', opacity: 0.9, fontSize: 13.5 },
  steps: { flexDirection: 'row', justifyContent: 'space-between' },
  stepCol: { flex: 1, alignItems: 'center', gap: 4 },
  stepDot: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  stepText: { fontSize: 10.5, color: colors.muted, textAlign: 'center' },
  codeCard: { alignItems: 'center', gap: 4, backgroundColor: FOOD_SOFT },
  code: { fontSize: 38, fontWeight: '900', letterSpacing: 10, color: FOOD },
  label: { fontSize: 13, fontWeight: '700', color: colors.muted },
  small: { fontSize: 13, color: colors.muted },
  strong: { fontSize: 14.5, fontWeight: '700', color: colors.text },
  hint: { textAlign: 'center', color: colors.muted, fontSize: 13 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  ic: { width: 40, height: 40, borderRadius: 20, backgroundColor: FOOD_SOFT, alignItems: 'center', justifyContent: 'center' },
  codeInput: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, fontSize: 28, fontWeight: '800', letterSpacing: 12, textAlign: 'center', paddingVertical: 10, color: colors.text },
  line: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  qty: { fontSize: 14, fontWeight: '800', color: FOOD, minWidth: 26 },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: 2 },
})
