import { router } from 'expo-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { FoodHome, FoodOrder, FoodPayMethod, FoodQuote, FoodRestaurant, RidePlace, RidePoint } from '../../../shared/api'
import { RideMap, type RidePin } from '../../components/RideMap'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { cartLines, clearCart, FOOD, lineTotal, setQty, useCart } from '../../lib/food'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { newClientId } from '../../lib/rides'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** The order: quantities, where to bring it (the phone's location or a pin), a note, the server's price, then the PIN. */
export default function Checkout() {
  const t = useT()
  const f = t.food
  const { fail } = useMoqoqo()
  const { askPin } = useDialogs()
  const { here } = useHere()
  const cart = useCart()
  const [restaurant, setRestaurant] = useState<FoodRestaurant | null>(null)
  const [pinned, setPinned] = useState<RidePlace | null>(null)
  const [picking, setPicking] = useState(false)
  const [note, setNote] = useState('')
  const [quote, setQuote] = useState<FoodQuote | null>(null)
  const [busy, setBusy] = useState(false)
  const [payMethod, setPayMethod] = useState<FoodPayMethod>('ecocash')
  const [cash, setCash] = useState<{ enabled: boolean; max: number }>({ enabled: false, max: 0 })
  const clientId = useRef(newClientId())

  // Cash on delivery: switched on (and capped) in the portal.
  useEffect(() => {
    api<FoodHome>('/v1/food').then((h) => setCash({ enabled: h.cashEnabled, max: h.maxCashOrder })).catch(() => {})
  }, [])

  const restaurantId = cart?.restaurantId
  useEffect(() => {
    if (!restaurantId) return
    api<FoodRestaurant>(`/v1/food/restaurants/${restaurantId}`).then(setRestaurant).catch(fail)
  }, [restaurantId, fail])

  const drop: RidePlace | null = useMemo(() => pinned ?? (here ? { ...here, name: f.myLocation } : null), [pinned, here, f.myLocation])
  const lines = useMemo(() => (cart ? cartLines(cart) : []), [cart])
  const linesKey = JSON.stringify(lines)

  // Price on the server (menu prices, delivery fee, open/radius checks) whenever the cart or address changes.
  useEffect(() => {
    if (!restaurantId || !drop || !lines.length) return
    let alive = true
    api<FoodQuote>('/v1/food/quote', { body: { restaurantId, items: lines, drop: { lat: drop.lat, lng: drop.lng } } })
      .then((q) => alive && setQuote(q))
      .catch((e) => alive && fail(e))
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restaurantId, linesKey, drop?.lat.toFixed(4), drop?.lng.toFixed(4)])

  const pins = useMemo(() => {
    const p: RidePin[] = []
    if (restaurant) p.push({ lat: restaurant.lat, lng: restaurant.lng, kind: 'pickup', label: restaurant.name })
    if (drop) p.push({ ...drop, kind: 'drop', label: drop.name })
    return p
  }, [restaurant, drop])

  if (!cart) {
    return (
      <Screen style={{ gap: 12 }}>
        <Header title={f.checkout} />
        <Text style={s.empty}>{f.emptyCart}</Text>
        <Button label={f.title} onPress={() => router.replace('/food')} style={{ backgroundColor: FOOD }} />
      </Screen>
    )
  }

  const onPick = (pt: RidePoint) => {
    if (picking || !pinned) setPinned({ ...pt, name: f.pinned })
    setPicking(false)
  }

  const place = async () => {
    if (!quote || !drop || quote.problem) return
    // EcoCash: held with the PIN until delivery. Cash: nothing is taken now; the courier collects it at the door.
    const pin = payMethod === 'cash' ? undefined : await askPin({ label: f.pinLabel(fmt(quote.total)), amount: quote.total })
    if (payMethod !== 'cash' && !pin) return
    setBusy(true)
    try {
      const order = await api<FoodOrder>('/v1/food/orders', {
        body: { restaurantId: cart.restaurantId, items: lines, drop, note: note.trim() || undefined, payMethod, pin, clientId: clientId.current },
      })
      clientId.current = newClientId()
      clearCart()
      router.replace({ pathname: '/food/order/[id]', params: { id: order.id } })
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const cashTooBig = !!quote && quote.total > cash.max
  const ok = !!quote && !quote.problem && !!drop && !(payMethod === 'cash' && (cashTooBig || !cash.enabled))
  return (
    <Screen style={{ gap: 12 }} footer={(
      <View style={s.footer}>
        <Button label={busy ? '…' : f.placeOrder(fmt(quote?.total ?? 0))} onPress={place} disabled={!ok || busy} style={{ marginTop: 0, backgroundColor: FOOD }} />
      </View>
    )}>
      <Header title={f.checkout} />
      <SectionTitle title={cart.restaurantName} />
      <Card style={{ gap: 10 }}>
        {cart.lines.map((l) => (
          <View key={l.key} style={s.line}>
            <View style={{ flex: 1 }}>
              <Text style={s.lineName}>{l.name}</Text>
              {l.extras.length ? <Text style={s.small}>+ {l.extras.map((e) => e.name).join(', ')}</Text> : null}
              <Text style={s.small}>{fmt(lineTotal(l))}</Text>
            </View>
            <View style={s.stepper}>
              <Pressable accessibilityRole="button" accessibilityLabel="-" onPress={() => setQty(l.key, l.qty - 1)} style={s.stepBtn}><Icon name="remove" size={16} color={FOOD} /></Pressable>
              <Text style={s.qty}>{l.qty}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="+" onPress={() => setQty(l.key, l.qty + 1)} style={s.stepBtn}><Icon name="add" size={16} color={FOOD} /></Pressable>
            </View>
          </View>
        ))}
        <Pressable onPress={clearCart}><Text style={s.link}>{f.clear}</Text></Pressable>
      </Card>

      <SectionTitle title={f.deliverTo} />
      <RideMap pins={pins} onPick={onPick} fitKey={`${pinned?.lat ?? ''}`} />
      <Card style={s.point}>
        <View style={[s.dot, { backgroundColor: colors.danger }]} />
        <Text style={[s.lineName, { flex: 1 }]} numberOfLines={1}>{drop?.name ?? f.pinDrop}</Text>
        <Pressable accessibilityRole="button" onPress={() => setPicking(true)} hitSlop={8}><Text style={s.link}>{f.pickOnMap}</Text></Pressable>
      </Card>
      {picking || !drop ? <Text style={s.hint}>{f.pinDrop}</Text> : null}

      <Text style={s.label}>{f.note}</Text>
      <TextInput value={note} onChangeText={setNote} placeholder={f.notePlaceholder} placeholderTextColor={colors.muted} style={s.input} maxLength={300} multiline
        accessibilityLabel={f.note} />

      <Card style={{ gap: 6 }}>
        {!quote ? <ActivityIndicator color={FOOD} /> : (
          <>
            <Row label={f.subtotal} value={fmt(quote.subtotal)} />
            <Row label={`${f.delivery} · ${quote.distanceKm.toFixed(1)} km`} value={fmt(quote.deliveryFee)} />
            <Row label={f.service} value={fmt(quote.serviceFee)} />
            <View style={s.sep} />
            <Row label={f.total} value={fmt(quote.total)} bold />
            <Text style={s.small}>{f.eta(quote.etaMinutes)}</Text>
            {quote.problem ? <Text style={s.problem}>{quote.problem}</Text> : null}
          </>
        )}
      </Card>
      {cash.enabled ? (
        <>
          <Text style={s.label}>{f.payWith}</Text>
          <View style={s.payRow}>
            {(['ecocash', 'cash'] as const).map((m) => (
              <Pressable key={m} accessibilityRole="radio" accessibilityState={{ selected: payMethod === m }} onPress={() => setPayMethod(m)} style={[s.payChip, payMethod === m && s.payOn]}>
                <Icon name={m === 'cash' ? 'cash-outline' : 'wallet-outline'} size={16} color={payMethod === m ? '#fff' : FOOD} />
                <Text style={[s.payText, payMethod === m && { color: '#fff' }]}>{m === 'cash' ? f.payCash : f.payEcocash}</Text>
              </Pressable>
            ))}
          </View>
        </>
      ) : null}
      {payMethod === 'cash' && cashTooBig ? <Text style={s.problem}>{f.cashTooBig(fmt(cash.max))}</Text> : null}
      <Text style={s.note}>{payMethod === 'cash' ? f.cashHint : f.held}</Text>
    </Screen>
  )
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
      <Text style={[s.rowLabel, bold && { fontWeight: '800', color: colors.text }]}>{label}</Text>
      <Text style={[s.rowValue, bold && { fontSize: 17 }]}>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  payRow: { flexDirection: 'row', gap: 8 },
  payChip: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10, borderRadius: radius.pill, borderWidth: 1.5, borderColor: FOOD },
  payOn: { backgroundColor: FOOD },
  payText: { fontWeight: '700', fontSize: 13.5, color: FOOD },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 24 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  lineName: { fontSize: 15, fontWeight: '700', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  stepBtn: { width: 30, height: 30, borderRadius: 15, borderWidth: 1.5, borderColor: FOOD, alignItems: 'center', justifyContent: 'center' },
  qty: { fontSize: 15, fontWeight: '800', color: colors.text, minWidth: 16, textAlign: 'center' },
  link: { color: colors.primary, fontWeight: '700', fontSize: 13 },
  point: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  dot: { width: 12, height: 12, borderRadius: 6 },
  hint: { textAlign: 'center', color: colors.muted, fontSize: 13 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10, fontSize: 15, color: colors.text, backgroundColor: colors.surface, minHeight: 60 },
  rowLabel: { fontSize: 14, color: colors.muted },
  rowValue: { fontSize: 14.5, fontWeight: '700', color: colors.text },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: 4 },
  problem: { fontSize: 13.5, fontWeight: '700', color: colors.danger },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
})
