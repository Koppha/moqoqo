import { Alert, Pressable, StyleSheet, Text, View } from 'react-native'
import { useT } from '../i18n'
import { fmt } from '../lib/format'
import { forgetPayee, useRecentPayees, type RecentPayee } from '../lib/recentPayees'
import { colors, radius } from '../theme'
import { Icon, type IconName } from './ui'

/**
 * "Recent": the last few paid for this kind of payment (up to 4), one tap to pay again. Long-press removes one.
 * Nothing shows until something has been paid.
 */
export function RecentPayees({ group, icon, onPick, selectedKey }: {
  group: string; icon: IconName; onPick: (p: RecentPayee) => void; selectedKey?: string
}) {
  const t = useT()
  const list = useRecentPayees(group)
  if (!list.length) return null
  return (
    <View style={s.box}>
      <Text style={s.title}>{t.recentPayees.title}</Text>
      {list.map((p) => {
        const on = p.key === selectedKey
        return (
          <Pressable key={p.key} accessibilityRole="button" accessibilityHint={t.recentPayees.hint} accessibilityState={{ selected: on }}
            onPress={() => onPick(p)}
            onLongPress={() => Alert.alert(t.recentPayees.removeTitle(p.title), '', [
              { text: t.recentPayees.keep, style: 'cancel' },
              { text: t.recentPayees.remove, style: 'destructive', onPress: () => forgetPayee(group, p.key) },
            ])}
            style={({ pressed }) => [s.row, on && s.rowOn, pressed && { opacity: 0.7 }]}>
            <View style={[s.icon, on && { backgroundColor: colors.primary }]}><Icon name={icon} size={18} color={on ? '#fff' : colors.primary} /></View>
            <View style={{ flex: 1 }}>
              <Text style={s.name} numberOfLines={1}>{p.title}</Text>
              {p.amount ? <Text style={s.sub}>{t.recentPayees.last(fmt(p.amount))}</Text> : null}
            </View>
            <Icon name="chevron-forward" size={18} color={colors.muted} />
          </Pressable>
        )
      })}
    </View>
  )
}

const s = StyleSheet.create({
  box: { marginTop: 14, marginBottom: 6 },
  title: { fontSize: 13, fontWeight: '700', color: colors.muted, marginBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, paddingHorizontal: 12, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginBottom: 8 },
  rowOn: { borderColor: colors.primary },
  icon: { width: 34, height: 34, borderRadius: 17, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  name: { fontSize: 15, fontWeight: '700', color: colors.text },
  sub: { fontSize: 12.5, color: colors.muted, marginTop: 2 },
})
