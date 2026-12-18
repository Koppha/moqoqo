import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { MarketDeliveryQuote, MarketFulfilment, MarketOrder, MarketProductDetail, RidePlace } from '../../../../shared/api'
import { LocationPicker } from '../../../components/LocationPicker'
import { MARKET, ProductPhoto } from '../../../components/Market'
import { Button, Card, Header, Icon, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { fmt } from '../../../lib/format'
import { useLocalized } from '../../../lib/services'
import { useDialogs } from '../../../state/Dialogs'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** One item: photo, seller, description; choose how many and how to get it; pay with the PIN. */
export default function Product() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const m = t.market
  const loc = useLocalized()
  const { askPin } = useDialogs()
  const { fail, toast } = useMoqoqo()
  const [p, setP] = useState<MarketProductDetail | null>(null)
  const [qty, setQty] = useState(1)
  const [how, setHow] = useState<MarketFulfilment>('pickup')
  const [address, setAddress] = useState('')
  const [dropoff, setDropoff] = useState<RidePlace | null>(null)
  // The server's delivery quote, with the inputs it was for: a quote for another drop-off or quantity doesn't count.
  const [quoted, setQuoted] = useState<{ key: string; quote: MarketDeliveryQuote } | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const clientId = useRef(newClientId())

  useEffect(() => {
    api<MarketProductDetail>(`/v1/market/products/${id}`).then((x) => {
      setP(x)
      setHow(x.kind === 'digital' ? 'instant' : x.pickup ? 'pickup' : 'delivery')
    }).catch(fail)
  }, [id, fail])

  // Delivery: the fee to this drop-off comes from the server (fixed, or by distance from the shop).
  const delivering = how === 'delivery' && !!p?.delivery
  const quoteKey = delivering && dropoff && p ? `${p.id}:${qty}:${dropoff.lat.toFixed(5)},${dropoff.lng.toFixed(5)}` : null
  useEffect(() => {
    if (!quoteKey || !dropoff || !p) return
    let alive = true
    api<MarketDeliveryQuote>('/v1/market/delivery-quote', { body: { productId: p.id, quantity: qty, dropoff: { lat: dropoff.lat, lng: dropoff.lng } } })
      .then((x) => alive && setQuoted({ key: quoteKey, quote: x }))
      .catch((e) => alive && fail(e))
    return () => { alive = false }
    // quoteKey covers the product, quantity and drop-off.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey, fail])
  const quote = quoted && quoted.key === quoteKey ? quoted.quote : null

  if (!p) return <Screen><Header title={m.title} /><ActivityIndicator color={MARKET} style={{ marginTop: 32 }} /></Screen>
  const escrow = p.escrow
  const max = Math.min(20, p.stock ?? 20)
  const distance = p.deliveryPricing === 'distance'
  const total = how === 'delivery' ? (quote?.total ?? p.price * qty + (distance ? 0 : p.deliveryFee)) : p.price * qty
  const service = p.kind === 'service'
  const canBuy = p.stock !== 0 && (how !== 'delivery' || (!!dropoff && !!quote && quote.inRange))

  const buy = async () => {
    const pin = await askPin({ label: m.pinLabel(qty > 1 ? `${qty} × ${p.title}` : p.title, fmt(total)) })
    if (!pin) return
    setBusy(true)
    try {
      const o = await api<MarketOrder>('/v1/market/orders', { body: { productId: p.id, quantity: qty, fulfilment: how, address: how === 'delivery' ? address.trim() || undefined : undefined, dropoff: how === 'delivery' ? dropoff ?? undefined : undefined, note: note || undefined, pin, clientId: clientId.current } })
      clientId.current = newClientId()
      toast(m.bought)
      router.replace({ pathname: '/market/order/[id]', params: { id: o.id } })
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen style={{ gap: 12 }} footer={
      <View style={s.footer}>
        <Button label={p.stock === 0 ? m.soldOut : m.buy(fmt(total))} onPress={buy} disabled={!canBuy || busy} style={{ marginTop: 0, backgroundColor: MARKET }} />
      </View>
    }>
      <Header title={loc(p.categoryName)} />
      <ProductPhoto photo={p.photo} kind={p.kind} style={s.photo} />
      <View style={{ gap: 4 }}>
        <Text style={s.title}>{p.title}</Text>
        <Text style={s.price}>{fmt(p.price)}</Text>
        <Text style={s.small}>{p.seller.etlShop ? `✓ ${m.etlShop} · ` : ''}{m.by(p.seller.businessName ?? p.seller.name)}</Text>
        {p.stock != null ? <Text style={[s.small, p.stock === 0 && { color: colors.danger }]}>{p.stock === 0 ? m.soldOut : m.left(p.stock)}</Text> : null}
      </View>
      {p.description ? <Text style={s.body}>{p.description}</Text> : null}

      {p.stock !== 0 && (
        <>
          <Card style={{ gap: 10 }}>
            <Text style={s.label}>{m.quantity}</Text>
            <View style={s.stepper}>
              <Pressable accessibilityRole="button" accessibilityLabel="−" onPress={() => setQty(Math.max(1, qty - 1))} style={s.step}><Icon name="remove" size={20} color={MARKET} /></Pressable>
              <Text style={s.qty}>{qty}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="+" onPress={() => setQty(Math.min(max, qty + 1))} style={s.step}><Icon name="add" size={20} color={MARKET} /></Pressable>
            </View>
            <Text style={s.label}>{m.howToGet}</Text>
            {p.kind === 'digital' ? <Text style={s.body}>{m.instant}</Text> : (
              <>
                {p.pickup && <Option how={how} setHow={setHow} value="pickup" label={service ? m.pickupService : m.pickupGoods} sub={p.pickupAddress ? m.where(p.pickupAddress) : undefined} />}
                {p.delivery && <Option how={how} setHow={setHow} value="delivery" label={distance ? m.deliveryByDistance(fmt(p.deliveryFee), fmt(p.deliveryPerKm ?? 0)) : service ? m.deliveryService(fmt(p.deliveryFee)) : m.deliveryGoods(fmt(p.deliveryFee))} />}
              </>
            )}
            {how === 'delivery' && (
              <>
                <Text style={s.label}>{m.dropoff}</Text>
                <LocationPicker value={dropoff} onChange={setDropoff} color={MARKET} auto
                  other={p.shopAt ? { ...p.shopAt, kind: 'pickup', label: p.seller.businessName ?? p.seller.name } : undefined} />
                <TextInput style={s.input} value={address} onChangeText={setAddress} placeholder={m.directionsPh} placeholderTextColor={colors.muted} accessibilityLabel={m.address} maxLength={300} />
                {!dropoff ? null : !quote ? <Text style={s.small}>{m.quoting}</Text> : !quote.inRange ? (
                  <Text style={s.problem}>{m.tooFar(String(quote.maxKm ?? ''))}</Text>
                ) : (
                  <Text style={s.label}>{m.deliveryCharged(fmt(quote.fee), quote.distanceKm != null ? quote.distanceKm.toFixed(1) : null)}</Text>
                )}
              </>
            )}
            {p.kind !== 'digital' && (
              <TextInput style={s.input} value={note} onChangeText={setNote} placeholder={m.notePh} placeholderTextColor={colors.muted} accessibilityLabel={m.note} maxLength={300} />
            )}
          </Card>
          <Card style={{ gap: 6 }}>
            <View style={s.row}><Text style={s.label}>{m.total}</Text><Text style={s.total}>{fmt(total)}</Text></View>
            <Text style={s.small}>{escrow ? m.held : m.direct}</Text>
            {escrow ? <Text style={s.small}>{loc(p.notice)}</Text> : null}
          </Card>
        </>
      )}
    </Screen>
  )
}

function Option({ how, setHow, value, label, sub }: { how: MarketFulfilment; setHow: (v: MarketFulfilment) => void; value: MarketFulfilment; label: string; sub?: string }) {
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ selected: how === value }} onPress={() => setHow(value)} style={[s.option, how === value && s.optionOn]}>
      <Icon name={how === value ? 'radio-button-on' : 'radio-button-off'} size={22} color={how === value ? MARKET : colors.muted} />
      <View style={{ flex: 1 }}>
        <Text style={s.optionText}>{label}</Text>
        {sub ? <Text style={s.small}>{sub}</Text> : null}
      </View>
    </Pressable>
  )
}

const s = StyleSheet.create({
  photo: { width: '100%', aspectRatio: 4 / 3, borderRadius: radius.lg },
  title: { color: colors.text, fontSize: 20, fontWeight: '700' },
  price: { color: MARKET, fontSize: 22, fontWeight: '800' },
  small: { color: colors.muted, fontSize: 13 },
  body: { color: colors.text, fontSize: 15, lineHeight: 21 },
  label: { color: colors.text, fontSize: 14, fontWeight: '700' },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  step: { width: 40, height: 40, borderRadius: 20, borderWidth: 1, borderColor: '#FBCFE8', alignItems: 'center', justifyContent: 'center' },
  qty: { fontSize: 18, fontWeight: '700', color: colors.text, minWidth: 24, textAlign: 'center' },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border },
  optionOn: { borderColor: MARKET, backgroundColor: '#FDF2F8' },
  optionText: { color: colors.text, fontSize: 15, fontWeight: '600' },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 15, color: colors.text },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  total: { color: colors.text, fontSize: 18, fontWeight: '800' },
  problem: { color: colors.danger, fontSize: 13.5, fontWeight: '700' },
  footer: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: colors.bg },
})
