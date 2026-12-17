import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { MonthlySpending, MonthSpend, Transaction } from '../../shared/api'
import { TxIcon } from '../components/TxIcon'
import { Card, Header, Icon, ListRow, Pill, Screen, SectionTitle } from '../components/ui'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { fmt } from '../lib/format'
import { useServices } from '../lib/services'
import { useTransactions } from '../state/AppState'
import { colors, radius } from '../theme'

/** How many months the chart goes back (this month included); it scrolls when they don't fit. */
const MONTHS = 12

/**
 * Money out month by month (bars), from the server. Tap a bar to see that month: its money in and out and every
 * transaction in it. Opens on this month; a new payment refreshes both.
 */
export default function Transactions() {
  return <TransactionsView />
}

/** Also the History tab of EcoCash Business (no back button there). */
export function TransactionsView({ inTab = false }: { inTab?: boolean }) {
  const t = useT()
  const { services } = useServices()
  // The latest transactions (kept live by Sync): when a new one arrives, the chart and the month reload.
  const latest = useTransactions()
  const refreshKey = latest[0]?.id ?? ''
  const [summary, setSummary] = useState<MonthSpend[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  // The loaded month's transactions; while another month is picked and loading, it still holds the old one.
  const [loaded, setLoaded] = useState<{ month: string; items: Transaction[] } | null>(null)
  const [error, setError] = useState(false)
  const chart = useRef<ScrollView>(null)

  useEffect(() => {
    let alive = true
    api<MonthlySpending>(`/v1/transactions/monthly?months=${MONTHS}`)
      .then((r) => {
        if (!alive) return
        setSummary(r.months)
        setSelected((s) => s ?? r.months[r.months.length - 1].month)
        setError(false)
      })
      .catch(() => alive && setError(true))
    return () => { alive = false }
  }, [refreshKey])

  useEffect(() => {
    if (!selected) return
    let alive = true
    api<Transaction[]>(`/v1/transactions?month=${selected}`)
      .then((r) => alive && setLoaded({ month: selected, items: r }))
      .catch(() => alive && setLoaded({ month: selected, items: [] }))
    return () => { alive = false }
  }, [selected, refreshKey])

  const name = (month: string, short = false) => {
    const [y, m] = month.split('-').map(Number)
    const label = (short ? t.tx.monthsShort : t.tx.months)[m - 1]
    return y === new Date().getFullYear() ? label : `${label} ${short ? `'${String(y).slice(2)}` : y}`
  }
  const when = (iso: string) => {
    const d = new Date(iso)
    return `${d.getDate()} ${t.tx.monthsShort[d.getMonth()]} · ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  const list = loaded?.month === selected ? loaded.items : null
  /** Above each bar: M950, M1.4k, M12k. */
  const short = (n: number) => (n >= 10_000 ? `M${Math.round(n / 1000)}k` : n >= 1000 ? `M${(n / 1000).toFixed(1).replace(/\.0$/, '')}k` : `M${Math.round(n)}`)
  const month = summary?.find((x) => x.month === selected)
  const max = Math.max(1, ...(summary ?? []).map((b) => b.moneyOut))

  return (
    <Screen>
      <Header title={t.tx.title} back={!inTab} />
      {!summary ? (
        error ? <Text style={ts.empty}>{t.tx.failed}</Text> : <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
      ) : (
        <View>
          <View style={ts.spendRow}>
            <View style={{ flex: 1 }}>
              <Text style={ts.lbl}>{t.tx.spending(name(selected ?? ''))}</Text>
              <Text style={ts.total}>{fmt(month?.moneyOut ?? 0)}</Text>
            </View>
            <Pill label={t.tx.count(month?.count ?? 0)} tone="primary" />
          </View>

          <ScrollView ref={chart} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={ts.chart}
            onContentSizeChange={() => chart.current?.scrollToEnd({ animated: false })} accessibilityLabel={t.tx.chart}>
            {summary.map((b) => {
              const on = b.month === selected
              return (
                <Pressable key={b.month} accessibilityRole="button" accessibilityState={{ selected: on }}
                  accessibilityLabel={t.tx.barLabel(name(b.month), fmt(b.moneyOut))} onPress={() => setSelected(b.month)} style={ts.barCol}>
                  <Text style={[ts.barAmt, on && ts.barAmtOn]} numberOfLines={1}>{short(b.moneyOut)}</Text>
                  <View style={ts.barTrack}>
                    {/* Every month in the brand colour (the picked one solid, the others lighter), so all show on any theme. */}
                    <View style={[ts.bar, { height: `${Math.max(b.moneyOut > 0 ? 6 : 3, (b.moneyOut / max) * 100)}%`, backgroundColor: colors.primary, opacity: on ? 1 : b.moneyOut > 0 ? 0.35 : 0.15 }]} />
                  </View>
                  <Text style={[ts.month, on && { color: colors.primary, fontWeight: '700' }]}>{name(b.month, true)}</Text>
                </Pressable>
              )
            })}
          </ScrollView>
          <Text style={ts.tapHint}>{t.tx.tapHint}</Text>

          <View style={ts.tiles}>
            <Card style={ts.tile}>
              <View style={[ts.tileIc, { backgroundColor: colors.successSoft }]}><Icon name="arrow-down" size={18} color={colors.success} /></View>
              <Text style={ts.lbl}>{t.tx.income}</Text>
              <Text style={ts.tileAmt}>{fmt(month?.moneyIn ?? 0)}</Text>
            </Card>
            <Card style={ts.tile}>
              <View style={[ts.tileIc, { backgroundColor: colors.primarySoft }]}><Icon name="arrow-up" size={18} color={colors.primary} /></View>
              <Text style={ts.lbl}>{t.tx.outcome}</Text>
              <Text style={ts.tileAmt}>{fmt(month?.moneyOut ?? 0)}</Text>
            </Card>
          </View>

          <SectionTitle title={t.tx.listFor(name(selected ?? ''))} />
          {!list ? <ActivityIndicator color={colors.primary} style={{ marginVertical: 24 }} />
            : list.length === 0 ? <Text style={ts.empty}>{t.tx.none(name(selected ?? ''))}</Text>
            : (
              <Card style={{ paddingVertical: 4, marginBottom: 16 }}>
                {list.map((x, i, arr) => (
                  <ListRow key={x.id} last={i === arr.length - 1}
                    left={<TxIcon description={x.description} amount={x.amount} services={services} size={40} />}
                    title={x.description} subtitle={when(x.createdAt)}
                    right={<Text style={[ts.amt, x.amount > 0 && { color: colors.success }]}>{x.amount > 0 ? '+' : '−'}{fmt(Math.abs(x.amount))}</Text>} />
                ))}
              </Card>
            )}
        </View>
      )}
    </Screen>
  )
}

const ts = StyleSheet.create({
  spendRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 },
  lbl: { fontSize: 13, color: colors.muted },
  total: { fontSize: 30, fontWeight: '800', color: colors.text },
  chart: { height: 190, gap: 10, alignItems: 'flex-end', marginTop: 14, paddingHorizontal: 2 },
  barCol: { width: 44, height: '100%', justifyContent: 'flex-end', alignItems: 'center', gap: 6 },
  barAmt: { fontSize: 11, fontWeight: '600', color: colors.muted, width: 56, textAlign: 'center' },
  barAmtOn: { color: colors.primary, fontWeight: '800' },
  barTrack: { width: '100%', flex: 1, justifyContent: 'flex-end' },
  bar: { width: '100%', borderRadius: 10 },
  month: { fontSize: 12, color: colors.muted },
  tapHint: { fontSize: 12, color: colors.muted, textAlign: 'center', marginTop: 6 },
  tiles: { flexDirection: 'row', gap: 12, marginTop: 14 },
  tile: { flex: 1, alignItems: 'center', paddingVertical: 14, borderRadius: radius.lg },
  tileIc: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  tileAmt: { fontSize: 17, fontWeight: '800', color: colors.text, marginTop: 2 },
  amt: { fontSize: 14.5, fontWeight: '700', color: colors.text },
  empty: { textAlign: 'center', color: colors.muted, marginVertical: 24, fontSize: 14 },
})
