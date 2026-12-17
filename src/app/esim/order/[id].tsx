import { router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, Share, StyleSheet, Text, View } from 'react-native'
import type { EsimOrder } from '../../../../shared/api'
import { QrCode } from '../../../components/QrCode'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { dataLabel, ESIM, flagOf } from '../../../lib/esim'
import { fmt } from '../../../lib/format'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

/**
 * One eSIM: its QR code (the LPA activation string), the details for adding it by hand, data left, top-ups, and how to
 * install it on iPhone and Android.
 */
export default function EsimOrderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const t = useT()
  const e = t.esim
  const { fail } = useMoqoqo()
  const [all, setAll] = useState<EsimOrder[] | null>(null)
  const [os, setOs] = useState<'iphone' | 'android'>('iphone')

  useFocusEffect(useCallback(() => {
    api<EsimOrder[]>('/v1/esim/orders').then(setAll).catch(fail)
  }, [fail]))

  const o = all?.find((x) => x.id === id)
  if (!all) return <Screen><Header title={e.title} /><ActivityIndicator color={ESIM} style={{ marginTop: 32 }} /></Screen>
  if (!o) return <Screen><Header title={e.title} /><Text style={s.muted}>{e.noneYet}</Text></Screen>
  const topUps = all.filter((x) => x.topUpOf === o.id)
  const u = o.usage
  const live = o.status === 'ready' || o.status === 'active'
  const total = u && u.remainingMb !== null ? u.remainingMb + u.usedMb : null
  const date = (iso: string) => new Date(iso).toLocaleDateString()

  return (
    <Screen>
      <Header title={o.destinationName} />
      <View style={s.head}>
        <Text style={s.flag}>{flagOf({ countryCode: o.countryCode, type: o.countryCode ? 'local' : 'regional' })}</Text>
        <View style={{ flex: 1 }}>
          <Text style={s.name}>{o.destinationName}</Text>
          <Text style={s.muted}>{o.planName} · {fmt(o.amount)}</Text>
        </View>
        <Text style={[s.badge, { backgroundColor: live ? '#E0F2FE' : colors.border, color: live ? ESIM : colors.muted }]}>{e.status[o.status]}</Text>
      </View>

      {u && o.status !== 'refunded' && (
        <Card style={{ gap: 8, marginTop: 14 }}>
          {total !== null ? (
            <>
              <Text style={s.usage}>{e.left(dataLabel(u.remainingMb ?? 0), dataLabel(total))}</Text>
              <View style={s.bar}><View style={[s.barFill, { width: `${total ? Math.min(100, (u.usedMb / total) * 100) : 0}%` }]} /></View>
            </>
          ) : <Text style={s.usage}>{e.unlimited} · {e.used(dataLabel(u.usedMb))}</Text>}
          {u.expiresAt ? <Text style={s.muted}>{e.expires(date(u.expiresAt))}</Text> : null}
        </Card>
      )}

      {o.status !== 'refunded' && (
        <>
          <SectionTitle title={e.scan} />
          <Card style={{ alignItems: 'center', gap: 12 }}>
            <QrCode value={o.lpa} size={220} label={e.scan} />
            <Text style={s.hint}>{e.scanHint}</Text>
          </Card>

          <SectionTitle title={e.manual} />
          <Card style={{ gap: 2 }}>
            <Detail label={e.smdp} value={o.smdpAddress} />
            <Detail label={e.code} value={o.activationCode} />
            <Detail label={e.iccid} value={o.iccid} />
            <Detail label={e.reference} value={o.reference} last />
            <Button label={e.share} icon="share-outline" variant="ghost" onPress={() => Share.share({ message: e.shareText(o.destinationName, o.smdpAddress, o.activationCode) })} />
            <Text style={s.hint}>{e.keepSafe}</Text>
          </Card>
        </>
      )}

      {topUps.length > 0 && (
        <>
          <SectionTitle title={e.topUpBadge} />
          <Card style={{ gap: 8 }}>
            {topUps.map((x) => (
              <View key={x.id} style={s.row}>
                <Text style={s.rowText}>{x.planName}</Text>
                <Text style={s.muted}>{x.status === 'refunded' ? e.status.refunded : fmt(x.amount)}</Text>
              </View>
            ))}
          </Card>
        </>
      )}

      {live && (
        <Button label={e.buyMore} icon="add-circle-outline" onPress={() => router.push({ pathname: '/esim/[id]', params: { id: o.destinationId, topUpOf: o.id } })} style={{ backgroundColor: ESIM, marginTop: 16 }} />
      )}

      {o.status === 'ready' && (
        <>
          <View style={s.warn}>
            <Icon name="airplane-outline" size={20} color={ESIM} />
            <Text style={s.warnText}>{e.beforeTravel}</Text>
          </View>
          <SectionTitle title={e.howTo} />
          <View style={s.tabs}>
            {(['iphone', 'android'] as const).map((k) => (
              <Pressable key={k} accessibilityRole="tab" accessibilityState={{ selected: os === k }} onPress={() => setOs(k)} style={[s.tab, os === k && s.tabOn]}>
                <Text style={[s.tabText, os === k && { color: '#fff' }]}>{e[k]}</Text>
              </Pressable>
            ))}
          </View>
          <Card style={{ gap: 12, marginBottom: 20 }}>
            {(os === 'iphone' ? e.iphoneSteps : e.androidSteps).map((step, i) => (
              <View key={step} style={s.row}>
                <Text style={s.stepNo}>{i + 1}</Text>
                <Text style={[s.rowText, { flex: 1 }]}>{step}</Text>
              </View>
            ))}
          </Card>
        </>
      )}
    </Screen>
  )
}

function Detail({ label, value, last }: { label: string; value: string; last?: boolean }) {
  return (
    <View style={[s.detail, !last && s.detailLine]}>
      <Text style={s.detailLabel}>{label}</Text>
      <Text style={s.detailValue} selectable>{value}</Text>
    </View>
  )
}

const s = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  flag: { fontSize: 40 },
  name: { fontSize: 20, fontWeight: '800', color: colors.text },
  muted: { fontSize: 13, color: colors.muted },
  badge: { fontSize: 12, fontWeight: '700', paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.pill, overflow: 'hidden' },
  usage: { fontSize: 16, fontWeight: '700', color: colors.text },
  bar: { height: 8, borderRadius: 4, backgroundColor: colors.border, overflow: 'hidden' },
  barFill: { height: 8, backgroundColor: ESIM },
  hint: { fontSize: 12.5, color: colors.muted, textAlign: 'center', lineHeight: 18 },
  detail: { paddingVertical: 10, gap: 2 },
  detailLine: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  detailLabel: { fontSize: 12, color: colors.muted },
  detailValue: { fontSize: 15, fontWeight: '700', color: colors.text, fontVariant: ['tabular-nums'] },
  row: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  rowText: { fontSize: 14.5, color: colors.text, lineHeight: 20 },
  warn: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', padding: 14, borderRadius: radius.lg, backgroundColor: '#E0F2FE', marginTop: 16 },
  warnText: { flex: 1, fontSize: 13.5, color: colors.text, lineHeight: 19 },
  tabs: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  tab: { flex: 1, height: 38, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  tabOn: { backgroundColor: ESIM, borderColor: ESIM },
  tabText: { fontSize: 13.5, fontWeight: '700', color: colors.text },
  stepNo: { width: 24, height: 24, borderRadius: 12, backgroundColor: '#E0F2FE', color: ESIM, textAlign: 'center', fontWeight: '800', fontSize: 13, lineHeight: 24 },
})
