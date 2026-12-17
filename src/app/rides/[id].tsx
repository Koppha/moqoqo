import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { RIDE_REPORT_REASONS, type Ride, type RideReportReason } from '../../../shared/api'
import { RideMap, type RidePin } from '../../components/RideMap'
import { Sheet, SheetOption } from '../../components/Sheet'
import { Avatar, Button, Card, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { ACTIVE_RIDE, directionsUrl, km, minutesUntil, RIDES } from '../../lib/rides'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** One ride, for the passenger or the driver: live status (polled every 3 s while active), the map, and what to do next. */
export default function RideScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const r = t.rides
  const { fail, toast, state } = useMoqoqo()
  const { askAmount, askPin } = useDialogs()
  const [ride, setRide] = useState<Ride | null>(null)
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState('')
  const [stars, setStars] = useState(0)
  const [comment, setComment] = useState('')
  const [reporting, setReporting] = useState(false)
  const [reason, setReason] = useState<RideReportReason | null>(null)
  const [detail, setDetail] = useState('')

  const load = useCallback(() => api<Ride>(`/v1/rides/${id}`).then(setRide), [id])
  useEffect(() => {
    load().catch(fail)
  }, [load, fail])
  const active = !!ride && ACTIVE_RIDE.includes(ride.status)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => { load().catch(() => {}) }, 3000)
    return () => clearInterval(timer)
  }, [active, load])

  const pins = useMemo(() => {
    if (!ride) return []
    const p: RidePin[] = [{ ...ride.pickup, kind: 'pickup', label: ride.pickup.name }, { ...ride.drop, kind: 'drop', label: ride.drop.name }]
    if (ride.driver?.position) p.push({ ...ride.driver.position, kind: 'driver', label: ride.driver.vehicle.plate })
    return p
  }, [ride])

  if (!ride) return <Screen><Header title={r.title} /><ActivityIndicator color={RIDES} style={{ marginTop: 32 }} /></Screen>
  const driver = ride.as === 'driver'

  const act = async (path: string, body: unknown = {}, done?: string) => {
    setBusy(true)
    try {
      setRide(await api<Ride>(`/v1/rides/${ride.id}/${path}`, { body }))
      if (done) toast(done)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const confirm = (title: string, body: string, yes: string, then: () => void) =>
    Alert.alert(title, body, [{ text: r.keep, style: 'cancel' }, { text: yes, style: 'destructive', onPress: then }])

  const raise = async () => {
    const amount = await askAmount({ title: r.raiseTitle, balance: state.balance, initial: ride.fare + 10, recipient: { name: r.title, subtitle: `${ride.pickup.name} → ${ride.drop.name}`, icon: 'car' } })
    if (!amount || amount <= ride.fare) return
    const pin = await askPin({ label: r.raiseLabel(fmt(amount - ride.fare)), amount: amount - ride.fare })
    if (!pin) return
    await act('fare', { fare: amount, pin })
  }

  const report = async () => {
    if (!reason) return
    try {
      await api(`/v1/rides/${ride.id}/report`, { body: { reason, detail: detail || undefined } })
      setReporting(false)
      setReason(null)
      setDetail('')
      toast(r.reportSent)
    } catch (e) {
      fail(e)
    }
  }

  const title = driver ? r.driverStatus[ride.status] : r.status[ride.status]

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={ride.reference} />
      <RideMap pins={pins} style={{ height: 240 }} />

      <Card style={{ gap: 6 }}>
        <Text style={s.status}>{title}</Text>
        {!driver && ride.status === 'requested' ? <Text style={s.small}>{r.expiresIn(minutesUntil(ride.expiresAt))}</Text> : null}
        {!driver && ride.status === 'accepted' && ride.driver?.etaMinutes ? <Text style={s.small}>{r.eta(ride.driver.etaMinutes)}</Text> : null}
        <View style={s.route}>
          <View style={[s.dot, { backgroundColor: colors.success }]} /><Text style={s.place} numberOfLines={1}>{ride.pickup.name}</Text>
        </View>
        <View style={s.route}>
          <View style={[s.dot, { backgroundColor: colors.danger }]} /><Text style={s.place} numberOfLines={1}>{ride.drop.name}</Text>
        </View>
        <Text style={s.small}>{r.distance(km(ride.distanceKm))} · {fmt(ride.fare)}{driver && ride.payout != null ? ` · ${r.youGet(fmt(ride.payout))}` : ''}</Text>
        {ride.status === 'cancelled' || ride.status === 'expired' ? <Text style={s.small}>{!driver ? r.fareBack(fmt(ride.fare)) : ''}{ride.cancelReason ? ` ${ride.cancelReason}` : ''}</Text> : null}
        {!driver && ride.status === 'completed' ? <Text style={s.small}>{r.paid(fmt(ride.fare))}</Text> : null}
      </Card>

      {/* The passenger's code: the driver needs it to start the trip. */}
      {!driver && ride.code ? (
        <Card style={s.codeCard}>
          <Text style={s.codeLabel}>{r.yourCode}</Text>
          <Text style={s.code} selectable>{ride.code.split('').join(' ')}</Text>
          <Text style={s.codeHint}>{r.codeHint}</Text>
        </Card>
      ) : null}

      {!driver && ride.driver ? (
        <Card style={s.person}>
          <Avatar name={ride.driver.name} size={52} photo={ride.driver.photo} />
          <View style={{ flex: 1 }}>
            <Text style={s.name}>{ride.driver.name}</Text>
            <Text style={s.small}>{ride.driver.vehicle.colour} {ride.driver.vehicle.make} {ride.driver.vehicle.model}</Text>
            <Text style={s.small}>{ride.driver.rating != null ? r.rating(ride.driver.rating.toFixed(1), ride.driver.trips) : r.newDriver}</Text>
          </View>
          <Text style={s.plate}>{ride.driver.vehicle.plate}</Text>
        </Card>
      ) : null}

      {driver && ride.passenger ? (
        <Card style={s.person}>
          <Avatar name={ride.passenger.name} size={48} />
          <View style={{ flex: 1 }}>
            <Text style={s.name}>{ride.passenger.name}</Text>
            {ride.passenger.rating != null ? <Text style={s.small}>★ {ride.passenger.rating.toFixed(1)}</Text> : null}
          </View>
          {active ? (
            <Pressable accessibilityRole="button" style={s.nav} onPress={() => Linking.openURL(directionsUrl(ride.status === 'in_trip' ? ride.drop : ride.pickup))}>
              <Icon name="navigate" size={16} color="#fff" /><Text style={s.navText}>{r.navigate}</Text>
            </Pressable>
          ) : null}
        </Card>
      ) : null}

      {/* What to do next */}
      {!driver && ride.status === 'requested' ? <Button label={r.raise} icon="trending-up" variant="ghost" onPress={raise} disabled={busy} /> : null}
      {!driver && ['requested', 'accepted', 'arrived'].includes(ride.status) ? (
        <Button label={r.cancel} variant="ghost" onPress={() => confirm(r.cancelTitle, r.cancelBody, r.cancelYes, () => act('cancel', {}, r.fareBack(fmt(ride.fare))))} disabled={busy} />
      ) : null}
      {!driver && ride.status === 'expired' ? <Button label={r.tryAgain} onPress={() => router.replace('/rides')} style={{ backgroundColor: RIDES }} /> : null}

      {driver && ride.status === 'accepted' ? <Button label={r.arrivedBtn} onPress={() => act('arrived')} disabled={busy} style={{ backgroundColor: RIDES }} /> : null}
      {driver && ['accepted', 'arrived'].includes(ride.status) ? (
        <Card style={{ gap: 8 }}>
          <Text style={s.label}>{r.enterCode}</Text>
          <TextInput style={s.codeInput} value={code} onChangeText={(v) => setCode(v.replace(/\D/g, '').slice(0, 4))} keyboardType="number-pad" maxLength={4}
            accessibilityLabel={r.enterCode} placeholder="• • • •" placeholderTextColor={colors.muted} />
          <Button label={r.start} onPress={() => act('start', { code })} disabled={busy || code.length !== 4} style={{ marginTop: 0, backgroundColor: RIDES }} />
        </Card>
      ) : null}
      {driver && ride.status === 'in_trip' ? <Button label={r.complete} icon="flag" onPress={() => act('complete', {}, r.youGet(fmt(ride.payout ?? 0)))} disabled={busy} style={{ backgroundColor: colors.success }} /> : null}
      {driver && ['accepted', 'arrived'].includes(ride.status) ? (
        <Button label={r.cantMake} variant="ghost" onPress={() => confirm(r.cantMakeTitle, r.cantMakeBody, r.cantMake, async () => {
          try {
            await api(`/v1/rides/${ride.id}/cancel`, { body: {} })
            router.replace('/rides/driver')
          } catch (e) { fail(e) }
        })} disabled={busy} />
      ) : null}

      {/* After the trip: rate each other */}
      {ride.canRate ? (
        <Card style={{ gap: 10 }}>
          <Text style={s.name}>{driver ? r.ratePassenger : r.rateDriver}</Text>
          <View style={s.stars}>
            {[1, 2, 3, 4, 5].map((n) => (
              <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n}`} onPress={() => setStars(n)} hitSlop={6}>
                <Icon name={n <= stars ? 'star' : 'star-outline'} size={34} color="#F59E0B" />
              </Pressable>
            ))}
          </View>
          <TextInput style={s.input} value={comment} onChangeText={setComment} placeholder={r.comment} placeholderTextColor={colors.muted} maxLength={300} />
          <Button label={r.sendRating} onPress={() => act('rate', { stars, comment: comment || undefined }, r.thanks)} disabled={!stars || busy} style={{ marginTop: 0 }} />
        </Card>
      ) : ride.myStars ? <Text style={[s.small, { textAlign: 'center' }]}>{r.rated(ride.myStars)}</Text> : null}

      {ride.status !== 'requested' ? <Button label={r.report} icon="flag-outline" variant="ghost" onPress={() => setReporting(true)} /> : null}
      {!driver ? <Text style={s.note}>{r.cashless}</Text> : null}

      <Sheet visible={reporting} title={r.reportTitle} onClose={() => setReporting(false)} typing>
        {RIDE_REPORT_REASONS.map((x) => (
          <SheetOption key={x} icon="alert-circle-outline" title={r.reasons[x]} subtitle="" selected={reason === x} onPress={() => setReason(x)} />
        ))}
        <TextInput style={[s.input, { marginTop: 8 }]} value={detail} onChangeText={setDetail} placeholder={r.reportDetail} placeholderTextColor={colors.muted} maxLength={1000} multiline />
        <Button label={r.reportSend} onPress={report} disabled={!reason} />
      </Sheet>
    </Screen>
  )
}

const s = StyleSheet.create({
  status: { fontSize: 20, fontWeight: '800', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  route: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  place: { flex: 1, fontSize: 15, fontWeight: '600', color: colors.text },
  codeCard: { alignItems: 'center', gap: 4, backgroundColor: RIDES },
  codeLabel: { color: '#D1D5DB', fontSize: 13 },
  code: { color: '#fff', fontSize: 38, fontWeight: '800', letterSpacing: 6 },
  codeHint: { color: '#D1D5DB', fontSize: 12.5, textAlign: 'center' },
  person: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  name: { fontSize: 16, fontWeight: '800', color: colors.text },
  plate: { fontSize: 14, fontWeight: '800', color: colors.text, borderWidth: 1.5, borderColor: colors.text, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  nav: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#2563EB', paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill },
  navText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted },
  codeInput: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, height: 60, fontSize: 28, fontWeight: '800', letterSpacing: 10, textAlign: 'center', color: colors.text },
  stars: { flexDirection: 'row', gap: 8, justifyContent: 'center' },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, color: colors.text, backgroundColor: colors.surface },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
})
