import { Image, Pressable, StyleSheet, Text, View } from 'react-native'
import type { StayBookingStatus } from '../../shared/api'
import { useLanguage, useT } from '../i18n'
import { addDays, dayLabel, STATUS_TONE, STAYS, STAYS_SOFT, todayLs } from '../lib/stays'
import { colors, radius } from '../theme'
import { Icon } from './ui'

/** A property or room photo, or a bed icon when there is none. */
export function StayPhoto({ uri, style }: { uri?: string; style: object }) {
  if (uri) return <Image source={{ uri }} style={style} resizeMode="cover" accessibilityIgnoresInvertColors />
  return <View style={[style, { backgroundColor: STAYS_SOFT, alignItems: 'center', justifyContent: 'center' }]}><Icon name="bed" size={34} color={STAYS} /></View>
}

export function StayStatus({ status }: { status: StayBookingStatus }) {
  const k = useT().stays
  const [bg, fg] = STATUS_TONE[status]
  return <Text style={[s.pill, { backgroundColor: bg, color: fg }]}>{k.status[status]}</Text>
}

export function Stars({ rating, size = 14 }: { rating: number; size?: number }) {
  return (
    <View style={{ flexDirection: 'row' }} accessibilityLabel={`${rating} / 5`}>
      {[1, 2, 3, 4, 5].map((i) => <Icon key={i} name={rating >= i - 0.25 ? 'star' : rating >= i - 0.75 ? 'star-half' : 'star-outline'} size={size} color="#F59E0B" />)}
    </View>
  )
}

/** A simple date picker: one day back or forward, never before `min`. */
export function DateStepper({ label, value, min, onChange }: { label: string; value: string; min?: string; onChange: (d: string) => void }) {
  const { lang } = useLanguage()
  const floor = min ?? todayLs()
  const canBack = addDays(value, -1) >= floor
  return (
    <View style={{ flex: 1, gap: 4 }}>
      <Text style={s.label}>{label}</Text>
      <View style={s.stepper}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${label} −1`} disabled={!canBack} onPress={() => onChange(addDays(value, -1))} hitSlop={8}>
          <Icon name="chevron-back" size={20} color={canBack ? STAYS : colors.border} />
        </Pressable>
        <Text style={s.date} numberOfLines={1}>{dayLabel(value, lang)}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`${label} +1`} onPress={() => onChange(addDays(value, 1))} hitSlop={8}>
          <Icon name="chevron-forward" size={20} color={STAYS} />
        </Pressable>
      </View>
    </View>
  )
}

/** − n + */
export function Counter({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  return (
    <View style={s.counterRow}>
      <Text style={s.counterLabel}>{label}</Text>
      <View style={s.counter}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${label} −`} disabled={value <= min} onPress={() => onChange(value - 1)} style={s.round}>
          <Icon name="remove" size={18} color={value <= min ? colors.border : STAYS} />
        </Pressable>
        <Text style={s.count}>{value}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`${label} +`} disabled={value >= max} onPress={() => onChange(value + 1)} style={s.round}>
          <Icon name="add" size={18} color={value >= max ? colors.border : STAYS} />
        </Pressable>
      </View>
    </View>
  )
}

export const stayStyles = StyleSheet.create({
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 15, color: colors.text },
  small: { color: colors.muted, fontSize: 13 },
  body: { color: colors.text, fontSize: 15, lineHeight: 21 },
  h: { color: colors.text, fontSize: 16, fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  chipOn: { backgroundColor: STAYS, borderColor: STAYS },
  chipText: { color: colors.text, fontSize: 13, fontWeight: '600' },
  footer: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8, backgroundColor: colors.bg },
})

const s = StyleSheet.create({
  pill: { borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 2, fontSize: 12, fontWeight: '700', overflow: 'hidden', alignSelf: 'flex-start' },
  label: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  stepper: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, paddingHorizontal: 10, height: 46, backgroundColor: colors.surface },
  date: { color: colors.text, fontSize: 14, fontWeight: '700', flex: 1, textAlign: 'center' },
  counterRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 4 },
  counterLabel: { color: colors.text, fontSize: 15 },
  counter: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  round: { width: 34, height: 34, borderRadius: 17, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  count: { fontSize: 16, fontWeight: '700', color: colors.text, minWidth: 20, textAlign: 'center' },
})
