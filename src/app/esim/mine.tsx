import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'
import type { EsimOrder } from '../../../shared/api'
import { Button, Card, Header, ListRow, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { dataLabel, ESIM, flagOf } from '../../lib/esim'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors } from '../../theme'

/** The eSIMs I bought (top-ups are shown on each eSIM), with status and data left. */
export default function MyEsims() {
  const t = useT()
  const e = t.esim
  const { fail } = useMoqoqo()
  const [list, setList] = useState<EsimOrder[] | null>(null)

  useFocusEffect(useCallback(() => {
    api<EsimOrder[]>('/v1/esim/orders').then(setList).catch(fail)
  }, [fail]))

  const sims = (list ?? []).filter((o) => !o.topUpOf)
  return (
    <Screen>
      <Header title={e.mine} />
      {!list ? <ActivityIndicator color={ESIM} style={{ marginTop: 32 }} /> : sims.length === 0 ? (
        <View style={s.empty}>
          <Text style={s.emptyText}>{e.noneYet}</Text>
          <Button label={e.browse} icon="search" onPress={() => router.replace('/esim')} style={{ backgroundColor: ESIM }} />
        </View>
      ) : (
        <Card style={{ paddingVertical: 4 }}>
          {sims.map((o, i) => {
            const u = o.usage
            const left = u && u.remainingMb !== null && (o.status === 'ready' || o.status === 'active') ? e.left(dataLabel(u.remainingMb), dataLabel(u.remainingMb + u.usedMb)) : null
            const sub = [e.status[o.status], left].filter(Boolean).join(' · ')
            return (
              <ListRow key={o.id} last={i === sims.length - 1} onPress={() => router.push({ pathname: '/esim/order/[id]', params: { id: o.id } })}
                left={<Text style={s.flag}>{flagOf({ countryCode: o.countryCode, type: o.countryCode ? 'local' : 'regional' })}</Text>}
                title={`${o.destinationName} · ${o.planName}`} subtitle={sub}
                right={<View style={[s.dot, { backgroundColor: DOT[o.status] }]} />} />
            )
          })}
        </Card>
      )}
    </Screen>
  )
}

const DOT: Record<EsimOrder['status'], string> = { ready: '#0284C7', active: '#16A34A', used_up: '#CA8A04', expired: '#9CA3AF', refunded: '#9CA3AF' }

const s = StyleSheet.create({
  flag: { fontSize: 26, width: 40, textAlign: 'center' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  empty: { alignItems: 'center', gap: 12, marginTop: 40 },
  emptyText: { color: colors.muted, fontSize: 15 },
})
