import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { AgentFloat, FloatForecast, FloatRisk } from '../../shared/api'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { fmt } from '../lib/format'
import { useAppState } from '../state/AppState'
import { colors, radius } from '../theme'
import { Icon, type IconName } from './ui'

export const riskTone = (risk: FloatRisk): { color: string; icon: IconName } =>
  risk === 'critical' ? { color: colors.danger, icon: 'alert-circle' }
    : risk === 'at_risk' ? { color: colors.warn, icon: 'warning' }
    : risk === 'idle' ? { color: colors.primary, icon: 'pause-circle' }
    : risk === 'no_history' ? { color: colors.muted, icon: 'time' }
    : { color: colors.success, icon: 'checkmark-circle' }

/** The forecast in one line: below minimum, reaches it in ~X h, idle, healthy or no history. */
export function useFloatHeadline() {
  const t = useT()
  return (f: FloatForecast) =>
    f.balance < f.minFloat ? t.floatOpt.belowMin
      : f.hoursToMin !== null && (f.risk === 'critical' || f.risk === 'at_risk') ? t.floatOpt.runsOut(f.hoursToMin)
      : f.risk === 'idle' ? t.floatOpt.idle(fmt(f.idle))
      : f.risk === 'no_history' ? t.floatOpt.noHistory
      : t.floatOpt.healthy
}

/** Small bars of the projected float; red below the minimum. */
export function FloatBars({ forecast, height = 36, labels = false }: { forecast: FloatForecast; height?: number; labels?: boolean }) {
  const max = Math.max(forecast.minFloat, forecast.target, ...forecast.hours.map((h) => h.balance), 1)
  return (
    <View>
      <View style={[s.bars, { height }]}>
        {forecast.hours.map((h) => (
          <View key={h.at} style={[s.bar, {
            height: `${Math.max(4, (Math.max(0, h.balance) / max) * 100)}%`,
            backgroundColor: h.balance < forecast.minFloat ? colors.danger : colors.primary,
            opacity: h.balance < forecast.minFloat ? 1 : 0.7,
          }]} />
        ))}
      </View>
      {labels && (
        <View style={s.labels}>
          {forecast.hours.map((h, i) => (
            <Text key={h.at} style={s.label}>{i % 3 === 0 ? String(h.hour).padStart(2, '0') : ''}</Text>
          ))}
        </View>
      )}
    </View>
  )
}

/** Agent home: today's float outlook, tapping through to the Float Optimizer. Hidden when it's switched off. */
export function FloatCard() {
  const t = useT()
  const { state } = useAppState()
  const headline = useFloatHeadline()
  const [data, setData] = useState<AgentFloat | null>(null)
  useFocusEffect(useCallback(() => {
    api<AgentFloat>('/v1/agent/float').then(setData).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch when the float changes
  }, [state.balance]))
  if (!data?.enabled) return null
  const f = data.forecast
  const tone = riskTone(f.risk)
  const open = data.alerts.filter((a) => !a.acknowledgedAt).length
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${t.floatOpt.cardTitle}: ${headline(f)}`} onPress={() => router.push('/biz-float')}
      style={({ pressed }) => [s.card, pressed && { opacity: 0.8 }]}>
      <View style={s.top}>
        <Icon name={tone.icon} size={22} color={tone.color} />
        <View style={{ flex: 1 }}>
          <Text style={s.title}>{t.floatOpt.cardTitle}</Text>
          <Text style={[s.headline, { color: tone.color }]}>{headline(f)}</Text>
        </View>
        {open > 0 && <Text style={s.badge}>{open}</Text>}
        <Icon name="chevron-forward" size={20} color={colors.muted} />
      </View>
      <FloatBars forecast={f} />
      <Text style={s.sub}>
        {t.floatOpt.target(fmt(f.target))}{f.topUp > 0 ? ` · ${t.floatOpt.topUp(fmt(f.topUp))}` : ''}
      </Text>
    </Pressable>
  )
}

const s = StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: 14, marginTop: 12, gap: 10, borderWidth: 1, borderColor: colors.border },
  top: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { fontSize: 12.5, color: colors.muted, fontWeight: '600' },
  headline: { fontSize: 15, fontWeight: '700', marginTop: 1 },
  badge: { minWidth: 22, paddingHorizontal: 6, height: 22, borderRadius: 11, backgroundColor: colors.danger, color: '#fff', fontSize: 12, fontWeight: '800', textAlign: 'center', lineHeight: 22, overflow: 'hidden' },
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
  bar: { flex: 1, borderTopLeftRadius: 2, borderTopRightRadius: 2 },
  labels: { flexDirection: 'row', gap: 2, marginTop: 4 },
  label: { flex: 1, fontSize: 9.5, color: colors.muted, textAlign: 'left' },
  sub: { fontSize: 12.5, color: colors.muted },
})
