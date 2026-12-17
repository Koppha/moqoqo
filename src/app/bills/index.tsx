import { router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native'
import type { BillCategory } from '../../../shared/api'
import { AppIcon, Button, Card, Header, Icon, Screen, type IconName } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { dayLabel } from '../../lib/mappers'
import { useAllRecentPayees, type RecentPayee } from '../../lib/recentPayees'
import { useMoqoqo } from '../../state/useMoqoqo'
import { apiUrl } from '../../lib/server'
import { useLocalized, useServices } from '../../lib/services'
import { colors } from '../../theme'

/**
 * Pay bill: the categories the portal lists (Econet, LEC, MultiChoice, WASCO, Insurance, …). A category with a single
 * biller opens it straight away; LEC opens the app's own LEC screen (meter and amount). "Pay last" repeats the newest
 * bill payment (same biller, account and amount), with the PIN as always.
 */
export default function PayBill() {
  const t = useT()
  const L = useLocalized()
  const { services } = useServices()
  const [cats, setCats] = useState<BillCategory[] | null>(null)
  const recent = useAllRecentPayees()
  const { buyLec } = useMoqoqo()
  useFocusEffect(
    useCallback(() => {
      let live = true
      api<BillCategory[]>('/v1/bill-categories').then((c) => live && setCats(c), () => live && setCats((x) => x ?? []))
      return () => { live = false }
    }, []),
  )

  const open = (c: BillCategory) => {
    const billers = services.filter((s) => s.category === c.id)
    if (c.id === 'lec') router.push('/lec')
    else if (billers.length === 1) router.push({ pathname: '/service/[id]', params: { id: billers[0].id } })
    else router.push({ pathname: '/bills/[category]', params: { category: c.id } })
  }

  // The newest bill paid on this phone: LEC, or a portal biller in one of these categories.
  const billIds = new Set(services.filter((x) => cats?.some((c) => c.id === x.category)).map((x) => x.id))
  const candidates: { group: string; p: RecentPayee; name: string }[] = [
    ...(recent.lec?.[0] ? [{ group: 'lec', p: recent.lec[0], name: 'LEC' }] : []),
    ...[...billIds].flatMap((id) => {
      const p = recent[`service:${id}`]?.[0]
      const def = services.find((x) => x.id === id)
      return p && def ? [{ group: id, p, name: L(def.name) }] : []
    }),
  ]
  const last = candidates.sort((a, b) => b.p.at.localeCompare(a.p.at))[0]
  const payLast = () => {
    if (!last) return
    if (last.group === 'lec') { if (last.p.amount) buyLec(last.p.amount, last.p.key); else router.push('/lec'); return }
    router.push({ pathname: '/service/[id]', params: { id: last.group, last: '1' } })
  }

  return (
    <Screen>
      <Header title={t.payBill.title} />
      {last && (
        <Card style={s.last}>
          <View style={s.lastTop}>
            <Icon name="refresh-circle" size={22} color={colors.primary} />
            <Text style={s.lastTitle}>{t.payBill.payLast}</Text>
          </View>
          <Text style={s.lastName} numberOfLines={1}>{last.name}</Text>
          <Text style={s.lastSub} numberOfLines={1}>{[last.p.title, dayLabel(last.p.at, t.common.weekdays)].filter(Boolean).join(' · ')}</Text>
          <Text style={s.lastHint}>{t.payBill.payLastHint}</Text>
          <Button label={last.p.amount ? t.payBill.payAgain(fmt(last.p.amount)) : t.payBill.payLast} icon="refresh" onPress={payLast} style={{ marginTop: 10 }} />
        </Card>
      )}
      {!cats ? <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} /> : (
        <Card>
          <View style={s.grid}>
            {cats.map((c) => (
              <Pressable key={c.id} accessibilityRole="button" accessibilityLabel={L(c.name)} onPress={() => open(c)} style={s.item}>
                {({ pressed }) => (
                  <>
                    {c.image
                      ? <Image source={{ uri: apiUrl() + c.image }} style={s.logo} accessibilityIgnoresInvertColors />
                      : <AppIcon icon={c.icon as IconName} color={c.color} size={50} active={pressed} />}
                    <Text style={s.label} numberOfLines={2}>{L(c.name)}</Text>
                  </>
                )}
              </Pressable>
            ))}
          </View>
        </Card>
      )}
    </Screen>
  )
}

const s = StyleSheet.create({
  last: { marginBottom: 14 },
  lastTop: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 6 },
  lastTitle: { fontSize: 13, fontWeight: '800', color: colors.primary, textTransform: 'uppercase', letterSpacing: 0.5 },
  lastName: { fontSize: 16, fontWeight: '700', color: colors.text },
  lastSub: { fontSize: 13.5, color: colors.muted, marginTop: 2 },
  lastHint: { fontSize: 12.5, color: colors.muted, marginTop: 6 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 18 },
  item: { width: '33.33%', alignItems: 'center', gap: 8 },
  logo: { width: 50, height: 50, borderRadius: 25 },
  label: { fontSize: 13, fontWeight: '600', color: colors.text, textAlign: 'center' },
})
