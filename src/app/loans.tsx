import { useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { LoanQuote, LoansHome, MicroLoan } from '../../shared/api'
import { Button, Card, Header, Icon, Pill, Screen, SectionTitle } from '../components/ui'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { fmt } from '../lib/format'
import { useLocalized } from '../lib/services'
import { useAppState } from '../state/AppState'
import { useDialogs } from '../state/Dialogs'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

const TEAL = '#0F766E'
const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/**
 * Micro loans from the lending partner: what I can borrow and why, the full cost before applying, consent and PIN,
 * then my loans with repayments. The partner decides each loan; the money arrives in my EcoCash wallet.
 */
export default function Loans() {
  const t = useT()
  const loc = useLocalized()
  const { state } = useAppState()
  const { askAmount, askPin } = useDialogs()
  const { fail, toast } = useMoqoqo()
  const [home, setHome] = useState<LoansHome | null>(null)
  const [code, setCode] = useState<string | null>(null)
  const [amount, setAmount] = useState('')
  const [quote, setQuote] = useState<LoanQuote | null>(null)
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState(false)
  const clientId = useRef(newClientId())

  const load = useCallback(() => api<LoansHome>('/v1/loans').then(setHome).catch(fail), [fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const product = home?.settings.products.find((p) => p.code === code) ?? home?.settings.products[0]
  const value = Number(amount.replace(',', '.'))

  // The full cost for what's typed, from the server (fee, total, due date).
  useEffect(() => {
    if (!product || !(value > 0)) return
    const timer = setTimeout(() => {
      api<LoanQuote>('/v1/loans/quote', { body: { productCode: product.code, amount: value } }).then(setQuote, () => setQuote(null))
    }, 350)
    return () => clearTimeout(timer)
  }, [product, value])

  const apply = async () => {
    if (!product || !quote) return
    const pin = await askPin({ amount: quote.amount, label: t.microLoans.applyLabel(loc(product.name)) })
    if (!pin) return
    setBusy(true)
    try {
      const loan = await api<MicroLoan>('/v1/loans', { body: { productCode: product.code, amount: quote.amount, consent, pin, clientId: clientId.current } })
      clientId.current = newClientId()
      toast(loan.status === 'declined' ? t.microLoans.declined(loan.declineReason ?? '') : t.microLoans.paidIn(fmt(loan.amount)))
      setAmount('')
      setQuote(null)
      setConsent(false)
      await load()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const repay = async (l: MicroLoan) => {
    const v = await askAmount({ title: t.microLoans.repayTitle(l.reference), balance: state.balance, recipient: { name: l.partnerName, subtitle: loc(l.productName), icon: 'cash-outline', color: TEAL }, confirmLabel: t.dialogs.continue, initial: l.outstanding })
    if (!v) return
    const pin = await askPin({ amount: v, label: t.microLoans.repayTitle(l.reference) })
    if (!pin) return
    try {
      const updated = await api<MicroLoan>(`/v1/loans/${l.id}/repay`, { body: { amount: v, pin } })
      toast(updated.status === 'repaid' ? t.microLoans.repaidAll : t.microLoans.repaidPart(fmt(v)))
      await load()
    } catch (e) {
      fail(e)
    }
  }

  if (!home) return <Screen><Header title={t.microLoans.title} /><ActivityIndicator color={colors.primary} style={{ marginTop: 32 }} /></Screen>
  const { offer, settings } = home
  const tooMuch = quote && quote.amount > offer.limit
  const canApply = !!quote && !tooMuch && consent && !busy

  return (
    <Screen>
      <Header title={t.microLoans.title} />
      <Text style={s.intro}>{t.microLoans.intro(settings.partnerName)}</Text>

      <Card style={s.offer}>
        <Text style={s.offerLabel}>{t.microLoans.youCanBorrow}</Text>
        <Text style={s.offerAmount}>{fmt(offer.limit)}</Text>
        {offer.reason ? <Text style={s.reason}>{offer.reason}</Text> : null}
        {offer.factors.map((f) => (
          <View key={f} style={s.factor}><Icon name="checkmark-circle" size={16} color={TEAL} /><Text style={s.factorText}>{f}</Text></View>
        ))}
      </Card>

      {settings.enabled && offer.limit > 0 && product ? (
        <>
          <SectionTitle title={t.microLoans.choose} />
          {settings.products.map((p) => {
            const on = p.code === product.code
            return (
              <Pressable key={p.code} accessibilityRole="radio" accessibilityState={{ selected: on }} onPress={() => { setCode(p.code); setQuote(null) }} style={[s.product, on && s.productOn]}>
                <View style={{ flex: 1 }}>
                  <Text style={s.productName}>{loc(p.name)}</Text>
                  <Text style={s.productSub}>{t.microLoans.productLine(fmt(p.min), fmt(Math.min(p.max, offer.limit)), p.feePercent, p.termDays)}</Text>
                </View>
                <Icon name={on ? 'radio-button-on' : 'radio-button-off'} size={22} color={on ? TEAL : colors.muted} />
              </Pressable>
            )
          })}

          <Text style={s.label}>{t.microLoans.howMuch}</Text>
          <TextInput style={s.input} value={amount} onChangeText={(v) => setAmount(v.replace(/[^0-9.,]/g, ''))} keyboardType="decimal-pad"
            placeholder={`${fmt(product.min)} – ${fmt(Math.min(product.max, offer.limit))}`} placeholderTextColor={colors.muted} accessibilityLabel={t.microLoans.howMuch} />

          {quote ? (
            <Card style={{ gap: 6 }}>
              <Row label={t.microLoans.borrow} value={fmt(quote.amount)} />
              <Row label={t.microLoans.fee} value={fmt(quote.fee)} />
              <Row label={t.microLoans.total} value={fmt(quote.total)} bold />
              <Row label={t.microLoans.due} value={quote.dueDate} />
              {tooMuch ? <Text style={s.warn}>{t.microLoans.overLimit(fmt(offer.limit))}</Text> : null}
            </Card>
          ) : null}

          <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: consent }} onPress={() => setConsent(!consent)} style={s.consent}>
            <Icon name={consent ? 'checkbox' : 'square-outline'} size={22} color={consent ? TEAL : colors.muted} />
            <Text style={s.consentText}>{loc(settings.consentText)}</Text>
          </Pressable>
          <Button label={busy ? t.microLoans.applying : t.microLoans.apply} onPress={apply} disabled={!canApply} />
        </>
      ) : null}

      <SectionTitle title={t.microLoans.mine} />
      {home.loans.length === 0 ? <Text style={s.none}>{t.microLoans.none}</Text> : home.loans.map((l) => (
        <Card key={l.id} style={{ gap: 6 }}>
          <View style={s.loanTop}>
            <Text style={s.loanTitle}>{loc(l.productName)} · {l.reference}</Text>
            <Pill label={t.microLoans.statuses[l.status]} tone={l.status === 'overdue' || l.status === 'declined' ? 'warn' : l.status === 'repaid' ? 'success' : 'primary'} />
          </View>
          {l.status === 'declined' ? <Text style={s.reason}>{l.declineReason}</Text> : (
            <>
              <Row label={t.microLoans.borrowed} value={fmt(l.amount)} />
              <Row label={t.microLoans.total} value={fmt(l.total)} />
              {l.status !== 'repaid' ? <Row label={t.microLoans.stillOwe} value={fmt(l.outstanding)} bold /> : null}
              {l.status !== 'repaid' ? <Row label={t.microLoans.due} value={l.dueDate} /> : null}
              {l.status === 'active' || l.status === 'overdue' ? (
                <>
                  {settings.autoCollect ? <Text style={s.note}>{t.microLoans.autoNote}</Text> : null}
                  <Button label={t.microLoans.repay} variant="ghost" onPress={() => repay(l)} />
                </>
              ) : null}
            </>
          )}
        </Card>
      ))}
    </Screen>
  )
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={s.row}>
      <Text style={[s.rowLabel, bold && s.bold]}>{label}</Text>
      <Text style={[s.rowValue, bold && s.bold]}>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  intro: { color: colors.muted, marginHorizontal: 16, marginBottom: 8 },
  offer: { backgroundColor: TEAL, gap: 4 },
  offerLabel: { color: '#D1FAE5', fontSize: 13 },
  offerAmount: { color: '#fff', fontSize: 30, fontWeight: '800' },
  reason: { color: colors.muted, fontSize: 13 },
  factor: { flexDirection: 'row', gap: 6, alignItems: 'center', marginTop: 2 },
  factorText: { color: '#ECFDF5', fontSize: 13, flex: 1 },
  product: { flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 16, marginBottom: 8, padding: 14, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  productOn: { borderColor: TEAL, borderWidth: 2 },
  productName: { fontSize: 16, fontWeight: '700', color: colors.text },
  productSub: { fontSize: 12.5, color: colors.muted, marginTop: 2 },
  label: { marginHorizontal: 16, marginTop: 8, marginBottom: 6, color: colors.muted, fontSize: 13 },
  input: { marginHorizontal: 16, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 14, height: 52, fontSize: 18, color: colors.text },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  rowLabel: { color: colors.muted },
  rowValue: { color: colors.text },
  bold: { fontWeight: '700', color: colors.text },
  warn: { color: colors.warn, fontSize: 13 },
  consent: { flexDirection: 'row', gap: 10, marginHorizontal: 16, marginVertical: 10, alignItems: 'flex-start' },
  consentText: { flex: 1, color: colors.text, fontSize: 13, lineHeight: 19 },
  none: { color: colors.muted, marginHorizontal: 16 },
  loanTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  loanTitle: { fontWeight: '700', color: colors.text, flex: 1 },
  note: { color: colors.muted, fontSize: 12.5 },
})
