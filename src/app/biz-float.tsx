import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native'
import type { AgentFloat, FloatAlert, FloatRecommendation } from '../../shared/api'
import { FloatBars, riskTone, useFloatHeadline } from '../components/FloatCard'
import { Button, Card, Header, Icon, Screen, SectionTitle, type IconName } from '../components/ui'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { fmt } from '../lib/format'
import { dayLabel } from '../lib/mappers'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

const SUGGESTION_ICON: Record<FloatRecommendation['kind'], IconName> = {
  move_in: 'arrow-down-circle', move_out: 'arrow-up-circle', top_up_wallet: 'wallet', top_up: 'add-circle',
}

/**
 * Float Optimizer (EcoCash Business, agents): the float forecast for the next hours, today's target, alerts to
 * acknowledge, suggestions (move float between the owner's shops, top up) and the reasons behind the forecast.
 */
export default function FloatOptimizer() {
  const t = useT()
  const { fail } = useMoqoqo()
  const headline = useFloatHeadline()
  const [data, setData] = useState<AgentFloat | null>(null)
  const [error, setError] = useState(false)

  const load = useCallback(() => {
    api<AgentFloat>('/v1/agent/float').then((d) => { setData(d); setError(false) }, () => setError(true))
  }, [])
  useEffect(load, [load])

  const ack = async (a: FloatAlert) => {
    try {
      const done = await api<FloatAlert>(`/v1/agent/float/alerts/${a.id}/ack`, { body: {} })
      setData((d) => (d ? { ...d, alerts: d.alerts.map((x) => (x.id === a.id ? done : x)) } : d))
    } catch (e) {
      fail(e)
    }
  }

  if (!data) {
    return (
      <Screen>
        <Header title={t.floatOpt.title} />
        {error
          ? <View style={s.center}><Text style={s.muted}>{t.floatOpt.failed}</Text><Button label={t.floatOpt.retry} variant="ghost" onPress={load} style={{ marginTop: 12 }} /></View>
          : <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />}
      </Screen>
    )
  }
  const f = data.forecast
  const tone = riskTone(f.risk)
  return (
    <Screen>
      <Header title={t.floatOpt.title} />
      {!data.enabled && <Text style={[s.muted, { marginTop: 8 }]}>{t.floatOpt.off}</Text>}
      <Card style={s.summary}>
        <View style={s.headRow}>
          <Icon name={tone.icon} size={26} color={tone.color} />
          <Text style={[s.headline, { color: tone.color }]}>{headline(f)}</Text>
        </View>
        <View style={s.stats}>
          <Stat label={t.floatOpt.balance} value={fmt(f.balance)} />
          <Stat label={t.floatOpt.targetLabel} value={fmt(f.target)} />
          {f.topUp > 0
            ? <Stat label={t.floatOpt.topUpLabel} value={fmt(f.topUp)} color={colors.danger} />
            : f.idle > 0 ? <Stat label={t.floatOpt.idleLabel} value={fmt(f.idle)} color={colors.primary} />
            : <Stat label={t.floatOpt.minimum} value={fmt(f.minFloat)} />}
        </View>
      </Card>

      <SectionTitle title={t.floatOpt.chartTitle(f.hours.length)} />
      <Card style={{ padding: 14 }}>
        <FloatBars forecast={f} height={120} labels />
        <Text style={[s.muted, { marginTop: 10 }]}>{t.floatOpt.chartHint}</Text>
      </Card>

      <SectionTitle title={t.floatOpt.suggestions} />
      <Card style={{ paddingVertical: 4 }}>
        {data.recommendations.length === 0 && <Text style={s.empty}>{t.floatOpt.noSuggestions}</Text>}
        {data.recommendations.map((r, i) => (
          <View key={`${r.kind}-${i}`} style={[s.row, i < data.recommendations.length - 1 && s.rowLine]}>
            <Icon name={SUGGESTION_ICON[r.kind]} size={22} color={colors.primary} />
            <View style={{ flex: 1 }}>
              <Text style={s.rowTitle}>{r.title}</Text>
              <Text style={s.muted}>{r.detail}</Text>
            </View>
          </View>
        ))}
      </Card>
      <Text style={[s.muted, { marginTop: 8 }]}>{t.floatOpt.disclaimer}</Text>

      <SectionTitle title={t.floatOpt.alerts} />
      <Card style={{ paddingVertical: 4 }}>
        {data.alerts.length === 0 && <Text style={s.empty}>{t.floatOpt.noAlerts}</Text>}
        {data.alerts.map((a, i) => (
          <View key={a.id} style={[s.row, i < data.alerts.length - 1 && s.rowLine]}>
            <Icon name={a.kind === 'shortfall' ? 'warning' : a.kind === 'idle' ? 'pause-circle' : 'flag'} size={22}
              color={a.severity === 'high' ? colors.danger : a.severity === 'medium' ? colors.warn : colors.primary} />
            <View style={{ flex: 1 }}>
              <Text style={s.rowTitle}>{a.title}</Text>
              <Text style={s.muted}>{a.body}</Text>
              <Text style={s.when}>{dayLabel(a.createdAt, t.common.weekdays)}</Text>
            </View>
            {a.acknowledgedAt
              ? <Text style={s.seen}>{t.floatOpt.acked}</Text>
              : <Pressable accessibilityRole="button" onPress={() => ack(a)} style={s.ack}><Text style={s.ackText}>{t.floatOpt.ack}</Text></Pressable>}
          </View>
        ))}
      </Card>

      <SectionTitle title={t.floatOpt.why} />
      <Card style={{ paddingVertical: 4, marginBottom: 24 }}>
        {f.factors.map((x, i) => (
          <View key={x.label + i} style={[s.row, i < f.factors.length - 1 && s.rowLine]}>
            <View style={{ flex: 1 }}>
              <Text style={s.rowTitle}>{x.label}</Text>
              <Text style={s.muted}>{x.detail}</Text>
            </View>
          </View>
        ))}
      </Card>
    </Screen>
  )
}

function Stat({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={{ flex: 1 }}>
      <Text style={s.statLabel}>{label}</Text>
      <Text style={[s.statValue, color ? { color } : null]}>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  center: { alignItems: 'center', marginTop: 40 },
  muted: { fontSize: 13, color: colors.muted, lineHeight: 18 },
  summary: { padding: 16, marginTop: 8, gap: 14 },
  headRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  headline: { flex: 1, fontSize: 17, fontWeight: '800' },
  stats: { flexDirection: 'row', gap: 10 },
  statLabel: { fontSize: 11.5, color: colors.muted },
  statValue: { fontSize: 16, fontWeight: '800', color: colors.text, marginTop: 2 },
  empty: { fontSize: 13.5, color: colors.muted, padding: 14 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 12, paddingHorizontal: 12 },
  rowLine: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  rowTitle: { fontSize: 14.5, fontWeight: '700', color: colors.text, marginBottom: 2 },
  when: { fontSize: 11.5, color: colors.muted, marginTop: 4 },
  seen: { fontSize: 12, color: colors.muted, fontWeight: '600', alignSelf: 'center' },
  ack: { alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: colors.primary },
  ackText: { color: '#fff', fontSize: 12.5, fontWeight: '700' },
})
