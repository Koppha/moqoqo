import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { TicketEvent, TicketOrder, TicketReportReason, TicketTier } from '../../../../shared/api'
import { Sheet } from '../../../components/Sheet'
import { Button, Card, Header, Icon, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { fmt } from '../../../lib/format'
import { dayLabel, EventImage, rangeLabel, TICKETS, TICKETS_SOFT } from '../../../lib/tickets'
import { useDialogs } from '../../../state/Dialogs'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
const REASONS: TicketReportReason[] = ['cancelled', 'fraudulent', 'spam', 'other']

/** One event: picture, when and where, about; choose how many of each ticket type; pay with the PIN. */
export default function EventScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const k = t.tickets
  const { askPin } = useDialogs()
  const { fail, toast } = useMoqoqo()
  const [e, setE] = useState<TicketEvent | null>(null)
  const [qty, setQty] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const [reporting, setReporting] = useState(false)
  const [reason, setReason] = useState<TicketReportReason>('cancelled')
  const [note, setNote] = useState('')
  const clientId = useRef(newClientId())

  useEffect(() => {
    api<TicketEvent>(`/v1/tickets/events/${id}`).then(setE).catch(fail)
  }, [id, fail])

  if (!e) return <Screen><Header title={k.title} /><ActivityIndicator color={TICKETS} style={{ marginTop: 32 }} /></Screen>
  const limits = { max: e.maxPerOrder, fee: e.feePerOrder }
  const count = Object.values(qty).reduce((a, b) => a + b, 0)
  const subtotal = e.tiers.reduce((a, tier) => a + tier.price * (qty[tier.id] ?? 0), 0)
  const total = subtotal + (count ? limits.fee : 0)
  const selling = e.status === 'active' && e.tiers.some((x) => x.state === 'on_sale')

  const step = (tier: TicketTier, d: number) => {
    const now = qty[tier.id] ?? 0
    const next = Math.max(0, Math.min(tier.left, now + d))
    if (d > 0 && count >= limits.max) return toast(k.maxNote(limits.max))
    setQty({ ...qty, [tier.id]: next })
  }

  const buy = async () => {
    const pin = await askPin({ amount: total, label: k.pinLabel(count, e.title) })
    if (!pin) return
    setBusy(true)
    try {
      const items = Object.entries(qty).filter(([, n]) => n > 0).map(([tierId, quantity]) => ({ tierId, quantity }))
      const o = await api<TicketOrder>('/v1/tickets/orders', { body: { eventId: e.id, items, pin, clientId: clientId.current } })
      clientId.current = newClientId()
      toast(k.bought(o.tickets.length))
      router.replace(o.tickets.length === 1 ? { pathname: '/tickets/ticket/[id]', params: { id: o.tickets[0].id } } : '/tickets/mine')
    } catch (err) {
      fail(err)
      api<TicketEvent>(`/v1/tickets/events/${id}`).then(setE).catch(() => {})
    } finally {
      setBusy(false)
    }
  }

  const rate = async (stars: number) => {
    try {
      setE(await api<TicketEvent>(`/v1/tickets/events/${e.id}/rate`, { body: { stars } }))
      toast(k.rated)
    } catch (err) {
      fail(err)
    }
  }

  const report = async () => {
    try {
      await api(`/v1/tickets/events/${e.id}/report`, { body: { reason, note: note.trim() || undefined } })
      setReporting(false)
      setNote('')
      toast(k.reported)
    } catch (err) {
      fail(err)
    }
  }

  return (
    <Screen style={{ gap: 12 }} footer={selling ? (
      <View style={s.footer}>
        <Button label={count ? k.buy(fmt(total)) : k.pickTickets} onPress={buy} disabled={!count || busy} style={{ marginTop: 0, backgroundColor: TICKETS }} />
      </View>
    ) : undefined}>
      <Header title={k.title} />
      <EventImage uri={e.image} style={s.image} />
      <View style={{ gap: 6 }}>
        <Text style={s.title}>{e.title}</Text>
        {e.status === 'cancelled' ? <Text style={[s.small, { color: colors.danger, fontWeight: '700' }]}>{k.cancelled}</Text> : null}
        <View style={s.row}><Icon name="calendar-outline" size={16} color={TICKETS} /><Text style={s.meta}>{rangeLabel(e.startsAt, e.endsAt, t)}</Text></View>
        <View style={s.row}><Icon name={e.mode === 'online' ? 'globe-outline' : 'location-outline'} size={16} color={TICKETS} /><Text style={s.meta}>{e.mode === 'online' ? k.onlineEvent : e.venue}</Text></View>
        <View style={s.row}><Icon name="person-outline" size={16} color={TICKETS} /><Text style={s.meta}>{k.by(e.organiser)}</Text></View>
        {e.rating ? <Text style={s.small}>{k.rating(e.rating.average, e.rating.count)}</Text> : null}
        {e.limited && !e.soldOut ? <Text style={[s.small, { color: TICKETS, fontWeight: '700' }]}>{k.limited}</Text> : null}
      </View>

      {e.gateStaff ? <Button label={k.gate} icon="scan" variant="ghost" onPress={() => router.push({ pathname: '/tickets/scan/[id]', params: { id: e.id } })} /> : null}

      {e.description ? (
        <Card style={{ gap: 6 }}>
          <Text style={s.label}>{k.about}</Text>
          <Text style={s.body}>{e.description}</Text>
        </Card>
      ) : null}

      {e.status === 'active' && e.tiers.length > 0 && (
        <Card style={{ gap: 4 }}>
          <Text style={s.label}>{k.choose}</Text>
          {e.tiers.map((tier, i) => (
            <View key={tier.id} style={[s.tier, i > 0 && s.tierLine]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.tierName}>{tier.name}</Text>
                <Text style={s.tierPrice}>{fmt(tier.price)}</Text>
                <Text style={[s.small, tier.state === 'sold_out' && { color: colors.danger }]}>
                  {tier.state === 'sold_out' ? k.soldOut
                    : tier.state === 'not_yet' ? k.notYet(dayLabel(tier.saleStarts, t))
                      : tier.state === 'ended' ? k.ended
                        : `${k.onSaleUntil(dayLabel(tier.saleEnds, t))}${tier.left < 50 ? ` · ${k.left(tier.left)}` : ''}`}
                </Text>
              </View>
              {tier.state === 'on_sale' && (
                <View style={s.stepper}>
                  <Pressable accessibilityRole="button" accessibilityLabel={`− ${tier.name}`} onPress={() => step(tier, -1)} style={s.step} disabled={!qty[tier.id]}>
                    <Icon name="remove" size={18} color={qty[tier.id] ? TICKETS : colors.muted} />
                  </Pressable>
                  <Text style={s.qty}>{qty[tier.id] ?? 0}</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel={`+ ${tier.name}`} onPress={() => step(tier, 1)} style={s.step}>
                    <Icon name="add" size={18} color={TICKETS} />
                  </Pressable>
                </View>
              )}
            </View>
          ))}
          <Text style={[s.small, { marginTop: 6 }]}>{k.maxNote(limits.max)}{limits.fee > 0 ? ` · ${k.fee(fmt(limits.fee))}` : ''}</Text>
          {count > 0 ? <View style={[s.row, { justifyContent: 'space-between', marginTop: 8 }]}><Text style={s.label}>{k.total}</Text><Text style={s.total}>{fmt(total)}</Text></View> : null}
        </Card>
      )}

      {e.canRate && (
        <Card style={{ gap: 8 }}>
          <Text style={s.label}>{k.rate}</Text>
          <View style={[s.row, { gap: 10 }]}>
            {[1, 2, 3, 4, 5].map((n) => (
              <Pressable key={n} accessibilityRole="button" accessibilityLabel={`${n} ★`} onPress={() => rate(n)} hitSlop={6}>
                <Icon name={(e.myRating ?? 0) >= n ? 'star' : 'star-outline'} size={30} color="#F59E0B" />
              </Pressable>
            ))}
          </View>
        </Card>
      )}

      <Pressable accessibilityRole="button" onPress={() => setReporting(true)} style={[s.row, { alignSelf: 'center', paddingVertical: 10 }]}>
        <Icon name="flag-outline" size={16} color={colors.muted} />
        <Text style={s.small}>{k.report}</Text>
      </Pressable>

      <Sheet typing visible={reporting} title={k.reportTitle} onClose={() => setReporting(false)}>
        <View style={{ gap: 8 }}>
          {REASONS.map((r) => (
            <Pressable key={r} accessibilityRole="radio" accessibilityState={{ selected: reason === r }} onPress={() => setReason(r)} style={[s.option, reason === r && s.optionOn]}>
              <Icon name={reason === r ? 'radio-button-on' : 'radio-button-off'} size={20} color={reason === r ? TICKETS : colors.muted} />
              <Text style={s.optionText}>{k.reasons[r]}</Text>
            </Pressable>
          ))}
          <TextInput style={s.input} value={note} onChangeText={setNote} placeholder={k.reportNote} placeholderTextColor={colors.muted} maxLength={500} accessibilityLabel={k.reportNote} />
          <Button label={k.reportSend} onPress={report} style={{ backgroundColor: TICKETS }} />
        </View>
      </Sheet>
    </Screen>
  )
}

const s = StyleSheet.create({
  image: { width: '100%', aspectRatio: 16 / 9, borderRadius: radius.lg },
  title: { color: colors.text, fontSize: 22, fontWeight: '800' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  meta: { color: colors.text, fontSize: 14.5, flexShrink: 1 },
  small: { color: colors.muted, fontSize: 13 },
  body: { color: colors.text, fontSize: 15, lineHeight: 21 },
  label: { color: colors.text, fontSize: 15, fontWeight: '800' },
  tier: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10 },
  tierLine: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  tierName: { color: colors.text, fontSize: 15, fontWeight: '700' },
  tierPrice: { color: TICKETS, fontSize: 16, fontWeight: '800' },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  step: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, borderColor: '#FED7AA', alignItems: 'center', justifyContent: 'center', backgroundColor: TICKETS_SOFT },
  qty: { fontSize: 17, fontWeight: '800', color: colors.text, minWidth: 20, textAlign: 'center' },
  total: { color: colors.text, fontSize: 18, fontWeight: '800' },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border },
  optionOn: { borderColor: TICKETS, backgroundColor: TICKETS_SOFT },
  optionText: { color: colors.text, fontSize: 15, fontWeight: '600' },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 15, color: colors.text },
  footer: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: colors.bg },
})
