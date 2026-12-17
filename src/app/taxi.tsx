import * as Haptics from 'expo-haptics'
import * as SecureStore from 'expo-secure-store'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Animated, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { QrCode } from '../components/QrCode'
import { Avatar, Button, Header, Pill, Screen } from '../components/ui'
import { useLightStatusBar } from '../components/useLightStatusBar'
import { useT } from '../i18n'
import { fmt, maskMsisdn } from '../lib/format'
import { useAppState } from '../state/AppState'
import { useDialogs } from '../state/Dialogs'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

const KEY = 'sell_mode_v1'
// Local taxi fare first (M17 in Maseru); the driver sets their own fare by long-pressing an amount.
const DEFAULT_AMOUNTS = [17, 15, 20, 25]
const MAX_AMOUNTS = 6
/** Money that comes in from a customer: scanned QR, sent in a chat or tapped. */
const INCOMING = new Set(['send', 'qr', 'tap', 'request', 'merchant'])

/** fare: the driver's usual fare, chosen first every time Taxi mode opens. */
interface Saved { amounts: number[]; label: string; shiftStart: string; fare?: number }

function load(): Saved {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const fallback: Saved = { amounts: DEFAULT_AMOUNTS, label: '', shiftStart: today.toISOString() }
  try {
    const raw = Platform.OS === 'web' ? globalThis.localStorage?.getItem(KEY) : SecureStore.getItem(KEY)
    const s = raw ? (JSON.parse(raw) as Partial<Saved>) : {}
    // A shift from an earlier day starts again today.
    const shiftStart = s.shiftStart && new Date(s.shiftStart) >= today ? s.shiftStart : fallback.shiftStart
    const amounts = s.amounts?.length ? s.amounts : fallback.amounts
    return { amounts, label: s.label ?? '', shiftStart, fare: s.fare && amounts.includes(s.fare) ? s.fare : undefined }
  } catch {
    return fallback
  }
}
function store(s: Saved) {
  const v = JSON.stringify(s)
  if (Platform.OS === 'web') globalThis.localStorage?.setItem(KEY, v)
  else SecureStore.setItemAsync(KEY, v).catch(() => {})
}

/**
 * Taxi mode, for taxis and anyone selling without a registered business (a stall, a hairdresser): pick the amount
 * (quick amounts, any other amount, or let the customer type it) and show your Receive QR; customers scan it with
 * EcoCash Super App and pay. Payments that arrive this shift show at once. Always dark for sun and night use.
 */
export default function TaxiMode() {
  const t = useT()
  const x = t.taxi
  const { state } = useAppState()
  const { askAmount } = useDialogs()
  const { toast } = useMoqoqo()
  useLightStatusBar()
  const [saved, setSaved] = useState(load)
  const [amount, setAmount] = useState<number | null>(saved.fare ?? saved.amounts[0] ?? null)
  const [editingLabel, setEditingLabel] = useState(false)
  const [flash] = useState(() => new Animated.Value(0))
  const me = state.me

  const update = (next: Partial<Saved>) => {
    const s = { ...saved, ...next }
    setSaved(s)
    store(s)
  }

  // Payments received since the shift started, newest first (the list updates live from the server).
  const received = useMemo(
    () => state.transactions.filter((tx) => tx.amount > 0 && INCOMING.has(tx.kind) && tx.createdAt >= saved.shiftStart),
    [state.transactions, saved.shiftStart],
  )
  const total = received.reduce((sum, tx) => sum + tx.amount, 0)

  // A new payment while the screen is open: buzz and flash.
  const seen = useRef<string | null>(received[0]?.id ?? null)
  useEffect(() => {
    const newest = received[0]?.id ?? null
    if (newest && newest !== seen.current) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      flash.setValue(1)
      Animated.timing(flash, { toValue: 0, duration: 900, useNativeDriver: false }).start()
    }
    seen.current = newest
  }, [received, flash])

  if (!me) return null
  const qr = `moqoqo://pay?u=${encodeURIComponent(me.id)}${amount ? `&a=${amount}` : ''}`

  const other = async () => {
    const a = await askAmount({ title: x.otherTitle, balance: state.balance, recipient: { name: me.name, subtitle: maskMsisdn(me.msisdn) }, confirmLabel: x.useAmount })
    if (!a) return
    setAmount(a)
    // Kept as a quick amount, most recent first.
    if (!saved.amounts.includes(a)) update({ amounts: [a, ...saved.amounts].slice(0, MAX_AMOUNTS) })
  }
  const remove = (a: number) => {
    const amounts = saved.amounts.filter((v) => v !== a)
    update({ amounts, fare: saved.fare === a ? undefined : saved.fare })
    if (amount === a) setAmount(amounts[0] ?? null)
  }
  /** Long-press an amount: make it the fare (first, chosen on opening) or remove it. */
  const options = (a: number) => Alert.alert(fmt(a), '', [
    { text: x.setFare, onPress: () => { update({ fare: a, amounts: [a, ...saved.amounts.filter((v) => v !== a)] }); setAmount(a); toast(x.fareSet(fmt(a))) } },
    { text: x.remove, style: 'destructive', onPress: () => remove(a) },
    { text: x.cancel, style: 'cancel' },
  ])
  const endShift = () => {
    toast(x.shiftSummary(received.length, fmt(total)))
    update({ shiftStart: new Date().toISOString() })
  }

  const chip = (on: boolean, text: string, onPress: () => void, onLongPress?: () => void, key?: string | number) => (
    <Pressable key={key} accessibilityRole="button" accessibilityState={{ selected: on }} accessibilityHint={onLongPress ? x.removeHint : undefined}
      onPress={onPress} onLongPress={onLongPress} style={[s.chip, on && s.chipOn]}>
      <Text style={[s.chipText, on && s.chipTextOn]}>{text}</Text>
    </Pressable>
  )

  return (
    <Screen dark>
      <Header dark title={x.title} right={<Pill label={x.online} />} />
      {editingLabel ? (
        <TextInput style={s.labelInput} value={saved.label} onChangeText={(v) => update({ label: v.slice(0, 40) })} onBlur={() => setEditingLabel(false)} autoFocus
          placeholder={x.labelPh} placeholderTextColor={colors.heroMuted} accessibilityLabel={x.labelPh} returnKeyType="done" onSubmitEditing={() => setEditingLabel(false)} />
      ) : (
        <Pressable accessibilityRole="button" onPress={() => setEditingLabel(true)}>
          <Text style={s.label}>{saved.label || x.labelPh} ✎</Text>
        </Pressable>
      )}

      <Text style={s.amount}>{amount ? fmt(amount) : x.anyAmount}</Text>
      <Animated.View style={[s.qrCard, { borderColor: flash.interpolate({ inputRange: [0, 1], outputRange: ['#ffffff', '#3CCF86'] }) }]}>
        <QrCode value={qr} size={220} level="H" label={x.qrLabel} center={<View style={s.avatarFrame}><Avatar name={me.name} size={40} photo={me.photo} /></View>} />
        <Text style={s.scan}>{amount ? x.scanToPay(fmt(amount)) : x.scanAny}</Text>
      </Animated.View>

      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.chips}>
        {saved.amounts.map((a) => chip(amount === a, saved.fare === a ? `★ M${a}` : `M${a}`, () => setAmount(a), () => options(a), a))}
        {chip(false, x.other, other)}
        {chip(amount === null, x.anyAmount, () => setAmount(null))}
      </ScrollView>

      <View style={s.stats}>
        <View style={s.statsRow}>
          <View><Text style={s.n}>{received.length}</Text><Text style={s.lbl}>{x.paymentsShift}</Text></View>
          <View style={{ alignItems: 'flex-end' }}><Text style={s.n}>{fmt(total)}</Text><Text style={s.lbl}>{x.receivedShift}</Text></View>
        </View>
        {received.length === 0 ? <Text style={[s.lbl, { marginTop: 10 }]}>{x.noneYet}</Text> : (
          <View style={s.recent}>
            {received.slice(0, 6).map((tx) => (
              <Text key={tx.id} style={s.recentRow} numberOfLines={1}>✓ {fmt(tx.amount)} · {tx.counterpartyName} · {new Date(tx.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Text>
            ))}
          </View>
        )}
      </View>
      <Button label={x.endShift} variant="dark" onPress={endShift} />
    </Screen>
  )
}

const s = StyleSheet.create({
  label: { textAlign: 'center', color: colors.heroMuted, fontSize: 14 },
  labelInput: { alignSelf: 'center', minWidth: 220, textAlign: 'center', color: '#fff', fontSize: 15, borderBottomWidth: 1, borderBottomColor: colors.heroMuted, paddingVertical: 4 },
  amount: { textAlign: 'center', color: '#fff', fontSize: 52, fontWeight: '800', marginTop: 6 },
  qrCard: { alignSelf: 'center', alignItems: 'center', backgroundColor: '#fff', borderRadius: radius.xl, padding: 16, borderWidth: 4, marginTop: 8 },
  avatarFrame: { backgroundColor: '#fff', borderRadius: 26, padding: 3 },
  scan: { color: '#14151A', fontSize: 14, fontWeight: '600', marginTop: 10 },
  chips: { gap: 8, paddingVertical: 16 },
  chip: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: radius.pill, backgroundColor: '#1C1D25', borderWidth: 1, borderColor: '#2A2C36' },
  chipOn: { backgroundColor: '#3CCF86', borderColor: '#3CCF86' },
  chipText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  chipTextOn: { color: '#0E0F14' },
  stats: { backgroundColor: '#1C1D25', borderRadius: radius.lg, padding: 16 },
  statsRow: { flexDirection: 'row', justifyContent: 'space-between' },
  n: { color: '#fff', fontSize: 24, fontWeight: '800' },
  lbl: { color: colors.heroMuted, fontSize: 12.5 },
  recent: { gap: 4, marginTop: 12 },
  recentRow: { color: '#3CCF86', fontSize: 13 },
})
