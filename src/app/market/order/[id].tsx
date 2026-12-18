import { useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Linking, StyleSheet, Text, TextInput, View } from 'react-native'
import type { MarketOrder } from '../../../../shared/api'
import { MARKET, OrderStatus, ProductPhoto } from '../../../components/Market'
import { Button, Card, Header, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { fmt } from '../../../lib/format'
import { directionsUrl } from '../../../lib/rides'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

/**
 * One order, for either side. Buyer: collection code or voucher codes, confirm, cancel (before the seller acts),
 * report a problem. Seller: mark ready / sent / done, take the buyer's code at collection, cancel (refunds the buyer).
 */
export default function Order() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const m = t.market
  const { fail, toast } = useMoqoqo()
  const [o, setO] = useState<MarketOrder | null>(null)
  const [text, setText] = useState('')
  const [mode, setMode] = useState<'dispute' | 'cancel' | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<MarketOrder>(`/v1/market/orders/${id}`).then(setO).catch(fail), [id, fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const act = async (action: string, body: Record<string, string> = {}, done?: string) => {
    setBusy(true)
    try {
      setO(await api<MarketOrder>(`/v1/market/orders/${id}/${action}`, { body }))
      setText('')
      setMode(null)
      if (done) toast(done)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  if (!o) return <Screen><Header title={m.myOrders} /><ActivityIndicator color={MARKET} style={{ marginTop: 32 }} /></Screen>
  const buyer = o.mine === 'buyer'
  const open = o.status === 'paid' || o.status === 'ready' || o.status === 'sent'
  const service = o.product.kind === 'service'

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={o.reference} />
      <Card style={s.head}>
        <ProductPhoto photo={o.product.photo} kind={o.product.kind} style={s.thumb} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={s.title}>{o.quantity > 1 ? `${o.quantity} × ` : ''}{o.product.title}</Text>
          <Text style={s.muted}>{buyer ? m.by(o.seller.businessName ?? o.seller.name) : m.buyer(o.buyer.name)}</Text>
          <View style={{ flexDirection: 'row' }}><OrderStatus status={o.status} toDo={!buyer && o.status === 'paid'} /></View>
        </View>
      </Card>

      <Card style={{ gap: 6 }}>
        <Row label={m.total} value={fmt(o.total)} bold />
        {!buyer && <Text style={s.muted}>{m.payout(fmt(o.payout), fmt(o.commission))}</Text>}
        {o.escrow && open ? <Text style={s.muted}>{m.held2}</Text> : null}
        {o.note ? <Text style={s.body}>{m.buyerNote(o.note)}</Text> : null}
        {o.releaseAt && o.escrow ? <Text style={s.muted}>{m.releaseOn(new Date(o.releaseAt).toLocaleDateString())}</Text> : null}
        {o.disputeReason ? <Text style={s.body}>{m.dispute}: {o.disputeReason}</Text> : null}
        {o.resolution ? <Text style={s.body}>{o.resolution}</Text> : null}
      </Card>

      {o.fulfilment === 'delivery' && (o.dropoff || o.address) ? (
        <Card style={{ gap: 6 }}>
          <Text style={s.label}>{m.dropoff}</Text>
          {o.dropoff ? <Text style={s.body}>{o.dropoff.name || m.dropPinned}</Text> : null}
          {o.address ? <Text style={s.body}>{o.address}</Text> : null}
          <Text style={s.muted}>{m.deliveryCharged(fmt(o.deliveryFee), o.distanceKm != null ? o.distanceKm.toFixed(1) : null)}</Text>
          {o.dropoff ? (
            <Button label={m.openMaps} icon="navigate" variant="ghost" onPress={() => Linking.openURL(directionsUrl(o.dropoff!))} style={{ marginTop: 4 }} />
          ) : null}
        </Card>
      ) : null}

      {buyer && o.pickupCode ? (
        <Card style={{ alignItems: 'center', gap: 4 }}>
          <Text style={s.label}>{m.yourCode}</Text>
          <Text style={s.code} selectable accessibilityLabel={o.pickupCode.split('').join(' ')}>{o.pickupCode}</Text>
          <Text style={s.muted}>{m.codeHint}</Text>
        </Card>
      ) : null}
      {buyer && o.vouchers?.length ? (
        <Card style={{ gap: 6 }}>
          <Text style={s.label}>{m.vouchers}</Text>
          {o.vouchers.map((c) => <Text key={c} style={s.voucher} selectable>{c}</Text>)}
        </Card>
      ) : null}

      {/* Buyer */}
      {buyer && (o.status === 'ready' || o.status === 'sent') && mode === null && (
        <>
          <Button label={m.confirm} onPress={() => act('confirm', {}, m.confirmed)} disabled={busy} style={{ backgroundColor: MARKET }} />
          {o.escrow && <Button label={m.dispute} variant="ghost" onPress={() => setMode('dispute')} disabled={busy} />}
        </>
      )}
      {buyer && o.status === 'paid' && mode === null && <Button label={m.cancel} variant="ghost" onPress={() => setMode('cancel')} disabled={busy} />}

      {/* Seller */}
      {!buyer && o.status === 'paid' && mode === null && (
        <Button label={o.fulfilment === 'pickup' ? m.markReady : service ? m.markDone : m.markSent} onPress={() => act('ready')} disabled={busy} style={{ backgroundColor: MARKET }} />
      )}
      {!buyer && o.fulfilment === 'pickup' && (o.status === 'paid' || o.status === 'ready') && mode === null && (
        <Card style={{ gap: 8 }}>
          <Text style={s.label}>{m.enterCode}</Text>
          <TextInput style={s.input} value={text} onChangeText={(v) => setText(v.replace(/\D/g, '').slice(0, 6))} keyboardType="number-pad" maxLength={6} accessibilityLabel={m.enterCode} placeholder="000000" placeholderTextColor={colors.muted} />
          <Button label={m.handOver} onPress={() => act('collect', { code: text }, m.handedOver)} disabled={busy || text.length !== 6} style={{ marginTop: 0 }} />
        </Card>
      )}
      {!buyer && open && mode === null && <Button label={m.cancel} variant="ghost" onPress={() => setMode('cancel')} disabled={busy} />}

      {mode && (
        <Card style={{ gap: 8 }}>
          <Text style={s.label}>{mode === 'dispute' ? m.dispute : m.cancel}</Text>
          <TextInput style={[s.input, { height: 80, textAlignVertical: 'top', paddingTop: 10 }]} multiline value={text} onChangeText={setText} maxLength={300}
            placeholder={mode === 'dispute' ? m.disputePh : m.cancelReason} placeholderTextColor={colors.muted} accessibilityLabel={mode === 'dispute' ? m.disputePh : m.cancelReason} />
          <Button label={mode === 'dispute' ? m.send : m.cancel} onPress={() => act(mode, { reason: text }, mode === 'dispute' ? m.disputed : m.cancelled)}
            disabled={busy || (mode === 'dispute' && text.trim().length < 3)} style={{ marginTop: 0 }} />
          <Button label={t.common.back} variant="ghost" onPress={() => { setMode(null); setText('') }} style={{ marginTop: 0 }} />
        </Card>
      )}
    </Screen>
  )
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
      <Text style={s.body}>{label}</Text>
      <Text style={[s.body, bold && { fontWeight: '800' }]}>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  head: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  thumb: { width: 72, height: 72, borderRadius: radius.md },
  title: { color: colors.text, fontSize: 16, fontWeight: '700' },
  muted: { color: colors.muted, fontSize: 13 },
  body: { color: colors.text, fontSize: 15 },
  label: { color: colors.text, fontSize: 14, fontWeight: '700' },
  code: { color: MARKET, fontSize: 36, fontWeight: '800', letterSpacing: 6 },
  voucher: { color: colors.text, fontSize: 18, fontWeight: '700', fontFamily: 'monospace', backgroundColor: '#FDF2F8', padding: 10, borderRadius: radius.md },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 18, color: colors.text },
})
