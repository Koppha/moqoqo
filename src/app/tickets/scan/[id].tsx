import { CameraView, useCameraPermissions } from 'expo-camera'
import { useLocalSearchParams } from 'expo-router'
import { useRef, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, TextInput, View } from 'react-native'
import type { TicketCheckResult } from '../../../../shared/api'
import { Button, Card, Header, Icon, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { FORM_MAX } from '../../../lib/layout'
import { ticketCode, TICKETS, whenLabel } from '../../../lib/tickets'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

/** Gate staff: scan each ticket's QR (or type its code). Valid tickets are checked in once; the screen says why not otherwise. */
export default function ScanTickets() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const k = t.tickets
  const { fail } = useMoqoqo()
  const [permission, requestPermission] = useCameraPermissions()
  const [result, setResult] = useState<TicketCheckResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [typed, setTyped] = useState('')
  const scanned = useRef(false)

  const check = async (raw: string) => {
    const code = ticketCode(raw)
    if (code.length < 4) return
    setBusy(true)
    try {
      setResult(await api<TicketCheckResult>('/v1/tickets/check', { body: { eventId: id, code } }))
      setTyped('')
    } catch (e) {
      scanned.current = false
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const onScan = ({ data }: { data: string }) => {
    if (scanned.current || busy || result) return
    if (!/^moqoqo:\/\/ticket\//i.test(data.trim())) return
    scanned.current = true
    void check(data)
  }
  const next = () => {
    setResult(null)
    scanned.current = false
  }

  const good = result?.result === 'valid'
  const tone = good ? colors.success : result?.result === 'used' ? '#D97706' : colors.danger
  return (
    <Screen>
      <Header title={k.scanTitle} />
      <View style={s.column}>
        {result ? (
          <Card style={[s.result, { borderColor: tone }]}>
            <View style={[s.badge, { backgroundColor: tone }]}><Icon name={good ? 'checkmark' : result.result === 'used' ? 'time' : 'close'} size={44} color="#fff" /></View>
            <Text style={[s.resultTitle, { color: tone }]}>{k.result[result.result]}</Text>
            {'ticket' in result ? (
              <>
                <Text style={s.detail}>{result.ticket.tier} · {result.ticket.holder}</Text>
                <Text style={s.code}>{result.ticket.code}</Text>
                {result.result === 'used' ? <Text style={s.detail}>{k.usedBefore(whenLabel(result.usedAt, t))}</Text> : null}
                {result.result === 'wrong_event' ? <Text style={s.detail}>{k.otherEvent(result.ticket.event.title)}</Text> : null}
              </>
            ) : null}
            <Button label={k.next} icon="scan" onPress={next} style={{ alignSelf: 'stretch', backgroundColor: TICKETS }} />
          </Card>
        ) : (
          <>
            {!permission ? <ActivityIndicator color={TICKETS} style={{ marginTop: 40 }} />
              : !permission.granted ? (
                <Card style={s.result}>
                  <Icon name="camera-outline" size={40} color={TICKETS} />
                  <Text style={s.detail}>{k.cameraNeeded}</Text>
                  <Button label={k.allowCamera} onPress={requestPermission} style={{ alignSelf: 'stretch', backgroundColor: TICKETS }} />
                </Card>
              ) : (
                <View style={s.cameraBox}>
                  <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={onScan} />
                  <View style={s.frame} pointerEvents="none" />
                </View>
              )}
            <Text style={s.hint}>{k.scanHint}</Text>
            <Text style={s.label}>{k.typeCode}</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput style={s.input} value={typed} onChangeText={(v) => setTyped(v.toUpperCase())} autoCapitalize="characters" autoCorrect={false}
                placeholder="TK-XXXXXXXX" placeholderTextColor={colors.muted} accessibilityLabel={k.typeCode} onSubmitEditing={() => check(typed)} maxLength={20} />
              <Button label={k.check} onPress={() => check(typed)} disabled={busy || ticketCode(typed).length < 4} style={{ marginTop: 0, backgroundColor: TICKETS }} />
            </View>
            {busy && <ActivityIndicator color={TICKETS} style={{ marginTop: 16 }} />}
          </>
        )}
      </View>
    </Screen>
  )
}

const s = StyleSheet.create({
  column: { width: '100%', maxWidth: FORM_MAX, alignSelf: 'center' },
  cameraBox: { width: '100%', aspectRatio: 1, borderRadius: radius.lg, overflow: 'hidden', backgroundColor: '#000', alignItems: 'center', justifyContent: 'center' },
  frame: { width: '64%', aspectRatio: 1, borderWidth: 3, borderColor: '#fff', borderRadius: radius.md },
  hint: { textAlign: 'center', color: colors.muted, marginTop: 12 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginTop: 20, marginBottom: 8 },
  input: { flex: 1, backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, height: 52, fontSize: 18, fontWeight: '700', letterSpacing: 2, textAlign: 'center', color: colors.text },
  result: { alignItems: 'center', gap: 8, paddingVertical: 28, borderWidth: 2 },
  badge: { width: 84, height: 84, borderRadius: 42, alignItems: 'center', justifyContent: 'center' },
  resultTitle: { fontSize: 22, fontWeight: '800', textAlign: 'center' },
  detail: { fontSize: 15, color: colors.text, textAlign: 'center' },
  code: { fontSize: 16, fontWeight: '700', color: colors.muted, letterSpacing: 2 },
})
