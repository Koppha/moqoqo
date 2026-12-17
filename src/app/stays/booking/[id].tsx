import { useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Alert, Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { StayBooking } from '../../../../shared/api'
import { QrCode } from '../../../components/QrCode'
import { Stars, StayStatus, stayStyles as ss } from '../../../components/Stays'
import { Button, Card, Header, Icon, Screen } from '../../../components/ui'
import { useLanguage, useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { fmt } from '../../../lib/format'
import { dayLabel, directionsUrl, STAYS, stayQr } from '../../../lib/stays'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors } from '../../../theme'

/** One booking: check-in code and QR, the stay, directions and call, cancel, report a problem, review after the stay. */
export default function StayBookingScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const k = useT().stays
  const { lang } = useLanguage()
  const { fail, toast } = useMoqoqo()
  const [b, setB] = useState<StayBooking | null>(null)
  const [busy, setBusy] = useState(false)
  const [reporting, setReporting] = useState(false)
  const [reason, setReason] = useState('')
  const [rating, setRating] = useState(0)
  const [comment, setComment] = useState('')

  useFocusEffect(useCallback(() => { api<StayBooking>(`/v1/stays/bookings/${id}`).then(setB).catch(fail) }, [id, fail]))

  if (!b) return <Screen><Header title={k.title} /><ActivityIndicator color={STAYS} style={{ marginTop: 32 }} /></Screen>

  const act = async (action: 'cancel' | 'dispute' | 'review', body: object, done: string) => {
    setBusy(true)
    try {
      setB(await api<StayBooking>(`/v1/stays/bookings/${b.id}/${action}`, { body }))
      toast(done)
      setReporting(false)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const cancel = () => Alert.alert(k.cancel, k.cancelConfirm(fmt(b.refundIfCancelled)), [
    { text: k.keep, style: 'cancel' },
    { text: k.cancel, style: 'destructive', onPress: () => void act('cancel', {}, k.cancelled) },
  ])
  const p = b.property

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={b.reference} />
      <View style={{ gap: 4 }}>
        <Text style={s.title}>{p.name}</Text>
        <Text style={ss.small}>{p.address || p.town}</Text>
        <StayStatus status={b.status} />
      </View>

      {b.code && (
        <Card style={{ alignItems: 'center', gap: 8 }}>
          <Text style={ss.h}>{k.yourCode}</Text>
          <QrCode value={stayQr(b.code)} size={200} label={k.yourCode} />
          <Text style={s.code} selectable>{b.code}</Text>
          <Text style={[ss.small, { textAlign: 'center' }]}>{k.codeHint}</Text>
        </Card>
      )}

      <Card style={{ gap: 6 }}>
        <Text style={ss.h}>{k.stay}</Text>
        <View style={ss.row}><Text style={ss.small}>{k.checkIn}</Text><Text style={ss.body}>{dayLabel(b.checkIn, lang)} · {p.checkInTime}</Text></View>
        <View style={ss.row}><Text style={ss.small}>{k.checkOut}</Text><Text style={ss.body}>{dayLabel(b.checkOut, lang)} · {p.checkOutTime}</Text></View>
        <View style={ss.row}><Text style={ss.small}>{k.rooms}</Text><Text style={ss.body}>{b.rooms} × {b.room.name}</Text></View>
        <View style={ss.row}><Text style={ss.small}>{k.guestsLabel}</Text><Text style={ss.body}>{b.guestName} · {k.guestsN(b.adults, b.children)}</Text></View>
        {b.requests ? <Text style={ss.small}>{b.requests}</Text> : null}
        <View style={ss.row}><Text style={ss.small}>{k.roomPrice} · {k.nights(b.nights)}</Text><Text style={ss.body}>{fmt(b.roomTotal)}</Text></View>
        {b.fee > 0 && <View style={ss.row}><Text style={ss.small}>{k.fee}</Text><Text style={ss.body}>{fmt(b.fee)}</Text></View>}
        <View style={ss.row}><Text style={ss.h}>{k.total}</Text><Text style={ss.h}>{fmt(b.total)}</Text></View>
        {b.refunded > 0 && <Text style={[ss.small, { color: colors.success }]}>{k.refunded(fmt(b.refunded))}</Text>}
        {b.resolution ? <Text style={ss.small}>{b.resolution}</Text> : null}
      </Card>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        {p.lat != null && p.lng != null && <Button label={k.directions} icon="navigate" variant="ghost" onPress={() => Linking.openURL(directionsUrl(p.lat!, p.lng!))} style={{ flex: 1, marginTop: 0 }} />}
        {p.phone && <Button label={k.callProperty} icon="call" variant="ghost" onPress={() => Linking.openURL(`tel:${p.phone!.replace(/\s/g, '')}`)} style={{ flex: 1, marginTop: 0 }} />}
      </View>

      {b.canCancel && (
        <Card style={{ gap: 6 }}>
          <Text style={ss.small}>{b.freeCancelUntil ? k.freeUntil(dayLabel(b.freeCancelUntil, lang)) : k.noFreeCancel}</Text>
          <Button label={k.cancel} variant="ghost" onPress={cancel} disabled={busy} style={{ marginTop: 0 }} />
        </Card>
      )}

      {b.status === 'confirmed' && !b.released && (reporting ? (
        <Card style={{ gap: 8 }}>
          <TextInput style={ss.input} value={reason} onChangeText={setReason} placeholder={k.reportPh} placeholderTextColor={colors.muted} accessibilityLabel={k.report} maxLength={300} />
          <Button label={k.report} onPress={() => act('dispute', { reason }, k.reported)} disabled={busy || reason.trim().length < 3} style={{ marginTop: 0, backgroundColor: colors.danger }} />
        </Card>
      ) : <Button label={k.report} icon="alert-circle-outline" variant="ghost" onPress={() => setReporting(true)} style={{ marginTop: 0 }} />)}

      {b.review && (
        <Card style={{ gap: 4 }}>
          <Text style={ss.h}>{k.yourReview}</Text>
          <Stars rating={b.review.rating} />
          {b.review.comment ? <Text style={ss.body}>{b.review.comment}</Text> : null}
        </Card>
      )}
      {b.canReview && (
        <Card style={{ gap: 8 }}>
          <Text style={ss.h}>{k.review}</Text>
          <View style={{ flexDirection: 'row', gap: 6 }}>
            {[1, 2, 3, 4, 5].map((i) => (
              <Pressable key={i} accessibilityRole="button" accessibilityLabel={`${i} / 5`} onPress={() => setRating(i)} hitSlop={4}>
                <Icon name={rating >= i ? 'star' : 'star-outline'} size={32} color="#F59E0B" />
              </Pressable>
            ))}
          </View>
          <TextInput style={ss.input} value={comment} onChangeText={setComment} placeholder={k.reviewPh} placeholderTextColor={colors.muted} accessibilityLabel={k.review} maxLength={500} />
          <Button label={k.sendReview} onPress={() => act('review', { rating, comment: comment.trim() || undefined }, k.thanks)} disabled={busy || rating < 1} style={{ marginTop: 0, backgroundColor: STAYS }} />
        </Card>
      )}
    </Screen>
  )
}

const s = StyleSheet.create({
  title: { color: colors.text, fontSize: 20, fontWeight: '800' },
  code: { fontSize: 28, fontWeight: '800', letterSpacing: 6, color: colors.text },
})
