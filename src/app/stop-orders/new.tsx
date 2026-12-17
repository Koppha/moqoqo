import { router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  localNumber, nextStopOrderDate, STOP_ORDER_FREQUENCIES, STOP_ORDER_KINDS,
  type BundleCatalogue, type BundleTree, type StopOrderFrequency, type StopOrderKind, type StopOrderOptions,
} from '../../../shared/api'
import { Button, Card, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api, ApiFailure } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useSavedBills, useSavedRecipients } from '../../lib/saved'
import { useLocalized } from '../../lib/services'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

const MONTH_DAYS = [...Array.from({ length: 28 }, (_, i) => i + 1), 0]
/** The warning days people pick from (the portal sets which ones a new stop order starts with). */
const WARN_CHOICES = [7, 3, 1]
const ussdPrice = (m: number) => `M${Number.isInteger(m) ? m : m.toFixed(2)}`

/** The menu at a path of menu ids (like moving through the USSD menu). */
function levelAt(menu: BundleTree[], path: string[]): BundleTree[] {
  let nodes = menu
  for (const id of path) nodes = nodes.find((n) => n.id === id)?.children ?? []
  return nodes
}
function findBundle(nodes: BundleTree[], code: string | null): BundleTree | undefined {
  for (const n of nodes) {
    if (n.kind === 'bundle' && n.pricePlanCode === code) return n
    const inner = findBundle(n.children, code)
    if (inner) return inner
  }
  return undefined
}

/**
 * New stop order: name it, pick what to pay (LEC or another bill, money to a person e.g. rent, airtime, a bundle or a
 * merchant), the amount, daily / weekly / monthly on a day (e.g. the 15th), and when to be warned if the balance is
 * low. Confirmed with the PIN once; the server pays it on its days from then on.
 */
export default function NewStopOrder() {
  const t = useT()
  const so = t.stopOrders
  const L = useLocalized()
  const { state, toast, fail } = useMoqoqo()
  const { askPin } = useDialogs()
  const { bills } = useSavedBills()
  const { people } = useSavedRecipients()
  const [options, setOptions] = useState<StopOrderOptions | null>(null)
  const [menu, setMenu] = useState<BundleTree[]>([])
  const [name, setName] = useState('')
  const [kind, setKind] = useState<StopOrderKind>('bill')
  // bill: a biller + account typed in, or a saved bill. send: a number typed in, or a saved person.
  const [biller, setBiller] = useState('lec')
  const [account, setAccount] = useState('')
  const [savedBillId, setSavedBillId] = useState<string | null>(null)
  const [msisdn, setMsisdn] = useState('')
  const [recipientId, setRecipientId] = useState<string | null>(null)
  // bundle: where in the menu, and the bundle picked.
  const [path, setPath] = useState<string[]>([])
  const [planCode, setPlanCode] = useState<string | null>(null)
  const mine = state.me?.msisdn ? localNumber(state.me.msisdn) : ''
  const [self, setSelf] = useState(true)
  const [other, setOther] = useState('')
  const [merchantCode, setMerchantCode] = useState('')
  const [amount, setAmount] = useState('')
  const [frequency, setFrequency] = useState<StopOrderFrequency>('monthly')
  const [day, setDay] = useState(1)
  const [payments, setPayments] = useState('')
  const [warnDays, setWarnDays] = useState<number[]>([7, 1])
  const [busy, setBusy] = useState(false)

  // Loaded once. (Re-running would put Pay and Who to pay back to the first choice after every tap.)
  const loaded = useRef(false)
  useEffect(() => {
    if (loaded.current) return
    loaded.current = true
    api<StopOrderOptions>('/v1/stop-orders/options').then((o) => {
      setOptions(o)
      const firstKind = STOP_ORDER_KINDS.find((k) => o.kinds[k])
      if (firstKind) setKind(firstKind)
      if (!o.frequencies.monthly) setFrequency(STOP_ORDER_FREQUENCIES.find((f) => o.frequencies[f]) ?? 'monthly')
      setWarnDays(o.lowFundsWarnDays)
      if (o.billers[0]) setBiller(o.billers[0].target)
    }, fail)
    api<BundleCatalogue>('/v1/bundles').then((c) => setMenu(c.menu), () => {})
  }, [fail])

  const phone = self ? mine : other
  const bundle = findBundle(menu, planCode)
  const level = levelAt(menu, path)
  const value = kind === 'bundle' ? bundle?.price ?? 0 : Number(amount)
  const count = payments.trim() ? Number(payments) : undefined
  const bill = bills.find((b) => b.id === savedBillId)
  const person = people.find((p) => p.id === recipientId)
  const billerDef = options?.billers.find((b) => b.target === biller)
  const typedNumber = localNumber(msisdn)
  const picked =
    kind === 'bill' ? !!bill || account.trim().length >= 3
    : kind === 'send' ? !!person || /^[56]\d{7}$/.test(typedNumber)
    : kind === 'airtime' ? /^\d{8}$/.test(phone)
    : kind === 'bundle' ? !!bundle && /^\d{8}$/.test(phone)
    : merchantCode.trim().length >= 3
  const ready = picked && value > 0 && (count === undefined || (Number.isInteger(count) && count >= 1 && count <= 366))
  // Today in Maseru (UTC+2), fixed for the life of the screen.
  const [today] = useState(() => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10))
  const first = nextStopOrderDate(frequency, frequency === 'daily' ? 0 : day, today)
  const what =
    kind === 'bill' ? (bill ? `${L(bill.billerName)} · ${bill.nickname}` : billerDef ? `${L(billerDef.name)} · ${account.trim()}` : '')
    : kind === 'send' ? (person ? person.nickname || person.user.name : typedNumber)
    : kind === 'airtime' ? `${so.airtime} · ${phone}`
    : kind === 'bundle' ? (bundle ? `${L(bundle.name)} · ${phone}` : '')
    : merchantCode.trim().toUpperCase()
  const label = name.trim() || what

  const create = async () => {
    const pin = await askPin({ amount: value, label: so.pinLabel(label) })
    if (!pin) return
    setBusy(true)
    try {
      const target =
        kind === 'bill' ? (bill ? { savedBillId: bill.id } : { billTarget: biller, account: account.trim() })
        : kind === 'send' ? (person ? { recipientId: person.id } : { msisdn: '+266' + typedNumber })
        : kind === 'airtime' ? { phone }
        : kind === 'bundle' ? { phone, pricePlanCode: planCode }
        : { merchantCode: merchantCode.trim() }
      await api('/v1/stop-orders', {
        body: {
          kind, ...target, ...(kind === 'bundle' ? {} : { amount: value }), frequency, day: frequency === 'daily' ? 0 : day, payments: count,
          ...(name.trim() ? { name: name.trim() } : {}), warnDays, pin,
        },
      })
      toast(so.created(so.next(first)))
      router.back()
    } catch (e) {
      if (e instanceof ApiFailure && e.message) toast(e.message)
      else fail(e)
    } finally {
      setBusy(false)
    }
  }

  const chip = (on: boolean, text: string, onPress: () => void, key?: string | number) => (
    <Pressable key={key} accessibilityRole="button" accessibilityState={{ selected: on }} onPress={onPress} style={[s.chip, on && s.chipOn]}>
      <Text style={[s.chipText, on && { color: '#fff' }]} numberOfLines={1}>{text}</Text>
    </Pressable>
  )
  const kindLabel: Record<StopOrderKind, string> = { bill: so.aBill, send: so.aPerson, airtime: so.airtime, bundle: so.bundle, merchant: so.merchant }
  const freqLabel: Record<StopOrderFrequency, string> = { daily: so.daily, weekly: so.weekly, monthly: so.monthly }
  const kinds = STOP_ORDER_KINDS.filter((k) => options?.kinds[k])
  const freqs = STOP_ORDER_FREQUENCIES.filter((f) => options?.frequencies[f])
  const toggleWarn = (d: number) => setWarnDays((w) => (w.includes(d) ? w.filter((x) => x !== d) : [...w, d].sort((a, b) => b - a)))

  const numberPicker = (
    <>
      <Text style={s.label}>{so.number}</Text>
      <View style={s.row}>
        {chip(self, mine ? `${so.self} · ${mine}` : so.self, () => setSelf(true))}
        {chip(!self, so.others, () => setSelf(false))}
      </View>
      {!self && (
        <TextInput style={[s.input, { marginTop: 10 }]} value={other} onChangeText={(v) => setOther(localNumber(v))} keyboardType="number-pad" maxLength={8}
          placeholder={so.numberPh} placeholderTextColor={colors.muted} accessibilityLabel={so.numberPh} />
      )}
    </>
  )

  // Bundles, menu by menu, in the USSD's words ("Please select:" … "Select Bundle:", "M10 for 260MB Day Promo").
  const bundleMenu = (
    <>
      <Text style={s.label}>{so.whichBundle}</Text>
      <Card style={{ paddingVertical: 4 }}>
        {menu.length === 0 ? <Text style={s.none}>{so.noBundles}</Text> : bundle ? (
          <Pressable accessibilityRole="button" onPress={() => setPlanCode(null)} style={s.menuRow}>
            <Icon name="checkmark-circle" size={20} color={colors.primary} />
            <Text style={[s.menuText, { fontWeight: '700' }]}>{t.bundles.row(ussdPrice(bundle.price ?? 0), L(bundle.name))}</Text>
            <Icon name="create-outline" size={18} color={colors.muted} />
          </Pressable>
        ) : (
          <>
            <Text style={s.menuTitle}>{level.some((n) => n.kind === 'bundle') ? so.selectBundle : so.pleaseSelect}</Text>
            {level.map((n, i) => (
              <Pressable key={n.id} accessibilityRole="button" style={s.menuRow}
                onPress={() => (n.kind === 'bundle' ? setPlanCode(n.pricePlanCode ?? null) : setPath([...path, n.id]))}>
                <Text style={s.menuText}>{i + 1}.{n.kind === 'bundle' ? t.bundles.row(ussdPrice(n.price ?? 0), L(n.name)) : L(n.name)}</Text>
                {n.kind === 'menu' && <Icon name="chevron-forward" size={18} color={colors.muted} />}
              </Pressable>
            ))}
            {path.length > 0 && (
              <Pressable accessibilityRole="button" style={s.menuRow} onPress={() => setPath(path.slice(0, -1))}>
                <Text style={[s.menuText, { color: colors.muted }]}>0.{so.back}</Text>
              </Pressable>
            )}
          </>
        )}
      </Card>
    </>
  )

  return (
    <Screen footer={<View style={s.footer}><Button label={so.setUp} icon="repeat" disabled={!ready || busy || !options?.enabled} onPress={create} /></View>}>
      <Header title={so.new} />

      <Text style={s.label}>{so.nameLabel}</Text>
      <TextInput style={s.input} value={name} onChangeText={setName} maxLength={40} placeholder={so.namePh} placeholderTextColor={colors.muted} accessibilityLabel={so.nameLabel} />

      <Text style={s.label}>{so.pay}</Text>
      <View style={s.wrap}>
        {kinds.map((k) => chip(kind === k, kindLabel[k], () => setKind(k), k))}
      </View>

      {kind === 'bill' && (
        <>
          <Text style={s.label}>{so.biller}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.row}>
            {(options?.billers ?? []).map((b) => chip(biller === b.target, L(b.name), () => { setBiller(b.target); setSavedBillId(null) }, b.target))}
          </ScrollView>
          <Text style={s.label}>{so.account}</Text>
          <TextInput style={s.input} value={bill ? bill.account : account} onChangeText={(v) => { setAccount(v); setSavedBillId(null) }} maxLength={40}
            placeholder={so.accountPh} placeholderTextColor={colors.muted} accessibilityLabel={so.account} keyboardType="default" />
          {bills.length > 0 && (
            <>
              <Text style={s.small}>{so.savedAccounts}</Text>
              <View style={s.wrap}>{bills.map((b) => chip(savedBillId === b.id, `${b.nickname} · ${L(b.billerName)}`, () => { if (savedBillId === b.id) setSavedBillId(null); else { setSavedBillId(b.id); setBiller(b.target) } }, b.id))}</View>
            </>
          )}
        </>
      )}

      {kind === 'send' && (
        <>
          <Text style={s.label}>{so.toWhom}</Text>
          <TextInput style={s.input} value={person ? person.user.msisdn : msisdn} onChangeText={(v) => { setMsisdn(localNumber(v)); setRecipientId(null) }} keyboardType="number-pad" maxLength={8}
            placeholder={so.personPh} placeholderTextColor={colors.muted} accessibilityLabel={so.personPh} />
          {people.length > 0 && (
            <>
              <Text style={s.small}>{so.savedPeople}</Text>
              <View style={s.wrap}>{people.map((p) => chip(recipientId === p.id, p.nickname || p.user.name, () => setRecipientId(recipientId === p.id ? null : p.id), p.id))}</View>
            </>
          )}
        </>
      )}

      {kind === 'airtime' && numberPicker}

      {kind === 'bundle' && (
        <>
          {bundleMenu}
          {numberPicker}
        </>
      )}

      {kind === 'merchant' && (
        <>
          <Text style={s.label}>{so.merchantCode}</Text>
          <TextInput style={s.input} value={merchantCode} onChangeText={(v) => setMerchantCode(v.toUpperCase().replace(/[^A-Z0-9]/g, ''))} autoCapitalize="characters" maxLength={12}
            placeholder={so.merchantPh} placeholderTextColor={colors.muted} accessibilityLabel={so.merchantCode} />
        </>
      )}

      {kind !== 'bundle' && (
        <>
          <Text style={s.label}>{so.amount}</Text>
          <TextInput style={s.input} value={amount} onChangeText={(v) => setAmount(v.replace(/[^\d.]/g, ''))} keyboardType="decimal-pad" placeholder="0.00"
            placeholderTextColor={colors.muted} accessibilityLabel={so.amount} />
        </>
      )}

      <Text style={s.label}>{so.how}</Text>
      <View style={s.row}>
        {freqs.map((f) => chip(frequency === f, freqLabel[f], () => { setFrequency(f); setDay(f === 'daily' ? 0 : 1) }, f))}
      </View>
      {frequency !== 'daily' && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={[s.row, { marginTop: 10 }]}>
          {frequency === 'monthly'
            ? MONTH_DAYS.map((d) => chip(day === d, d === 0 ? so.lastDay : String(d), () => setDay(d), d))
            : so.weekdays.map((w, d) => chip(day === d, w, () => setDay(d), d))}
        </ScrollView>
      )}

      <Text style={s.label}>{so.times}</Text>
      <TextInput style={s.input} value={payments} onChangeText={(v) => setPayments(v.replace(/\D/g, ''))} keyboardType="number-pad"
        placeholder={so.untilCancelled} placeholderTextColor={colors.muted} accessibilityLabel={so.times} />

      <Text style={s.label}>{so.warnLabel}</Text>
      <View style={s.wrap}>
        {WARN_CHOICES.map((d) => chip(warnDays.includes(d), so.warnDay(d), () => toggleWarn(d), d))}
        {chip(warnDays.length === 0, so.warnOff, () => setWarnDays([]), 'off')}
      </View>
      <Text style={s.small}>{so.warnHint}</Text>

      {ready && (
        <Card style={{ marginTop: 16 }}>
          <Text style={s.summary}>{so.summary(fmt(value), label, so.schedule(frequency, frequency === 'daily' ? 0 : day), first)}</Text>
        </Card>
      )}
    </Screen>
  )
}

const s = StyleSheet.create({
  label: { fontSize: 13, fontWeight: '700', color: colors.muted, marginTop: 18, marginBottom: 8 },
  small: { fontSize: 12.5, color: colors.muted, marginTop: 10, marginBottom: 6 },
  row: { flexDirection: 'row', gap: 8 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  chipText: { fontSize: 14, fontWeight: '600', color: colors.text },
  none: { color: colors.muted, padding: 12, lineHeight: 20 },
  menuTitle: { fontSize: 14, fontWeight: '700', color: colors.text, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 4 },
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 12 },
  menuText: { flex: 1, fontSize: 15, color: colors.text },
  input: { backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 14, paddingVertical: 14, fontSize: 16, color: colors.text },
  summary: { fontSize: 15, color: colors.text, lineHeight: 22 },
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
})
