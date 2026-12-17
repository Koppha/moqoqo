import { StyleSheet, Text, View } from 'react-native'
import { Card, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { ESIM } from '../../lib/esim'
import { colors, radius } from '../../theme'

/** Does my phone take an eSIM? Popular models, the *#06# EID check, and the unlocked-phone note. */
export default function EsimCompatible() {
  const t = useT()
  const e = t.esim
  return (
    <Screen>
      <Header title={e.compatTitle} />
      <View style={s.tip}>
        <Icon name="keypad-outline" size={22} color="#fff" />
        <Text style={s.tipText}>{e.compatCheck}</Text>
      </View>
      <Text style={s.intro}>{e.compatIntro}</Text>
      <Card style={{ gap: 12 }}>
        {e.compatModels.map((m) => (
          <View key={m} style={s.row}>
            <Icon name="checkmark-circle" size={20} color={ESIM} />
            <Text style={s.model}>{m}</Text>
          </View>
        ))}
      </Card>
      <View style={[s.row, { marginTop: 16 }]}>
        <Icon name="lock-open-outline" size={20} color={colors.muted} />
        <Text style={s.note}>{e.compatUnlocked}</Text>
      </View>
      <View style={[s.row, { marginTop: 10, marginBottom: 20 }]}>
        <Icon name="information-circle-outline" size={20} color={colors.muted} />
        <Text style={s.note}>{e.compatModelsNote}</Text>
      </View>
    </Screen>
  )
}

const s = StyleSheet.create({
  tip: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: ESIM, borderRadius: radius.lg, padding: 16 },
  tipText: { flex: 1, color: '#fff', fontSize: 15, lineHeight: 21, fontWeight: '700' },
  intro: { fontSize: 14, color: colors.muted, marginTop: 18, marginBottom: 10 },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  model: { flex: 1, fontSize: 14.5, color: colors.text, lineHeight: 20 },
  note: { flex: 1, fontSize: 13.5, color: colors.muted, lineHeight: 19 },
})
