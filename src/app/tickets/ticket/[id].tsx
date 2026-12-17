import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import type { EventTicket } from '../../../../shared/api'
import { QrCode } from '../../../components/QrCode'
import { Button, Card, Header, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { fmt } from '../../../lib/format'
import { FORM_MAX } from '../../../lib/layout'
import { rangeLabel, TICKETS, whenLabel } from '../../../lib/tickets'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors } from '../../../theme'

/** One ticket: the QR code the gate scans, and its details. */
export default function TicketScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const k = t.tickets
  const { fail } = useMoqoqo()
  const [x, setX] = useState<EventTicket | null>(null)
  useEffect(() => { api<EventTicket>(`/v1/tickets/ticket/${id}`).then(setX).catch(fail) }, [id, fail])

  if (!x) return <Screen><Header title={k.myTickets} /><ActivityIndicator color={TICKETS} style={{ marginTop: 32 }} /></Screen>
  const valid = x.status === 'valid'
  return (
    <Screen>
      <Header title={x.event.title} />
      <View style={s.column}>
        <Card style={s.qrCard}>
          <Text style={s.event}>{x.event.title}</Text>
          <Text style={s.small}>{rangeLabel(x.event.startsAt, x.event.endsAt, t)}</Text>
          <Text style={s.small}>{x.event.mode === 'online' ? k.onlineEvent : x.event.venue}</Text>
          <View style={[s.qr, !valid && { opacity: 0.25 }]}>
            <QrCode value={x.qr} size={220} label={k.showAtGate} />
          </View>
          <Text style={[s.status, { color: valid ? colors.success : x.status === 'used' ? colors.muted : colors.danger }]}>{k.status[x.status]}</Text>
          {valid ? <Text style={s.hint}>{k.showAtGate}. {k.brightness}</Text> : null}
          {x.usedAt ? <Text style={s.hint}>{k.usedAt(whenLabel(x.usedAt, t))}</Text> : null}
          {x.status === 'refunded' ? <Text style={s.hint}>{k.refundedNote}</Text> : null}
        </Card>
        <Card style={{ gap: 2, marginTop: 12 }}>
          <Line label={k.code} value={x.code} />
          <Line label={k.tierLabel} value={`${x.tier} · ${fmt(x.price)}`} />
          <Line label={k.holder} value={x.holder} />
          <Line label={k.reference} value={x.orderReference} />
        </Card>
        <Button label={k.about} variant="ghost" onPress={() => router.push({ pathname: '/tickets/event/[id]', params: { id: x.event.id } })} />
      </View>
    </Screen>
  )
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View style={s.line}>
      <Text style={s.lineLabel}>{label}</Text>
      <Text style={s.lineValue} selectable>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  column: { width: '100%', maxWidth: FORM_MAX, alignSelf: 'center' },
  qrCard: { alignItems: 'center', gap: 4, paddingVertical: 20 },
  event: { color: colors.text, fontSize: 18, fontWeight: '800', textAlign: 'center' },
  small: { color: colors.muted, fontSize: 13, textAlign: 'center' },
  qr: { marginVertical: 14, padding: 12, backgroundColor: '#fff', borderRadius: 12 },
  status: { fontSize: 16, fontWeight: '800' },
  hint: { color: colors.muted, fontSize: 13, textAlign: 'center', marginTop: 4, paddingHorizontal: 12 },
  line: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  lineLabel: { color: colors.muted, fontSize: 14 },
  lineValue: { color: colors.text, fontSize: 14.5, fontWeight: '700', flexShrink: 1, textAlign: 'right' },
})
