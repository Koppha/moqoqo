import { useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Share, StyleSheet, Text, TextInput, View } from 'react-native'
import type { ReferralHome, ReferralReward } from '../../shared/api'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../components/ui'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { fmt } from '../lib/format'
import { useLocalized } from '../lib/services'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

const PINK = '#DB2777'

/** Share & earn: my share code and what it earns, the friends I brought, and (for a new customer) a friend's code. */
export default function Refer() {
  const t = useT()
  const r = t.refer
  const loc = useLocalized()
  const { fail, toast } = useMoqoqo()
  const [home, setHome] = useState<ReferralHome | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<ReferralHome>('/v1/referrals').then(setHome).catch(fail), [fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const reward = (w: ReferralReward) => (w.kind === 'cash' ? fmt(w.amount) : r.points(w.amount.toLocaleString('en')))

  const share = () => {
    if (!home) return
    const message = loc(home.message).replaceAll('{code}', home.code).replaceAll('{link}', home.link)
    Share.share({ message }).catch(() => {})
  }

  const applyCode = async () => {
    if (code.trim().length < 4) return
    setBusy(true)
    try {
      setHome(await api<ReferralHome>('/v1/referrals/claim', { body: { code: code.trim() } }))
      setCode('')
      toast(r.used)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  if (!home) return <Screen><Header title={r.title} /><ActivityIndicator color={colors.primary} style={{ marginTop: 32 }} /></Screen>
  if (!home.enabled) return <Screen><Header title={r.title} /><Text style={s.muted}>{r.off}</Text></Screen>
  const when = home.trigger === 'join' ? r.when.join : r.when.first_payment(fmt(home.minPayment))
  const earned = r.earnedLine(home.earned.points > 0 ? r.points(home.earned.points.toLocaleString('en')) : '', home.earned.cash > 0 ? fmt(home.earned.cash) : '')

  return (
    <Screen>
      <Header title={r.title} />
      <Card style={s.hero}>
        <Icon name="gift" size={30} color="#fff" />
        {home.referrer.amount > 0 && <Text style={s.heroBig}>{r.reward(reward(home.referrer))}</Text>}
        {home.friend.amount > 0 && <Text style={s.heroSub}>{r.friendReward(reward(home.friend))}</Text>}
        <Text style={s.heroSub}>{when}</Text>
        <Text style={s.codeLabel}>{r.yourCode}</Text>
        <Text style={s.code} selectable accessibilityLabel={`${r.yourCode}: ${home.code.split('').join(' ')}`}>{home.code}</Text>
        <Button label={r.share} icon="share-social" onPress={share} style={s.shareBtn} />
        {home.monthlyCap > 0 && <Text style={s.heroSmall}>{r.cap(home.monthlyCap)}</Text>}
      </Card>

      {home.canEnterCode && (
        <>
          <SectionTitle title={r.haveCode} />
          <Card style={{ gap: 10 }}>
            <Text style={s.muted}>{r.haveCodeHint}</Text>
            <View style={s.row}>
              <TextInput
                style={s.input}
                value={code}
                onChangeText={(v) => setCode(v.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
                placeholder={r.codePlaceholder}
                placeholderTextColor={colors.muted}
                accessibilityLabel={r.codePlaceholder}
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={12}
              />
              <Button label={r.use} onPress={applyCode} disabled={busy || code.length < 4} style={{ marginTop: 0 }} />
            </View>
          </Card>
        </>
      )}
      {home.referredBy && <Text style={[s.muted, { marginTop: 12 }]}>{r.referredBy(home.referredBy)}</Text>}

      <SectionTitle title={r.earned} />
      <Card><Text style={s.earned}>{earned}</Text></Card>

      <SectionTitle title={r.friends} />
      <Card style={{ paddingVertical: 4 }}>
        {home.referrals.length === 0 ? <Text style={[s.muted, { padding: 14 }]}>{r.noFriends}</Text> : home.referrals.map((f, i) => (
          <View key={f.id} style={[s.friend, i === home.referrals.length - 1 && { borderBottomWidth: 0 }]}>
            <Icon name={f.status === 'rewarded' ? 'checkmark-circle' : 'time-outline'} size={22} color={f.status === 'rewarded' ? colors.success : colors.muted} />
            <View style={{ flex: 1 }}>
              <Text style={s.name} numberOfLines={1}>{f.name}</Text>
              <Text style={s.small}>{f.status === 'pending' && home.trigger === 'join' ? r.pendingJoin : r.status[f.status]} · {new Date(f.at).toLocaleDateString()}</Text>
            </View>
          </View>
        ))}
      </Card>
    </Screen>
  )
}

const s = StyleSheet.create({
  hero: { backgroundColor: PINK, gap: 4, alignItems: 'center' },
  heroBig: { color: '#fff', fontSize: 22, fontWeight: '800', textAlign: 'center', marginTop: 6 },
  heroSub: { color: '#FCE7F3', fontSize: 14, textAlign: 'center' },
  heroSmall: { color: '#FCE7F3', fontSize: 12, textAlign: 'center', marginTop: 6 },
  codeLabel: { color: '#FCE7F3', fontSize: 12, marginTop: 14, textTransform: 'uppercase', letterSpacing: 1 },
  code: { color: PINK, backgroundColor: '#fff', fontSize: 28, fontWeight: '800', letterSpacing: 6, borderRadius: radius.lg, paddingHorizontal: 18, paddingVertical: 6, overflow: 'hidden' },
  shareBtn: { alignSelf: 'stretch', backgroundColor: '#9D174D', marginTop: 12 },
  muted: { color: colors.muted, fontSize: 13 },
  earned: { color: colors.text, fontSize: 17, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: { flex: 1, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 18, letterSpacing: 3, color: colors.text },
  friend: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  name: { fontWeight: '700', color: colors.text, fontSize: 15 },
  small: { color: colors.muted, fontSize: 12 },
})
