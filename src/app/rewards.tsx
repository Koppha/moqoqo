import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import type { LoyaltyEarnKind, LoyaltyMilestone, LoyaltyReward, RewardsHome } from '../../shared/api'
import { Button, Card, Header, Icon, ListRow, Screen, SectionTitle } from '../components/ui'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { useLocalized } from '../lib/services'
import { useDialogs } from '../state/Dialogs'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

const GOLD = '#CA8A04'
const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
const pts = (n: number) => n.toLocaleString('en')

/** EcoCash Rewards: my points and tier, how to earn, offers from merchants, rewards to redeem, and my history. */
export default function Rewards() {
  const t = useT()
  const r = t.rewards
  const loc = useLocalized()
  const { askPin } = useDialogs()
  const { fail, toast } = useMoqoqo()
  const [home, setHome] = useState<RewardsHome | null>(null)

  const load = useCallback(() => api<RewardsHome>('/v1/rewards').then(setHome).catch(fail), [fail])
  useFocusEffect(useCallback(() => { void load() }, [load]))

  const redeem = async (reward: LoyaltyReward) => {
    const pin = await askPin({ label: r.redeemLabel(loc(reward.name), pts(reward.points)) })
    if (!pin) return
    try {
      setHome(await api<RewardsHome>('/v1/rewards/redeem', { body: { rewardId: reward.id, pin, clientId: newClientId() } }))
      toast(reward.kind === 'cash' ? r.cashDone(loc(reward.name)) : r.sentToPhone(loc(reward.name)))
    } catch (e) {
      fail(e)
    }
  }

  if (!home) return <Screen><Header title={r.title} /><ActivityIndicator color={colors.primary} style={{ marginTop: 32 }} /></Screen>
  if (!home.enabled) return <Screen><Header title={r.title} /><Text style={s.muted}>{r.off}</Text></Screen>
  const earnKinds = (Object.keys(home.rates) as LoyaltyEarnKind[]).filter((k) => home.rates[k] > 0 && k !== 'tap' && k !== 'qr')
  const milestones = (Object.keys(home.milestones) as LoyaltyMilestone[]).filter((k) => home.milestones[k] > 0)

  return (
    <Screen>
      <Header title={r.title} />
      <Card style={s.hero}>
        <View style={s.heroTop}>
          <Text style={s.heroLabel}>{r.yourPoints}</Text>
          <Text style={s.tier}>{loc(home.tier.name)}</Text>
        </View>
        <Text style={s.points}>{pts(home.points)}</Text>
        {home.next ? <Text style={s.heroSub}>{r.toNext(pts(home.next.pointsNeeded), loc(home.next.tier.name))}</Text> : <Text style={s.heroSub}>{r.topTier}</Text>}
        {home.tier.boostPercent > 0 ? <Text style={s.heroSub}>{r.boost(home.tier.boostPercent)}</Text> : null}
        {home.expiringSoon > 0 ? <Text style={s.heroWarn}>{r.expiring(pts(home.expiringSoon))}</Text> : null}
      </Card>

      <Card style={{ paddingVertical: 0 }}>
        <ListRow left={<Icon name="gift" size={24} color="#DB2777" />} title={t.refer.title} subtitle={r.referHint} onPress={() => router.push('/refer')} last />
      </Card>

      <SectionTitle title={r.redeem} />
      {home.rewards.map((w) => (
        <Card key={w.id} style={s.reward}>
          <Icon name={w.kind === 'cash' ? 'wallet' : w.kind === 'airtime' ? 'call' : 'cellular'} size={24} color={GOLD} />
          <View style={{ flex: 1 }}>
            <Text style={s.rewardName}>{loc(w.name)}</Text>
            <Text style={s.muted}>{r.points(pts(w.points))}</Text>
          </View>
          <Button label={r.get} variant="ghost" disabled={home.points < w.points} onPress={() => redeem(w)} style={{ marginTop: 0 }} />
        </Card>
      ))}

      {home.offers.length > 0 && (
        <>
          <SectionTitle title={r.offers} />
          {home.offers.map((o) => (
            <Card key={o.id} style={{ gap: 2 }}>
              <Text style={s.rewardName}>{loc(o.title)}</Text>
              <Text style={s.muted}>{r.offerLine(o.merchant.businessName ?? o.merchant.name, o.extraRate, new Date(o.endsAt).toLocaleDateString())}</Text>
            </Card>
          ))}
        </>
      )}

      <SectionTitle title={r.howToEarn} />
      <Card style={{ gap: 6 }}>
        {earnKinds.map((k) => <Text key={k} style={s.line}>• {r.earn[k](home.rates[k] * (1 + home.tier.boostPercent / 100))}</Text>)}
        {milestones.map((k) => <Text key={k} style={s.line}>• {r.milestone[k](pts(home.milestones[k]))}</Text>)}
      </Card>

      <SectionTitle title={r.history} />
      <Card style={{ paddingVertical: 4 }}>
        {home.history.length === 0 ? <Text style={[s.muted, { padding: 14 }]}>{r.none}</Text> : home.history.map((h) => (
          <View key={h.id} style={s.hist}>
            <View style={{ flex: 1 }}>
              <Text style={s.line} numberOfLines={1}>{h.label}</Text>
              <Text style={s.small}>{new Date(h.at).toLocaleDateString()}</Text>
            </View>
            <Text style={[s.histPts, { color: h.points > 0 ? colors.success : colors.muted }]}>{h.points > 0 ? '+' : ''}{pts(h.points)}</Text>
          </View>
        ))}
      </Card>
    </Screen>
  )
}

const s = StyleSheet.create({
  hero: { backgroundColor: GOLD, gap: 4 },
  heroTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  heroLabel: { color: '#FEF9C3', fontSize: 13 },
  tier: { color: GOLD, backgroundColor: '#FEF9C3', borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 2, fontWeight: '700', overflow: 'hidden' },
  points: { color: '#fff', fontSize: 34, fontWeight: '800' },
  heroSub: { color: '#FEFCE8', fontSize: 13 },
  heroWarn: { color: '#fff', fontSize: 13, fontWeight: '700' },
  reward: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rewardName: { fontWeight: '700', color: colors.text, fontSize: 15 },
  muted: { color: colors.muted, fontSize: 13 },
  line: { color: colors.text, fontSize: 14 },
  small: { color: colors.muted, fontSize: 12 },
  hist: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  histPts: { fontWeight: '700', fontSize: 15 },
})
