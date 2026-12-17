import { CameraView, useCameraPermissions } from 'expo-camera'
import { useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { StayBlock, StayBooking, StayHost } from '../../../shared/api'
import { Sheet } from '../../components/Sheet'
import { DateStepper, StayStatus, stayStyles as ss } from '../../components/Stays'
import { Button, Card, Header, Icon, Screen } from '../../components/ui'
import { useLanguage, useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { addDays, dayLabel, STAYS, todayLs } from '../../lib/stays'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/**
 * The property side, for the merchant who owns a hotel, guest house or lodge: check guests in (QR or code), today's
 * arrivals and departures, upcoming stays, no-shows, closed dates and which room types take bookings.
 * GET /v1/stays/host returns properties: [] for merchants without a property.
 */
export default function StayHostScreen() {
  const k = useT().stays
  const { lang } = useLanguage()
  const { fail, toast } = useMoqoqo()
  const [host, setHost] = useState<StayHost | null>(null)
  const [code, setCode] = useState('')
  const [scanning, setScanning] = useState(false)
  const [busy, setBusy] = useState(false)
  const [permission, requestPermission] = useCameraPermissions()
  const scanned = useRef(false)
  const [cancelFor, setCancelFor] = useState<StayBooking | null>(null)
  const [why, setWhy] = useState('')
  const [blockFor, setBlockFor] = useState<string | null>(null)
  const [block, setBlock] = useState({ from: todayLs(), to: addDays(todayLs(), 1), roomId: null as string | null, reason: '' })

  const load = useCallback(() => api<StayHost>('/v1/stays/host').then(setHost).catch(fail), [fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true)
    try {
      await fn()
      if (done) toast(done)
      await load()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const checkIn = (raw: string) => run(async () => {
    const b = await api<StayBooking>('/v1/stays/host/check-in', { body: { code: raw.trim() } })
    setCode('')
    setScanning(false)
    toast(k.checkedIn(b.guestName, fmt(b.payout)))
  }).finally(() => { scanned.current = false })
  const onScan = ({ data }: { data: string }) => {
    if (scanned.current || busy || !/^moqoqo:\/\/stay\/\d{6}$/i.test(data.trim())) return
    scanned.current = true
    void checkIn(data)
  }
  const noShow = (b: StayBooking) => Alert.alert(k.noShow, k.noShowConfirm, [
    { text: k.back, style: 'cancel' },
    { text: k.noShow, style: 'destructive', onPress: () => void run(() => api(`/v1/stays/host/bookings/${b.id}/no_show`, { body: {} })) },
  ])

  if (!host) return <Screen><Header title={k.hostTitle} /><ActivityIndicator color={STAYS} style={{ marginTop: 32 }} /></Screen>
  if (!host.properties.length) return <Screen><Header title={k.hostTitle} /><Card><Text style={ss.body}>{k.noProperty}</Text></Card></Screen>

  const list = (title: string, items: StayBooking[], actions: boolean) => (
    <View style={{ gap: 8 }}>
      <Text style={ss.h}>{title} ({items.length})</Text>
      {items.length === 0 ? <Text style={ss.small}>{k.nothing}</Text> : items.map((b) => (
        <Card key={b.id} style={{ gap: 4 }}>
          <View style={ss.row}>
            <Text style={s.name} numberOfLines={1}>{b.guestName}</Text>
            <StayStatus status={b.status} />
          </View>
          <Text style={ss.small}>{b.reference} · {b.rooms} × {b.room.name} · {k.guestsN(b.adults, b.children)}</Text>
          <Text style={ss.small}>{dayLabel(b.checkIn, lang)} – {dayLabel(b.checkOut, lang)} · {k.nights(b.nights)} · {k.payout(fmt(b.payout))}</Text>
          {host.properties.length > 1 && <Text style={ss.small}>{b.property.name}</Text>}
          {b.guestPhone ? <Text style={ss.small}>{b.guestPhone}</Text> : null}
          {b.requests ? <Text style={[ss.small, { color: colors.text }]}>“{b.requests}”</Text> : null}
          {actions && b.status === 'confirmed' && (
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {b.checkIn <= todayLs() && <Button label={k.noShow} variant="ghost" onPress={() => noShow(b)} disabled={busy} style={{ flex: 1, marginTop: 4 }} />}
              <Button label={k.hostCancel} variant="ghost" onPress={() => { setWhy(''); setCancelFor(b) }} disabled={busy} style={{ flex: 1, marginTop: 4 }} />
            </View>
          )}
        </Card>
      ))}
    </View>
  )

  return (
    <Screen style={{ gap: 14 }}>
      <Header title={k.hostTitle} />

      <Card style={{ gap: 10 }}>
        <Text style={ss.h}>{k.checkInGuest}</Text>
        {scanning ? (
          !permission ? <ActivityIndicator color={STAYS} />
            : !permission.granted ? (
              <View style={{ gap: 8 }}>
                <Text style={ss.small}>{k.cameraNeeded}</Text>
                <Button label={k.allowCamera} onPress={requestPermission} style={{ marginTop: 0, backgroundColor: STAYS }} />
              </View>
            ) : (
              <View style={s.cameraBox}>
                <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={onScan} />
                <View style={s.frame} pointerEvents="none" />
              </View>
            )
        ) : <Button label={k.scan} icon="scan" onPress={() => setScanning(true)} style={{ marginTop: 0, backgroundColor: STAYS }} />}
        <Text style={ss.small}>{k.typeCode}</Text>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TextInput style={[ss.input, s.codeInput]} value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6}
            placeholder="000000" placeholderTextColor={colors.muted} accessibilityLabel={k.typeCode} onSubmitEditing={() => checkIn(code)} />
          <Button label={k.checkInBtn} onPress={() => checkIn(code)} disabled={busy || code.length !== 6} style={{ marginTop: 0, backgroundColor: STAYS }} />
        </View>
      </Card>

      {list(k.arrivals, host.arrivals, true)}
      {list(k.inHouse, host.inHouse, false)}
      {list(k.departures, host.departures, false)}
      {list(k.upcomingStays, host.upcoming, true)}

      {host.properties.map((p) => (
        <Card key={p.id} style={{ gap: 8 }}>
          <Text style={ss.h}>{p.name}</Text>
          <Text style={[ss.small, { fontWeight: '700' }]}>{k.rooms_}</Text>
          {p.rooms.map((r) => (
            <View key={r.id} style={ss.row}>
              <View style={{ flex: 1 }}>
                <Text style={ss.body}>{r.name} · {r.quantity}</Text>
                <Text style={ss.small}>{k.perNight(fmt(r.price))} · {r.enabled ? k.available : k.notTaking}</Text>
              </View>
              <Switch value={r.enabled} accessibilityLabel={`${r.name} ${k.available}`} trackColor={{ true: STAYS }} disabled={busy}
                onValueChange={(v) => void run(() => api(`/v1/stays/host/rooms/${r.id}`, { method: 'PUT', body: { enabled: v } }))} />
            </View>
          ))}
          <Text style={[ss.small, { fontWeight: '700', marginTop: 4 }]}>{k.closed}</Text>
          {p.blocks.length === 0 ? <Text style={ss.small}>{k.nothing}</Text> : p.blocks.map((b: StayBlock) => (
            <View key={b.id} style={ss.row}>
              <Text style={[ss.body, { flex: 1 }]}>
                {dayLabel(b.from, lang)} – {dayLabel(b.to, lang)} · {b.roomId ? p.rooms.find((r) => r.id === b.roomId)?.name : k.wholeProperty}{b.reason ? ` · ${b.reason}` : ''}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel={k.reopen} onPress={() => void run(() => api(`/v1/stays/host/blocks/${b.id}`, { method: 'DELETE' }))} hitSlop={8}>
                <Icon name="close-circle" size={22} color={colors.muted} />
              </Pressable>
            </View>
          ))}
          <Button label={k.closeDates} icon="calendar" variant="ghost" onPress={() => { setBlock({ from: todayLs(), to: addDays(todayLs(), 1), roomId: null, reason: '' }); setBlockFor(p.id) }} style={{ marginTop: 0 }} />
        </Card>
      ))}

      <Sheet title={k.hostCancel} visible={!!cancelFor} onClose={() => setCancelFor(null)} typing>
        <TextInput style={ss.input} value={why} onChangeText={setWhy} placeholder={k.hostCancelPh} placeholderTextColor={colors.muted} accessibilityLabel={k.hostCancelPh} maxLength={300} />
        <Button label={k.hostCancel} disabled={busy || why.trim().length < 3} style={{ backgroundColor: colors.danger }}
          onPress={() => { const b = cancelFor!; setCancelFor(null); void run(() => api(`/v1/stays/host/bookings/${b.id}/cancel`, { body: { reason: why.trim() } }), k.cancelled) }} />
      </Sheet>

      <Sheet title={k.closeDates} visible={!!blockFor} onClose={() => setBlockFor(null)} typing>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <DateStepper label={k.from_} value={block.from} onChange={(d) => setBlock((x) => ({ ...x, from: d, to: x.to <= d ? addDays(d, 1) : x.to }))} />
          <DateStepper label={k.to_} value={block.to} min={addDays(block.from, 1)} onChange={(d) => setBlock((x) => ({ ...x, to: d }))} />
        </View>
        <View style={s.wrap}>
          {[{ id: null as string | null, name: k.wholeProperty }, ...(host.properties.find((p) => p.id === blockFor)?.rooms ?? [])].map((r) => (
            <Pressable key={r.id ?? 'all'} accessibilityRole="radio" accessibilityState={{ selected: block.roomId === r.id }} onPress={() => setBlock((x) => ({ ...x, roomId: r.id }))} style={[ss.chip, block.roomId === r.id && ss.chipOn]}>
              <Text style={[ss.chipText, block.roomId === r.id && { color: '#fff' }]}>{r.name}</Text>
            </Pressable>
          ))}
        </View>
        <TextInput style={ss.input} value={block.reason} onChangeText={(v) => setBlock((x) => ({ ...x, reason: v }))} placeholder={k.reason} placeholderTextColor={colors.muted} accessibilityLabel={k.reason} maxLength={120} />
        <Button label={k.closeDates} disabled={busy} style={{ backgroundColor: STAYS }}
          onPress={() => { const propertyId = blockFor!; setBlockFor(null); void run(() => api('/v1/stays/host/blocks', { body: { propertyId, roomId: block.roomId, from: block.from, to: block.to, reason: block.reason.trim() || undefined } })) }} />
      </Sheet>
    </Screen>
  )
}

const s = StyleSheet.create({
  name: { color: colors.text, fontSize: 15, fontWeight: '700', flex: 1 },
  cameraBox: { width: '100%', aspectRatio: 1, borderRadius: radius.lg, overflow: 'hidden', backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' },
  frame: { width: '64%', aspectRatio: 1, borderWidth: 3, borderColor: '#fff', borderRadius: radius.md },
  codeInput: { flex: 1, fontSize: 18, fontWeight: '700', letterSpacing: 4, textAlign: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
})
