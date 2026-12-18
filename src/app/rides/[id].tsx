import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, Image, Linking, Pressable, Share, StyleSheet, Text, TextInput, View } from 'react-native'
import { RIDE_REPORT_REASONS, toMsisdn, type Ride, type RideMessage, type RidePayMethod, type RideReportReason } from '../../../shared/api'
import { ContactPickButton } from '../../components/ContactPickButton'
import { RideMap, type RidePin } from '../../components/RideMap'
import { Sheet, SheetOption } from '../../components/Sheet'
import { Avatar, Button, Card, Header, Icon, type IconName, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { ACTIVE_RIDE, authedImage, directionsUrl, km, minutesUntil, RIDES, shareLink, showNumber, timeLabel } from '../../lib/rides'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

const TIPS = [10, 20, 50]
const SWITCH_METHODS: { m: RidePayMethod; icon: IconName }[] = [
  { m: 'wallet_auto', icon: 'wallet-outline' }, { m: 'wallet_pin', icon: 'keypad-outline' }, { m: 'cash', icon: 'cash-outline' }, { m: 'payer', icon: 'people-outline' },
]

/**
 * One ride, for the passenger or the driver: live status (polled every 3 s while active), the map, the driver card with
 * the car photo, masked chat, share trip, SOS, then payment at the end, the receipt, tip, rating and reports.
 */
export default function RideScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const r = t.rides
  const { fail, toast, state } = useMoqoqo()
  const { askAmount, askPin } = useDialogs()
  const { here } = useHere()
  const [ride, setRide] = useState<Ride | null>(null)
  const [busy, setBusy] = useState(false)
  const [code, setCode] = useState('')
  const [stars, setStars] = useState(0)
  const [comment, setComment] = useState('')
  const [reporting, setReporting] = useState(false)
  const [reason, setReason] = useState<RideReportReason | null>(null)
  const [detail, setDetail] = useState('')
  const [chatOpen, setChatOpen] = useState(false)
  const [messages, setMessages] = useState<RideMessage[]>([])
  const [text, setText] = useState('')
  // Someone else pays: switching how to pay while waiting, and asking after a "PIN at the end" trip.
  const [switching, setSwitching] = useState(false)
  const [newMethod, setNewMethod] = useState<RidePayMethod>('wallet_auto')
  const [payerPhone, setPayerPhone] = useState('')
  const [askOpen, setAskOpen] = useState(false)
  const [, tick] = useState(0)

  const load = useCallback(() => api<Ride>(`/v1/rides/${id}`).then(setRide), [id])
  useEffect(() => {
    load().catch(fail)
  }, [load, fail])
  const active = !!ride && (ACTIVE_RIDE.includes(ride.status) || ride.paymentStatus === 'awaiting_pin' || ride.paymentStatus === 'pending')
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => { load().catch(() => {}) ; tick((n) => n + 1) }, 3000)
    return () => clearInterval(timer)
  }, [active, load])

  // Chat: only while the sheet is open (polled every 4 s).
  useEffect(() => {
    if (!chatOpen) return
    let alive = true
    const poll = () => api<RideMessage[]>(`/v1/rides/${id}/messages`).then((m) => alive && setMessages(m)).catch(() => {})
    poll()
    const timer = setInterval(poll, 4000)
    return () => { alive = false; clearInterval(timer) }
  }, [chatOpen, id])

  const pins = useMemo(() => {
    if (!ride) return []
    const p: RidePin[] = [{ ...ride.pickup, kind: 'pickup', label: ride.pickup.name }]
    ride.stops.forEach((x) => p.push({ ...x, kind: 'stop', label: x.name }))
    p.push({ ...ride.drop, kind: 'drop', label: ride.drop.name })
    if (ride.driver?.position) p.push({ ...ride.driver.position, kind: 'driver', label: ride.driver.vehicle.plate })
    return p
  }, [ride])

  if (!ride) return <Screen><Header title={r.title} /><ActivityIndicator color={RIDES} style={{ marginTop: 32 }} /></Screen>
  const driver = ride.as === 'driver'
  const live = ACTIVE_RIDE.includes(ride.status)
  const matched = ['accepted', 'arrived', 'in_trip'].includes(ride.status)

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
    await act('fare', { fare: amount })
  }

  const payEnd = async () => {
    const pin = await askPin({ label: r.payEndPin(fmt(ride.total)), amount: ride.total })
    if (pin) await act('pay', { pin }, r.paidThanks)
  }

  const tip = async (preset?: number) => {
    const amount = preset ?? await askAmount({ title: r.tip, balance: state.balance, recipient: { name: ride.driver?.name ?? r.title, subtitle: r.tipHint, icon: 'heart' } })
    if (!amount) return
    const pin = await askPin({ label: r.tipPin(fmt(amount)), amount })
    if (pin) await act('tip', { amount, pin }, r.tipped(fmt(amount)))
  }

  const sos = () => Alert.alert(r.sosTitle, r.sosBody, [
    { text: r.keep, style: 'cancel' },
    { text: r.callPolice, onPress: () => Linking.openURL('tel:123') },
    {
      text: r.sosYes, style: 'destructive', onPress: async () => {
        try {
          const res = await api<{ ok: true; contactTold: boolean }>(`/v1/rides/${ride.id}/sos`, { body: { at: here ?? undefined } })
          toast(r.sosSent(res.contactTold))
        } catch (e) { fail(e) }
      },
    },
  ])

  const share = () => {
    if (ride.sharePath) Share.share({ message: r.shareText(shareLink(ride.sharePath)) }).catch(() => {})
  }

  // ---------- someone else pays ----------
  const pr = ride.payRequest
  const payerMsisdn = toMsisdn(payerPhone)
  const shareRequest = () => {
    if (pr) Share.share({ message: r.shareRequestText(shareLink(pr.webPath), pr.appLink) }).catch(() => {})
  }
  const switchPay = async () => {
    let pin: string | undefined
    if (newMethod === 'wallet_auto') {
      const p = await askPin({ label: r.consentPin(fmt(ride.total)) })
      if (!p) return
      pin = p
    }
    await act('pay-method', { payMethod: newMethod, pin, payerMsisdn: newMethod === 'payer' ? payerMsisdn ?? undefined : undefined })
    setSwitching(false)
    setPayerPhone('')
  }
  const askAfter = async () => {
    if (!payerMsisdn) return
    await act('ask-payer', { payerMsisdn })
    setAskOpen(false)
    setPayerPhone('')
  }
  const waitingPayer = !driver && ride.status === 'awaiting_payer'
  const payerName = pr?.payerName ?? ''
  const phoneField = (
    <View style={s.phoneRow}>
      <Text style={s.prefix}>+266</Text>
      <TextInput style={s.phoneInput} value={payerPhone} onChangeText={(v) => setPayerPhone(v.replace(/[^\d+ ]/g, ''))} placeholder={r.payerNumber}
        placeholderTextColor={colors.muted} accessibilityLabel={r.payerNumber} keyboardType="phone-pad" maxLength={20} />
      <ContactPickButton onPick={(n) => setPayerPhone(n)} />
    </View>
  )

  const send = async (msg: string) => {
    const body = msg.trim()
    if (!body) return
    try {
      setMessages(await api<RideMessage[]>(`/v1/rides/${ride.id}/messages`, { body: { text: body } }))
      setText('')
    } catch (e) { fail(e) }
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

  const cancel = () => {
    const cost = ride.cancelCostNow ?? 0
    confirm(r.cancelTitle, cost > 0 ? r.cancelCosts(fmt(cost)) : r.cancelFree, r.cancelYes, () => act('cancel', {}))
  }

  const title = driver ? r.driverStatus[ride.status] : r.status[ride.status]
  const done = ride.status === 'completed'
  const payDue = ride.payDueAt ? minutesUntil(ride.payDueAt) : 0
  const lines: [string, number][] = [
    [r.fare, ride.fare], [r.stopsLine, ride.stopsFee], [r.waitingLine, ride.waiting], [r.tipLine, ride.tip], [r.cancelFeeLine, ride.cancelFee],
  ]

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={ride.reference} right={!driver && (matched || ride.status === 'requested') ? (
        <Pressable accessibilityRole="button" accessibilityLabel={r.sos} onPress={sos} style={s.sos}><Text style={s.sosText}>{r.sos}</Text></Pressable>
      ) : undefined} />
      <RideMap pins={pins} style={{ height: 240 }} fitKey={ride.status} />

      <Card style={{ gap: 6 }}>
        <Text style={s.status}>{title}</Text>
        {ride.status === 'scheduled' && ride.scheduledFor ? <Text style={s.small}>{r.bookedFor(timeLabel(ride.scheduledFor))}</Text> : null}
        {!driver && ride.status === 'requested' ? <Text style={s.small}>{r.expiresIn(minutesUntil(ride.expiresAt))}</Text> : null}
        {!driver && ride.status === 'accepted' && ride.driver?.etaMinutes ? <Text style={s.small}>{r.eta(ride.driver.etaMinutes)}</Text> : null}
        <RouteLine color={colors.success} text={ride.pickup.name} />
        {ride.stops.map((x, i) => <RouteLine key={i} color={colors.warn} text={`${r.stop(i + 1)}: ${x.name}`} />)}
        <RouteLine color={colors.danger} text={ride.drop.name} />
        <Text style={s.small}>
          {r.distance(km(ride.distanceKm), ride.durationMin ?? 0)} · {fmt(ride.total)} · {r.pay[ride.payMethod]}
          {driver && ride.payout != null ? ` · ${r.youGet(fmt(ride.payout))}` : ''}
        </Text>
        {ride.riderName ? <Text style={s.small}>{ride.riderMsisdn ? r.riderTo(ride.riderName, showNumber(ride.riderMsisdn)) : r.riderFor(ride.riderName)}</Text> : null}
        {!driver && ride.riderMsisdn && ride.riderName && matched ? <Text style={s.small}>{r.riderSent(ride.riderName)}</Text> : null}
        {ride.cancelReason ? <Text style={s.small}>{ride.cancelReason}</Text> : null}
      </Card>

      {/* The passenger's code: the driver needs it to start the trip. */}
      {!driver && ride.code ? (
        <Card style={s.codeCard}>
          <Text style={s.codeLabel}>{r.yourCode}</Text>
          <Text style={s.code} selectable>{ride.code.split('').join(' ')}</Text>
          <Text style={s.codeHint}>{r.codeHint}</Text>
        </Card>
      ) : null}

      {/* Driver card: who and which car (the front photo with the plate). Never the driver's documents. */}
      {!driver && ride.driver ? (
        <Card style={{ gap: 10 }}>
          {ride.driver.carPhoto && (matched || ride.status === 'completed') ? (
            <View>
              <Image source={authedImage(ride.driver.carPhoto)} style={s.carPhoto} resizeMode="cover" accessibilityLabel={r.carPhoto} />
              <Text style={[s.small, { marginTop: 6 }]}>{r.checkCar}</Text>
            </View>
          ) : null}
          <View style={s.person}>
            <Avatar name={ride.driver.name} size={52} photo={ride.driver.photo} />
            <View style={{ flex: 1 }}>
              <Text style={s.name}>{ride.driver.name}</Text>
              <Text style={s.small}>{ride.driver.vehicle.colour} {ride.driver.vehicle.make} {ride.driver.vehicle.model}</Text>
              <Text style={s.small}>{ride.driver.rating != null ? r.rating(ride.driver.rating.toFixed(1), ride.driver.trips) : r.newDriver}</Text>
            </View>
            <Text style={s.plate}>{ride.driver.vehicle.plate}</Text>
          </View>
          {matched ? (
            <View style={s.actions}>
              <Action icon="chatbubble-ellipses-outline" label={r.chat} onPress={() => setChatOpen(true)} />
              {ride.sharePath ? <Action icon="share-social-outline" label={r.share} onPress={share} /> : null}
            </View>
          ) : null}
        </Card>
      ) : null}

      {driver && ride.passenger ? (
        <Card style={{ gap: 10 }}>
          <View style={s.person}>
            <Avatar name={ride.riderName ?? ride.passenger.name} size={48} />
            <View style={{ flex: 1 }}>
              <Text style={s.name}>{ride.riderName ?? ride.passenger.name}</Text>
              {ride.passenger.rating != null ? <Text style={s.small}>★ {ride.passenger.rating.toFixed(1)}</Text> : null}
            </View>
            {live ? (
              <Pressable accessibilityRole="button" style={s.nav} onPress={() => Linking.openURL(directionsUrl(ride.status === 'in_trip' ? ride.drop : ride.pickup))}>
                <Icon name="navigate" size={16} color="#fff" /><Text style={s.navText}>{r.navigate}</Text>
              </Pressable>
            ) : null}
          </View>
          {matched ? <View style={s.actions}><Action icon="chatbubble-ellipses-outline" label={r.chat} onPress={() => setChatOpen(true)} /></View> : null}
        </Card>
      ) : null}

      {/* Someone else pays: waiting for them to approve, or they said no / didn't answer (pick another way, the trip is kept). */}
      {waitingPayer && pr ? (
        <Card style={{ gap: 8 }}>
          {pr.status === 'asked' ? (
            <>
              <Text style={s.name}>{r.waitingPayer(payerName)}</Text>
              <Text style={s.small}>{r.waitingPayerHint(minutesUntil(pr.expiresAt))}</Text>
              <Button label={r.shareRequest} icon="share-social-outline" onPress={shareRequest} style={{ marginTop: 0, backgroundColor: RIDES }} />
            </>
          ) : (
            <>
              <Text style={[s.name, { color: colors.danger }]}>{pr.status === 'declined' ? r.payerSaidNo(payerName) : r.payerNoAnswer(payerName)}</Text>
              <Text style={s.small}>{r.chooseOther(minutesUntil(ride.expiresAt))}</Text>
            </>
          )}
          {pr.status === 'asked' && !switching ? <Button label={r.askAgain} variant="ghost" onPress={() => setSwitching(true)} style={{ marginTop: 0 }} /> : null}
          {pr.status !== 'asked' || switching ? (
            <View style={{ gap: 8 }}>
              <View style={s.chips}>
                {SWITCH_METHODS.map(({ m, icon }) => (
                  <Pressable key={m} accessibilityRole="radio" accessibilityState={{ selected: newMethod === m }} onPress={() => setNewMethod(m)} style={[s.chip, newMethod === m && s.chipOn]}>
                    <Icon name={icon} size={15} color={newMethod === m ? '#fff' : RIDES} />
                    <Text style={[s.chipText, newMethod === m && { color: '#fff' }]}>{r.pay[m]}</Text>
                  </Pressable>
                ))}
              </View>
              {newMethod === 'payer' ? phoneField : null}
              {newMethod === 'payer' && payerPhone.trim() && !payerMsisdn ? <Text style={[s.small, { color: colors.danger }]}>{r.payerBadNumber}</Text> : null}
              <Button label={r.payThisWay} onPress={switchPay} disabled={busy || (newMethod === 'payer' && !payerMsisdn)} style={{ marginTop: 0, backgroundColor: RIDES }} />
            </View>
          ) : null}
        </Card>
      ) : null}

      {/* What to do next */}
      {!driver && ride.status === 'requested' && ride.pricing === 'offer' ? <Button label={r.raise} icon="trending-up" variant="ghost" onPress={raise} disabled={busy} /> : null}
      {!driver && ride.status === 'requested' && ride.sharePath ? <Button label={r.share} icon="share-social-outline" variant="ghost" onPress={share} /> : null}
      {!driver && ['awaiting_payer', 'scheduled', 'requested', 'accepted', 'arrived'].includes(ride.status) ? <Button label={r.cancel} variant="ghost" onPress={cancel} disabled={busy} /> : null}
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
      {driver && ride.status === 'in_trip' ? <Button label={r.complete} icon="flag" onPress={() => act('complete', {})} disabled={busy} style={{ backgroundColor: colors.success }} /> : null}
      {driver && ['accepted', 'arrived'].includes(ride.status) ? (
        <Button label={r.cantMake} variant="ghost" onPress={() => confirm(r.cantMakeTitle, r.cantMakeBody, r.cantMake, async () => {
          try {
            await api(`/v1/rides/${ride.id}/cancel`, { body: {} })
            router.replace('/rides/driver')
          } catch (e) { fail(e) }
        })} disabled={busy} />
      ) : null}

      {/* Payment at the end of the trip */}
      {!driver && ride.paymentStatus === 'awaiting_pin' ? (
        <Card style={s.payCard}>
          <Text style={s.payTitle}>{r.payEnd(fmt(ride.total))}</Text>
          <Text style={s.payHint}>{r.payEndHint(payDue)}</Text>
          <Button label={r.payEnd(fmt(ride.total))} onPress={payEnd} disabled={busy} variant="ghost" style={{ marginTop: 4 }} />
          {/* Or ask someone else to pay it, within the same time. */}
          {pr?.kind === 'after' && pr.status === 'asked' ? (
            <>
              <Text style={s.payHint}>{r.askPayWaiting(payerName)}</Text>
              <Button label={r.shareRequest} icon="share-social-outline" variant="ghost" onPress={shareRequest} style={{ marginTop: 0 }} />
            </>
          ) : null}
          <Button label={r.askPayAfter} icon="people-outline" variant="ghost" onPress={() => setAskOpen(true)} disabled={busy} style={{ marginTop: 0 }} />
        </Card>
      ) : null}
      {!driver && ride.paymentStatus === 'debt' ? <Card style={s.debt}><Text style={s.debtText}>{r.owedNote}</Text></Card> : null}
      {driver && ride.status === 'completed' && ride.payMethod === 'cash' ? <Card style={s.cash}><Text style={s.cashText}>{r.collectCash(fmt(ride.total))}</Text></Card> : null}
      {driver && ride.paymentStatus === 'awaiting_pin' ? <Text style={[s.small, { textAlign: 'center' }]}>{r.waitingPay}</Text> : null}

      {/* Receipt */}
      {ride.status === 'completed' || ride.cancelFee > 0 || ride.refunded > 0 ? (
        <Card style={{ gap: 6 }}>
          <Text style={s.name}>{r.receipt}</Text>
          {lines.filter(([label, v], i) => (done ? i === 0 || v > 0 : label === r.cancelFeeLine && v > 0)).map(([label, v]) => (
            <View key={label} style={s.line}><Text style={s.small}>{label}</Text><Text style={s.lineAmt}>{fmt(v)}</Text></View>
          ))}
          {ride.refunded > 0 ? <View style={s.line}><Text style={s.small}>{r.refundedLine}</Text><Text style={s.lineAmt}>−{fmt(ride.refunded)}</Text></View> : null}
          <View style={[s.line, s.totalLine]}><Text style={s.name}>{r.total}</Text><Text style={s.name}>{fmt(done ? ride.total + ride.tip - ride.refunded : ride.cancelFee - ride.refunded)}</Text></View>
          {ride.paidBy ? (
            <View style={s.line}><Text style={s.small}>{r.paidByLine(ride.paidBy.name)}</Text><Text style={s.lineAmt}>{fmt(ride.paidBy.amount)}</Text></View>
          ) : null}
          <Text style={s.small}>{ride.paymentStatus === 'paid' || ride.paymentStatus === 'cash' ? (ride.paidBy ? r.payment.paid : r.paidBy[ride.payMethod]) : r.payment[ride.paymentStatus]}</Text>
        </Card>
      ) : null}

      {/* Tip: all of it to the driver */}
      {!driver && ride.canTip ? (
        <Card style={{ gap: 8 }}>
          <Text style={s.name}>{r.tip}</Text>
          <Text style={s.small}>{r.tipHint}</Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {TIPS.map((n) => (
              <Pressable key={n} accessibilityRole="button" onPress={() => tip(n)} style={s.tipBtn}><Text style={s.tipText}>{fmt(n)}</Text></Pressable>
            ))}
            <Pressable accessibilityRole="button" onPress={() => tip()} style={s.tipBtn}><Icon name="create-outline" size={16} color={RIDES} /></Pressable>
          </View>
        </Card>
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

      {!['requested', 'scheduled'].includes(ride.status) ? (
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button label={r.report} icon="flag-outline" variant="ghost" onPress={() => { setReason(null); setReporting(true) }} style={{ flex: 1 }} />
          {!driver && ride.status === 'completed' ? <Button label={r.lostItem} icon="bag-handle-outline" variant="ghost" onPress={() => { setReason('lost_item'); setReporting(true) }} style={{ flex: 1 }} /> : null}
        </View>
      ) : null}

      <Sheet visible={reporting} title={r.reportTitle} onClose={() => setReporting(false)} typing>
        {RIDE_REPORT_REASONS.map((x) => (
          <SheetOption key={x} icon="alert-circle-outline" title={r.reasons[x]} subtitle="" selected={reason === x} onPress={() => setReason(x)} />
        ))}
        <TextInput style={[s.input, { marginTop: 8 }]} value={detail} onChangeText={setDetail} placeholder={r.reportDetail} placeholderTextColor={colors.muted} maxLength={1000} multiline />
        <Button label={r.reportSend} onPress={report} disabled={!reason} />
      </Sheet>

      <Sheet visible={askOpen} title={r.askPayAfter} onClose={() => setAskOpen(false)} typing>
        <Text style={s.small}>{r.askPayAfterHint(payDue)}</Text>
        <View style={{ marginTop: 8 }}>{phoneField}</View>
        {payerPhone.trim() && !payerMsisdn ? <Text style={[s.small, { color: colors.danger, marginTop: 4 }]}>{r.payerBadNumber}</Text> : null}
        <Button label={r.askPaySend} onPress={askAfter} disabled={busy || !payerMsisdn} style={{ backgroundColor: RIDES }} />
      </Sheet>

      {/* Masked chat: no phone numbers either way. */}
      <Sheet visible={chatOpen} title={r.chatTitle} onClose={() => setChatOpen(false)} typing>
        <Text style={s.small}>{r.chatHint}</Text>
        <View style={{ gap: 6, marginVertical: 10 }}>
          {messages.length ? messages.slice(-12).map((m) => (
            <View key={m.id} style={[s.bubble, m.mine ? s.mine : s.theirs]}>
              <Text style={[s.bubbleText, m.mine && { color: '#fff' }]}>{m.text}</Text>
            </View>
          )) : <Text style={[s.small, { textAlign: 'center' }]}>{r.noMessages}</Text>}
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
          {r.quick.map((q) => (
            <Pressable key={q} accessibilityRole="button" onPress={() => send(q)} style={s.quick}><Text style={s.quickText}>{q}</Text></Pressable>
          ))}
        </View>
        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <TextInput style={[s.input, { flex: 1 }]} value={text} onChangeText={setText} placeholder={r.chatPh} placeholderTextColor={colors.muted} accessibilityLabel={r.chatPh} maxLength={500} />
          <Pressable accessibilityRole="button" accessibilityLabel={r.send} onPress={() => send(text)} disabled={!text.trim()} style={[s.sendBtn, !text.trim() && { opacity: 0.4 }]}>
            <Icon name="send" size={18} color="#fff" />
          </Pressable>
        </View>
      </Sheet>
    </Screen>
  )
}

function RouteLine({ color, text }: { color: string; text: string }) {
  return (
    <View style={s.route}>
      <View style={[s.dot, { backgroundColor: color }]} /><Text style={s.place} numberOfLines={1}>{text}</Text>
    </View>
  )
}

function Action({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={s.action}>
      <Icon name={icon} size={18} color={RIDES} /><Text style={s.actionText}>{label}</Text>
    </Pressable>
  )
}

const s = StyleSheet.create({
  status: { fontSize: 20, fontWeight: '800', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  route: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  place: { flex: 1, fontSize: 15, fontWeight: '600', color: colors.text },
  sos: { backgroundColor: colors.danger, paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill },
  sosText: { color: '#fff', fontWeight: '800', fontSize: 13 },
  codeCard: { alignItems: 'center', gap: 4, backgroundColor: RIDES },
  codeLabel: { color: '#E9DDFB', fontSize: 13 },
  code: { color: '#fff', fontSize: 38, fontWeight: '800', letterSpacing: 6 },
  codeHint: { color: '#E9DDFB', fontSize: 12.5, textAlign: 'center' },
  carPhoto: { width: '100%', height: 170, borderRadius: radius.md, backgroundColor: colors.border },
  person: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  name: { fontSize: 16, fontWeight: '800', color: colors.text },
  plate: { fontSize: 14, fontWeight: '800', color: colors.text, borderWidth: 1.5, borderColor: colors.text, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  actions: { flexDirection: 'row', gap: 8 },
  action: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10, borderRadius: radius.pill, backgroundColor: '#F4EEFC' },
  actionText: { color: RIDES, fontWeight: '700', fontSize: 13.5 },
  nav: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#2563EB', paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill },
  navText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted },
  codeInput: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, height: 60, fontSize: 28, fontWeight: '800', letterSpacing: 10, textAlign: 'center', color: colors.text },
  payCard: { gap: 4, backgroundColor: RIDES },
  payTitle: { color: '#fff', fontSize: 20, fontWeight: '800' },
  payHint: { color: '#E9DDFB', fontSize: 13 },
  debt: { backgroundColor: '#FDECEC' },
  debtText: { color: colors.danger, fontSize: 13.5, fontWeight: '600' },
  cash: { backgroundColor: colors.successSoft },
  cashText: { color: colors.success, fontSize: 17, fontWeight: '800', textAlign: 'center' },
  line: { flexDirection: 'row', justifyContent: 'space-between' },
  lineAmt: { fontSize: 14, fontWeight: '600', color: colors.text },
  totalLine: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 6, marginTop: 2 },
  tipBtn: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 10, borderRadius: radius.pill, borderWidth: 1.5, borderColor: RIDES },
  tipText: { color: RIDES, fontWeight: '800', fontSize: 14 },
  stars: { flexDirection: 'row', gap: 8, justifyContent: 'center' },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, color: colors.text, backgroundColor: colors.surface },
  bubble: { maxWidth: '80%', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14 },
  mine: { alignSelf: 'flex-end', backgroundColor: RIDES },
  theirs: { alignSelf: 'flex-start', backgroundColor: colors.bg },
  bubbleText: { fontSize: 14.5, color: colors.text },
  quick: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: '#F4EEFC' },
  quickText: { color: RIDES, fontSize: 12.5, fontWeight: '600' },
  sendBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: RIDES, alignItems: 'center', justifyContent: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipOn: { backgroundColor: RIDES, borderColor: RIDES },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  phoneRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 12, backgroundColor: colors.surface },
  prefix: { fontSize: 15, fontWeight: '700', color: colors.muted },
  phoneInput: { flex: 1, fontSize: 15, color: colors.text, paddingVertical: 12 },
})
