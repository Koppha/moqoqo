import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { EsimDestinationDetail, EsimOrder, EsimPlan } from '../../../shared/api'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { dataLabel, ESIM, flagOf } from '../../lib/esim'
import { fmt } from '../../lib/format'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** A destination's plans: pick one, pay from the wallet with the PIN. `topUpOf`: add the plan to an eSIM bought before. */
export default function EsimDestinationScreen() {
  const { id, topUpOf } = useLocalSearchParams<{ id: string; topUpOf?: string }>()
  const t = useT()
  const e = t.esim
  const { fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const [d, setD] = useState<EsimDestinationDetail | null>(null)
  const [plan, setPlan] = useState<EsimPlan | null>(null)
  const [busy, setBusy] = useState(false)
  const clientId = useRef(newClientId())

  useEffect(() => {
    api<EsimDestinationDetail>(`/v1/esim/destinations/${id}`).then((x) => {
      setD(x)
      setPlan(x.plans[0] ?? null)
    }).catch(fail)
  }, [id, fail])

  if (!d) return <Screen><Header title={e.title} /><ActivityIndicator color={ESIM} style={{ marginTop: 32 }} /></Screen>

  const buy = async () => {
    if (!plan) return
    const pin = await askPin({ amount: plan.price, label: e.pinLabel(`${d.name} · ${plan.name}`) })
    if (!pin) return
    setBusy(true)
    try {
      const o = await api<EsimOrder>('/v1/esim/orders', { body: { planId: plan.id, pin, clientId: clientId.current, topUpOf: topUpOf || undefined } })
      clientId.current = newClientId()
      toast(topUpOf ? e.toppedUp : o.emailed ? `${e.bought}. ${e.emailed}` : e.bought)
      router.replace({ pathname: '/esim/order/[id]', params: { id: topUpOf || o.id } })
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen footer={
      <View style={s.footer}>
        <Button label={plan ? (topUpOf ? e.topUp(fmt(plan.price)) : e.buy(fmt(plan.price))) : e.choosePlan} disabled={!plan || busy} onPress={buy} style={{ marginTop: 0, backgroundColor: ESIM }} />
      </View>
    }>
      <Header title={d.name} />
      <View style={s.head}>
        <Text style={s.flag}>{flagOf(d)}</Text>
        <View style={{ flex: 1 }}>
          <Text style={s.name}>{d.name}</Text>
          {d.region && d.type === 'local' ? <Text style={s.small}>{d.region}</Text> : null}
        </View>
      </View>
      {topUpOf ? <Text style={s.note}>{e.topUpOf(d.name)}</Text> : null}

      <SectionTitle title={e.choosePlan} />
      <View style={{ gap: 10 }}>
        {d.plans.map((p) => {
          const on = plan?.id === p.id
          return (
            <Pressable key={p.id} accessibilityRole="radio" accessibilityState={{ checked: on }} onPress={() => setPlan(p)} style={[s.plan, on && s.planOn]}>
              <Icon name={on ? 'radio-button-on' : 'radio-button-off'} size={22} color={on ? ESIM : colors.muted} />
              <View style={{ flex: 1 }}>
                <Text style={s.planData}>{p.dataMb === null ? e.unlimited : dataLabel(p.dataMb)}</Text>
                <Text style={s.small}>{e.days(p.validityDays)}</Text>
              </View>
              <Text style={s.price}>{fmt(p.price)}</Text>
            </Pressable>
          )
        })}
      </View>

      <SectionTitle title={e.payWith} />
      <Card style={{ gap: 10 }}>
        <View style={[s.method, s.methodOn]}>
          <Icon name="radio-button-on" size={22} color={ESIM} />
          <Icon name="wallet-outline" size={20} color={colors.text} />
          <Text style={s.methodText}>{e.ecocash}</Text>
        </View>
        <View style={[s.method, { opacity: 0.5 }]} accessibilityState={{ disabled: true }}>
          <Icon name="radio-button-off" size={22} color={colors.muted} />
          <Icon name="call-outline" size={20} color={colors.text} />
          <Text style={s.methodText}>{e.airtime}</Text>
          <Text style={s.soon}>{e.soon}</Text>
        </View>
      </Card>
      <Text style={s.note}>{e.beforeYouBuy}</Text>
      <Pressable accessibilityRole="link" onPress={() => router.push('/esim/compatible')} style={s.link}>
        <Icon name="phone-portrait-outline" size={16} color={ESIM} />
        <Text style={s.linkText}>{e.compatible}</Text>
      </Pressable>
    </Screen>
  )
}

const s = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  flag: { fontSize: 44 },
  name: { fontSize: 22, fontWeight: '800', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  note: { fontSize: 13, color: colors.muted, lineHeight: 19, marginTop: 12 },
  plan: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: radius.lg, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface },
  planOn: { borderColor: ESIM, backgroundColor: '#E0F2FE' },
  planData: { fontSize: 17, fontWeight: '800', color: colors.text },
  price: { fontSize: 16, fontWeight: '800', color: ESIM },
  method: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border },
  methodOn: { borderColor: ESIM },
  methodText: { flex: 1, fontSize: 15, fontWeight: '600', color: colors.text },
  soon: { fontSize: 12, color: colors.muted, fontWeight: '700' },
  link: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, marginBottom: 16, alignSelf: 'flex-start' },
  linkText: { color: ESIM, fontWeight: '700', fontSize: 14 },
  footer: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: colors.bg },
})
