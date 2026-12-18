import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Linking, StyleSheet, Text, View } from 'react-native'
import type { RidePayRequestView } from '../../../../shared/api'
import { Button, Card, Header, Icon, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { fmt } from '../../../lib/format'
import { minutesUntil, RIDES, shareLink } from '../../../lib/rides'
import { useDialogs } from '../../../state/Dialogs'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

/**
 * "Pay for a ride": someone asked this person to pay (opened from the notification, the SMS link moqoqo://rides/pay/<token>,
 * or Rides). Shows who asked, the route, the ride type and the amount or cap. At booking, approving with the PIN takes
 * nothing now (charged when the trip ends, up to the cap); after a "PIN at the end" trip it pays the total now.
 */
export default function PayForRide() {
  const { token } = useLocalSearchParams<{ token: string }>()
  const t = useT()
  const r = t.rides
  const { fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const [v, setV] = useState<RidePayRequestView | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<RidePayRequestView>(`/v1/rides/pay/${token}`).then(setV), [token])
  useEffect(() => {
    load().catch((e) => { fail(e); router.replace('/rides') })
  }, [load, fail])
  // While approved and the trip is running, keep the status fresh.
  useEffect(() => {
    if (!v || (v.status !== 'asked' && v.status !== 'approved')) return
    const timer = setInterval(() => { load().catch(() => {}) }, 5000)
    return () => clearInterval(timer)
  }, [v, load])

  if (!v) return <Screen><Header title={r.payTitle} /><ActivityIndicator color={RIDES} style={{ marginTop: 32 }} /></Screen>
  const booking = v.kind === 'booking'
  const who = v.askedBy.split(' ')[0] || v.askedBy

  const approve = async () => {
    const pin = await askPin({ label: booking ? r.payApprovePin(fmt(v.cap)) : r.payPin(fmt(v.cap)), amount: booking ? undefined : v.cap })
    if (!pin) return
    setBusy(true)
    try {
      const next = await api<RidePayRequestView>(`/v1/rides/pay/${token}/approve`, { body: { pin } })
      setV(next)
      toast(booking ? r.payApproved : r.payPaid(fmt(next.paid)))
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const decline = async () => {
    setBusy(true)
    try {
      setV(await api<RidePayRequestView>(`/v1/rides/pay/${token}/decline`, { body: {} }))
      toast(r.payDeclined)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={r.payTitle} />
      <Card style={{ gap: 8 }}>
        <View style={s.row}>
          <View style={s.ic}><Icon name="people" size={22} color="#fff" /></View>
          <Text style={[s.title, { flex: 1 }]}>{r.payAsked(who)}</Text>
        </View>
        {v.riderName ? <Text style={s.small}>{r.payFor(v.riderName)}</Text> : null}
        <Line color={colors.success} text={v.pickup.name} />
        {v.stops.map((x, i) => <Line key={i} color={colors.warn} text={`${r.stop(i + 1)}: ${x.name}`} />)}
        <Line color={colors.danger} text={v.drop.name} />
        <Text style={s.small}>{v.rideTypeName} · {v.reference}</Text>
      </Card>

      <Card style={{ gap: 6 }}>
        {booking ? (
          <>
            <View style={s.line}><Text style={s.small}>{r.payEstimate}</Text><Text style={s.amt}>{fmt(v.estimate)}</Text></View>
            <View style={s.line}><Text style={s.small}>{r.payCap}</Text><Text style={s.amt}>{fmt(v.cap)}</Text></View>
          </>
        ) : (
          <View style={s.line}><Text style={s.small}>{r.payAmount}</Text><Text style={s.amt}>{fmt(v.cap)}</Text></View>
        )}
        {v.paid > 0 ? <View style={s.line}><Text style={s.small}>{r.payment.paid}</Text><Text style={s.amt}>{fmt(v.paid)}</Text></View> : null}
        <Text style={s.note}>{booking ? r.payBookingHint(fmt(v.cap)) : r.payAfterHint}</Text>
      </Card>

      <Text style={[s.status, v.status === 'short' || v.status === 'declined' || v.status === 'expired' ? { color: colors.danger } : null]}>
        {v.canDecide ? r.payEnds(minutesUntil(v.expiresAt)) : r.payStatus[v.status]}
      </Text>

      {v.canDecide ? (
        <>
          <Button label={booking ? r.payApprove : r.payNowBtn(fmt(v.cap))} onPress={approve} disabled={busy} style={{ backgroundColor: RIDES }} />
          <Button label={r.payDecline} variant="ghost" onPress={decline} disabled={busy} />
        </>
      ) : null}
      {v.sharePath ? <Button label={r.payLive} icon="map-outline" variant="ghost" onPress={() => Linking.openURL(shareLink(v.sharePath!))} /> : null}
    </Screen>
  )
}

function Line({ color, text }: { color: string; text: string }) {
  return (
    <View style={s.row}>
      <View style={[s.dot, { backgroundColor: color }]} /><Text style={s.place} numberOfLines={1}>{text}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  ic: { width: 40, height: 40, borderRadius: 20, backgroundColor: RIDES, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, fontWeight: '800', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18, marginTop: 4 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  place: { flex: 1, fontSize: 15, fontWeight: '600', color: colors.text },
  line: { flexDirection: 'row', justifyContent: 'space-between' },
  amt: { fontSize: 15, fontWeight: '800', color: colors.text },
  status: { textAlign: 'center', fontSize: 14, fontWeight: '700', color: RIDES, backgroundColor: '#F4EEFC', borderRadius: radius.md, padding: 10 },
})
