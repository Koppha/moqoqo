import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { localNumber, phoneNetwork, type BundleCatalogue, type BundleTree, type ServiceQuote, type ServiceResult } from '../../shared/api'
import { ContactPickButton } from '../components/ContactPickButton'
import { Button, Card, Header, Icon, ListRow, Screen } from '../components/ui'
import { useT } from '../i18n'
import { api, ApiFailure, errorCode } from '../lib/api'
import { uid } from '../lib/format'
import { useLocalized } from '../lib/services'
import { useDialogs } from '../state/Dialogs'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

/** Prices as on the USSD menu: M2, M2.50. */
const ussdPrice = (m: number) => `M${Number.isInteger(m) ? m : m.toFixed(2)}`

/**
 * Bundles from the portal's catalogue, menu by menu like the USSD menu (Data › Daily › Day Bundles › M20 for 1GB),
 * for my number or someone else's. Paid through the Bundles service (fee, limits, PIN and receipt as set there).
 */
export default function Bundles() {
  const t = useT()
  const b = t.bundles
  const L = useLocalized()
  const { state, settled, fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const [cat, setCat] = useState<BundleCatalogue | null>(null)
  const [path, setPath] = useState<BundleTree[]>([])
  const [forWho, setForWho] = useState<'self' | 'other'>('self')
  const [other, setOther] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ServiceResult | null>(null)

  useFocusEffect(useCallback(() => { api<BundleCatalogue>('/v1/bundles').then(setCat).catch(fail) }, [fail]))

  const mine = state.me?.msisdn ? localNumber(state.me.msisdn) : ''
  const mineIsEconet = phoneNetwork(mine) === 'econet'
  const who = forWho === 'self' && mineIsEconet ? 'self' : 'other'
  const number = who === 'self' ? mine : other.replace(/\D/g, '').slice(-8)
  const numberOk = phoneNetwork(number) === 'econet'

  const buy = async (bundle: BundleTree) => {
    if (!cat?.serviceId) return
    if (!numberOk) return toast(b.econetOnly)
    const values = { number, bundle: bundle.pricePlanCode! }
    setBusy(true)
    try {
      const q = await api<ServiceQuote>(`/v1/services/${cat.serviceId}/quote`, { body: { values } })
      const pin = await askPin({ amount: q.total, label: b.pinLabel(L(bundle.name), number) })
      if (!pin) return
      const res = await api<ServiceResult>(`/v1/services/${cat.serviceId}/submit`, { body: { values, pin, clientId: uid() } })
      if (res.transaction && res.balance !== undefined) settled({ balance: res.balance, transaction: res.transaction })
      setResult(res)
    } catch (e) {
      if (e instanceof ApiFailure && errorCode(e) === 'VALIDATION' && e.message) toast(e.message)
      else fail(e)
    } finally {
      setBusy(false)
    }
  }

  if (result) {
    return (
      <Screen footer={<View style={s.footer}><Button label={t.svc.done} onPress={() => router.back()} /></View>}>
        <Header title={b.title} back={false} />
        <View style={{ alignItems: 'center', gap: 10, marginTop: 24 }}>
          <View style={s.doneIcon}><Icon name="checkmark" size={40} color="#fff" /></View>
          <Text style={s.doneTitle}>{t.svc.paid}</Text>
        </View>
        <Card style={{ marginTop: 18, gap: 8 }}>
          <Row label={t.svc.reference} value={result.reference} />
          {result.lines.map((l) => <Row key={l.label} label={l.label} value={l.value} />)}
        </Card>
      </Screen>
    )
  }

  if (!cat) return <Screen><Header title={b.title} /><ActivityIndicator color={colors.primary} style={{ marginTop: 32 }} /></Screen>
  if (!cat.serviceId) return <Screen><Header title={b.title} /><Text style={s.muted}>{b.off}</Text></Screen>

  const here = path.length ? path[path.length - 1].children : cat.menu
  const title = path.length ? L(path[path.length - 1].name) : b.title
  const back = path.length ? <Pressable accessibilityRole="button" accessibilityLabel={t.common.back} onPress={() => setPath(path.slice(0, -1))} style={s.crumb}>
    <Icon name="chevron-back" size={18} color={colors.primary} />
    <Text style={s.crumbText} numberOfLines={1}>{[b.title, ...path.slice(0, -1).map((p) => L(p.name))].join(' › ')}</Text>
  </Pressable> : null

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={title} />
      <Card style={{ gap: 10 }}>
        <Text style={s.label}>{b.forWho}</Text>
        <View style={s.tabs}>
          {mineIsEconet && <Choice on={who === 'self'} label={b.self} onPress={() => setForWho('self')} />}
          <Choice on={who === 'other'} label={b.others} onPress={() => setForWho('other')} />
        </View>
        {who === 'self' ? <Text style={s.muted}>{b.toNumber(mine)}</Text> : (
          <View style={s.numberRow}>
            <TextInput style={s.input} value={other} onChangeText={setOther} keyboardType="phone-pad" placeholder={b.numberPh} placeholderTextColor={colors.muted} accessibilityLabel={b.numberPh} maxLength={16} />
            <ContactPickButton onPick={(n) => setOther(n)} />
          </View>
        )}
        {who === 'other' && other.length >= 8 && !numberOk ? <Text style={s.warn}>{b.econetOnly}</Text> : null}
      </Card>

      {back}
      <Card style={{ paddingVertical: 4 }}>
        {here.length === 0 ? <Text style={[s.muted, { padding: 14 }]}>{b.empty}</Text> : here.map((n, i) => n.kind === 'menu' ? (
          <ListRow key={n.id} title={L(n.name)} last={i === here.length - 1} onPress={() => setPath([...path, n])}
            right={<Icon name="chevron-forward" size={18} color={colors.muted} />} />
        ) : (
          <ListRow key={n.id} title={b.row(ussdPrice(n.price!), L(n.name))} subtitle={n.description ? L(n.description) : undefined} last={i === here.length - 1}
            onPress={busy ? undefined : () => buy(n)} right={<Text style={s.buy}>{b.buy}</Text>} />
        ))}
      </Card>
    </Screen>
  )
}

function Choice({ on, label, onPress }: { on: boolean; label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ selected: on }} onPress={onPress} style={[s.tab, on && s.tabOn]}>
      <Text style={[s.tabText, on && { color: '#fff' }]}>{label}</Text>
    </Pressable>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
      <Text style={s.muted}>{label}</Text>
      <Text style={s.value}>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  muted: { color: colors.muted, fontSize: 14 },
  warn: { color: colors.danger, fontSize: 13 },
  label: { color: colors.text, fontSize: 14, fontWeight: '700' },
  value: { color: colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1, textAlign: 'right' },
  tabs: { flexDirection: 'row', gap: 8 },
  tab: { flex: 1, height: 40, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  tabOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  tabText: { color: colors.text, fontWeight: '700' },
  numberRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 17, color: colors.text },
  crumb: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  crumbText: { color: colors.primary, fontWeight: '600', flexShrink: 1 },
  buy: { color: colors.primary, fontWeight: '700' },
  doneIcon: { width: 72, height: 72, borderRadius: 36, backgroundColor: colors.success, alignItems: 'center', justifyContent: 'center' },
  doneTitle: { color: colors.text, fontSize: 20, fontWeight: '700' },
  footer: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: colors.bg },
})
