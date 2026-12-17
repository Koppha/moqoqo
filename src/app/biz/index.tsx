import { LinearGradient } from 'expo-linear-gradient'
import { router, useFocusEffect, type Href } from 'expo-router'
import { useCallback, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { AgentSummary, MerchantSummary, Transaction as ApiTransaction } from '../../../shared/api'
import { FloatCard } from '../../components/FloatCard'
import { ShortcutTile } from '../../components/MiniApps'
import { TxIcon } from '../../components/TxIcon'
import { NoticeBanners } from '../../components/Maintenance'
import { useLightStatusBar } from '../../components/useLightStatusBar'
import { ActionButton, Avatar, Card, Icon, ListRow, SectionTitle, type IconName } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { useServices } from '../../lib/services'
import { fmt } from '../../lib/format'
import { CONTENT_MAX } from '../../lib/layout'
import { dayLabel, toMessage } from '../../lib/mappers'
import { useAppState } from '../../state/AppState'
import { colors, gradients, radius } from '../../theme'

/**
 * Business home: agents see float and today's cash in/out; merchants see today's sales and who still has to pay.
 * Agents take cash out at an ATM from their float. Merchants cash out (agent or ATM), buy airtime and bundles, pay
 * other merchants and send to the bank from their takings, and keep their business profile.
 */
export default function BusinessHome() {
  const t = useT()
  const { services } = useServices()
  const insets = useSafeAreaInsets()
  const { state } = useAppState()
  const me = state.me
  const isAgent = me?.role === 'agent'
  const [agent, setAgent] = useState<AgentSummary | null>(null)
  const [merchant, setMerchant] = useState<MerchantSummary | null>(null)
  // Merchants that own a hotel or guest house get a "My property" tile (check-ins, arrivals).
  const [hostsStays, setHostsStays] = useState(false)
  // ...and restaurants get a Kitchen tile (incoming food orders, menu).
  const [hasKitchen, setHasKitchen] = useState(false)
  useLightStatusBar()

  // Refresh on focus and whenever money moves or a message changes (a customer approved or paid).
  const msgCount = Object.values(state.messages).reduce((n, list) => n + list.length, 0)
  useFocusEffect(useCallback(() => {
    if (!me) return
    const load = isAgent
      ? api<AgentSummary>('/v1/agent/summary').then(setAgent)
      : api<MerchantSummary>('/v1/merchant/summary').then(setMerchant)
    load.catch(() => {})
    if (!isAgent) api<{ properties: unknown[] }>('/v1/stays/host').then((h) => setHostsStays(h.properties.length > 0)).catch(() => {})
    if (!isAgent) api<{ restaurants: unknown[] }>('/v1/food/kitchen').then((k) => setHasKitchen(k.restaurants.length > 0)).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refetch triggers
  }, [me?.id, isAgent, state.balance, state.transactions.length, msgCount]))

  // Loading the account (just signed in, or just opened from EcoCash Super App).
  if (!me) return <View style={{ flex: 1, backgroundColor: colors.bg, justifyContent: 'center' }}><ActivityIndicator color={colors.primary} /></View>
  if (isAgent) return <AgentHome summary={agent} />
  const recent: ApiTransaction[] = (isAgent ? agent?.recent : merchant?.recent) ?? []
  const [whole, cents] = fmt(isAgent ? state.balance : merchant?.salesToday.total ?? 0).slice(1).split('.')
  const actions: { icon: IconName; label: string; to: Href }[] = isAgent
    ? [
        { icon: 'arrow-down-circle-outline', label: t.biz.cashIn, to: '/biz-action/cash-in' },
        { icon: 'arrow-up-circle-outline', label: t.biz.cashOut, to: '/receive?purpose=cashout' },
        { icon: 'person-add-outline', label: t.biz.register, to: '/biz-action/register' },
        { icon: 'cash-outline', label: t.atm.title, to: '/atm' },
      ]
    : [
        { icon: 'qr-code-outline', label: t.receive.title, to: '/receive' },
        { icon: 'receipt-outline', label: t.biz.charge, to: '/biz-action/charge' },
        { icon: 'print-outline', label: t.receive.myQr, to: '/my-qr' },
        // At an agent (pay their code) or a cardless ATM.
        { icon: 'cash-outline', label: t.biz.cashOut, to: '/cashout' },
      ]
  // Merchants spend their takings like a wallet: airtime and bundles (theirs or anyone's), another merchant, the bank.
  const spend: { icon: IconName; color: string; label: string; to: Href }[] = isAgent ? [] : [
    { icon: 'call', color: '#16A34A', label: t.biz.airtime, to: { pathname: '/service/[id]', params: { id: 'svc-airtime' } } },
    { icon: 'wifi', color: '#0EA5E9', label: t.biz.bundles, to: { pathname: '/service/[id]', params: { id: 'svc-bundles' } } },
    { icon: 'storefront', color: '#E8590C', label: t.biz.payMerchant, to: '/pay' },
    { icon: 'business', color: '#4F46E5', label: t.biz.bank, to: '/bank' },
    // Cardless ATM cash from the takings (number + code at a partner ATM), like agents and customers.
    { icon: 'cash', color: '#16A34A', label: t.atm.title, to: '/atm' },
    { icon: 'add-circle', color: '#0F766E', label: t.biz.addBank, to: '/biz-bank-account' },
    { icon: 'bag-handle', color: '#DB2777', label: t.shop.title, to: '/shop' },
    { icon: 'person-circle', color: '#64748B', label: t.biz.profile, to: '/biz-profile' },
    ...(hasKitchen ? [{ icon: 'restaurant' as IconName, color: '#EA580C', label: t.food.kitchenTitle, to: '/food/kitchen' as Href }] : []),
    ...(hostsStays ? [{ icon: 'bed' as IconName, color: '#7C3AED', label: t.stays.hostTitle, to: '/stays/host' as Href }] : []),
    ...(/taxi/i.test(me.businessName ?? '') ? [{ icon: 'bus' as IconName, color: '#CA8A04', label: t.biz.taxi, to: '/taxi' as Href }] : []),
  ]

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ paddingBottom: 24 }}>
      <LinearGradient colors={gradients.hero} start={{ x: 0, y: 0 }} end={{ x: 0.6, y: 1 }} style={[s.hero, { paddingTop: insets.top + 12 }]}>
        <View style={s.column}>
          <Text style={s.business}>{me.businessName ?? me.name}</Text>
          {me.code && <Text style={s.code}>{isAgent ? t.biz.agent(me.code) : t.biz.merchant(me.code)}</Text>}
          <Text style={s.label}>{isAgent ? t.biz.float : t.biz.salesToday}</Text>
          <Text style={s.amount}>M{whole}<Text style={s.cents}>.{cents}</Text></Text>
          {!isAgent && merchant && <Text style={s.sub}>{t.biz.count(merchant.salesToday.count)}</Text>}
          {!state.online && <Text style={s.offline}>{t.common.offline}</Text>}
        </View>
      </LinearGradient>

      <View style={s.column}>
        <View style={s.actions}>
          {actions.map((a) => <ActionButton key={a.label} icon={a.icon} label={a.label} onPress={() => router.push(a.to)} />)}
        </View>
        <NoticeBanners />

        {spend.length > 0 && (
          <>
            <SectionTitle title={t.biz.services} />
            <Card style={s.services}>
              {spend.map((x) => <ShortcutTile key={x.label} icon={x.icon} color={x.color} label={x.label} onPress={() => router.push(x.to)} />)}
            </Card>
          </>
        )}

        {isAgent && agent && (
          <View style={s.tiles}>
            <Tile label={t.biz.cashInToday} value={fmt(agent.cashInToday.total)} sub={t.biz.count(agent.cashInToday.count)} />
            <Tile label={t.biz.cashOutToday} value={fmt(agent.cashOutToday.total)} sub={t.biz.count(agent.cashOutToday.count)} />
            <Tile label={t.biz.commission} value={fmt(agent.commissionToday)} />
          </View>
        )}

        {!isAgent && merchant && merchant.pending.length > 0 && (
          <>
            <SectionTitle title={t.biz.waiting} />
            <Card style={{ paddingVertical: 4 }}>
              {merchant.pending.map((m, i) => {
                const chat = state.chats[m.chatId]
                const customer = chat?.members.find((u) => u.id !== me.id)
                const v = toMessage(m, me.id, chat?.members ?? [], false)
                return (
                  <ListRow key={m.id} last={i === merchant.pending.length - 1} onPress={() => router.push(`/chat/${m.chatId}`)}
                    left={<Avatar name={customer?.name ?? '?'} size={42} />}
                    title={customer?.name ?? ''} subtitle={v.time}
                    right={<Text style={s.rowAmount}>{fmt((m.request?.amount ?? 0) - (m.request?.paid ?? 0))}</Text>} />
                )
              })}
            </Card>
          </>
        )}

        <SectionTitle title={t.biz.recent} />
        <Card style={{ paddingVertical: 4 }}>
          {recent.length === 0 && <Text style={s.none}>{t.biz.none}</Text>}
          {recent.map((x, i) => {
            return (
              <ListRow key={x.id} last={i === recent.length - 1}
                left={<TxIcon description={x.description} amount={x.amount} services={services} size={42} />}
                title={x.counterpartyName} subtitle={`${x.description} · ${dayLabel(x.createdAt, t.common.weekdays)}`}
                right={<Text style={[s.rowAmount, x.amount > 0 && { color: colors.success }]}>{x.amount > 0 ? '+' : '−'}{fmt(Math.abs(x.amount))}</Text>} />
            )
          })}
        </Card>
      </View>
    </ScrollView>
  )
}

type GridItem = { icon: IconName; label: string; to: Href }

/** A white card with an icon and its name, three to a row (like the EcoCash agent app). */
function GridTile({ item }: { item: GridItem }) {
  return (
    <Pressable accessibilityRole="button" onPress={() => router.push(item.to)} style={({ pressed }) => [s.gridTile, pressed && { opacity: 0.75 }]}>
      <Icon name={item.icon} size={26} color={colors.primary} />
      <Text style={s.gridLabel} numberOfLines={2}>{item.label}</Text>
    </Pressable>
  )
}

/**
 * Agent home, laid out like the EcoCash agent app: today's card (account, earned today, commission this month),
 * Available services (recharge, bill pay, deposit and withdraw cash, add money, transfer to bank, ATM), Registration &
 * upgrade (register a wallet, upgrade a customer's KYC, add a bank account), then today's cash in/out and recent.
 */
function AgentHome({ summary }: { summary: AgentSummary | null }) {
  const t = useT()
  const { services } = useServices()
  const insets = useSafeAreaInsets()
  const { state } = useAppState()
  const me = state.me!
  const services1: GridItem[] = [
    { icon: 'phone-portrait-outline', label: t.biz.recharge, to: { pathname: '/service/[id]', params: { id: 'svc-airtime' } } },
    { icon: 'receipt-outline', label: t.biz.billPay, to: '/bills' },
    { icon: 'arrow-down-circle-outline', label: t.biz.depositCash, to: '/biz-action/cash-in' },
    { icon: 'arrow-up-circle-outline', label: t.biz.withdrawCash, to: '/receive?purpose=cashout' },
    { icon: 'wallet-outline', label: t.biz.addMoney, to: '/topup' },
    { icon: 'business-outline', label: t.biz.transferBank, to: '/bank' },
    { icon: 'cash-outline', label: t.atm.title, to: '/atm' },
    { icon: 'storefront-outline', label: t.biz.payMerchant, to: '/pay' },
    { icon: 'trending-up-outline', label: t.floatOpt.title, to: '/biz-float' },
    { icon: 'qr-code-outline', label: t.receive.myQr, to: '/biz/qr' },
    { icon: 'time-outline', label: t.biz.tabHistory, to: '/biz/history' },
    { icon: 'person-circle-outline', label: t.biz.profile, to: '/biz-profile' },
  ]
  const services2: GridItem[] = [
    { icon: 'person-add-outline', label: t.biz.registration, to: '/biz-action/register' },
    { icon: 'shield-checkmark-outline', label: t.biz.upgrade, to: '/biz-upgrade' },
    { icon: 'add-circle-outline', label: t.biz.addBank, to: '/biz-bank-account' },
  ]
  const recent = summary?.recent ?? []
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ paddingBottom: 24, paddingTop: insets.top + 12 }}>
      <View style={s.column}>
        <Text style={s.welcome}>{t.biz.welcomeAgent(me.name.split(' ')[0])}</Text>
        <NoticeBanners />
        <Pressable accessibilityRole="button" onPress={() => router.push('/biz/history')} style={s.todayCard}>
          <View style={s.todayTop}>
            <Text style={s.todayTitle}>{t.biz.today}</Text>
            <Text style={s.currency}>LSL</Text>
            <View style={{ flex: 1 }} />
            <Icon name="chevron-forward" size={20} color={colors.muted} />
          </View>
          <View style={s.todayTop}>
            <Text style={s.account}>{me.code ? t.biz.agent(me.code) : me.name}</Text>
            <Text style={s.primaryPill}>{t.biz.primary}</Text>
          </View>
          <Text style={s.floatLine}>{t.biz.float}: <Text style={s.floatValue}>{fmt(state.balance)}</Text></Text>
          <View style={s.todayRow}>
            <View style={{ flex: 1 }}>
              <Text style={s.smallCaps}>{t.biz.earned}</Text>
              <Text style={s.todayValue}>{fmt(summary?.commissionToday ?? 0)}</Text>
            </View>
            <View style={s.divider} />
            <View style={{ flex: 1, alignItems: 'flex-end' }}>
              <Text style={s.smallCaps}>{t.biz.commissionMonth}</Text>
              <Text style={s.todayValue}>{fmt(summary?.commissionMonth ?? 0)}</Text>
            </View>
          </View>
          {!state.online && <Text style={[s.offline, { color: colors.warn }]}>{t.common.offline}</Text>}
        </Pressable>
        <FloatCard />

        <ServicePages title={t.biz.availableServices} items={services1} />
        <Text style={s.gridTitle}>{t.biz.regUpgrade}</Text>
        <View style={s.grid}>{services2.map((x) => <GridTile key={x.label} item={x} />)}</View>

        {summary && (
          <View style={s.tiles}>
            <Tile label={t.biz.cashInToday} value={fmt(summary.cashInToday.total)} sub={t.biz.count(summary.cashInToday.count)} />
            <Tile label={t.biz.cashOutToday} value={fmt(summary.cashOutToday.total)} sub={t.biz.count(summary.cashOutToday.count)} />
          </View>
        )}

        <SectionTitle title={t.biz.recent} />
        <Card style={{ paddingVertical: 4 }}>
          {recent.length === 0 && <Text style={s.none}>{t.biz.none}</Text>}
          {recent.slice(0, 8).map((x, i, arr) => (
            <ListRow key={x.id} last={i === arr.length - 1}
              left={<TxIcon description={x.description} amount={x.amount} services={services} size={42} />}
              title={x.counterpartyName} subtitle={`${x.description} · ${dayLabel(x.createdAt, t.common.weekdays)}`}
              right={<Text style={[s.rowAmount, x.amount > 0 && { color: colors.success }]}>{x.amount > 0 ? '+' : '−'}{fmt(Math.abs(x.amount))}</Text>} />
          ))}
        </Card>
      </View>
    </ScrollView>
  )
}

/**
 * Available services like the agent app: six to a page (two rows of three), swiped sideways with dots under them;
 * View all shows every service at once.
 */
const PER_PAGE = 6
function ServicePages({ title, items }: { title: string; items: GridItem[] }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const [width, setWidth] = useState(0)
  const [page, setPage] = useState(0)
  const pages = Array.from({ length: Math.ceil(items.length / PER_PAGE) }, (_, i) => items.slice(i * PER_PAGE, (i + 1) * PER_PAGE))
  return (
    <>
      <View style={s.pagesHead}>
        <Text style={[s.gridTitle, { marginTop: 0, marginBottom: 0, flex: 1 }]}>{title}</Text>
        {pages.length > 1 && (
          <Pressable accessibilityRole="button" onPress={() => setAll((v) => !v)} hitSlop={8}>
            <Text style={s.viewAll}>{all ? t.biz.showLess : t.biz.viewAll}</Text>
          </Pressable>
        )}
      </View>
      {all || pages.length < 2 ? (
        <View style={s.grid}>{items.map((x) => <GridTile key={x.label} item={x} />)}</View>
      ) : (
        <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {width > 0 && (
            <ScrollView horizontal pagingEnabled showsHorizontalScrollIndicator={false}
              onMomentumScrollEnd={(e) => setPage(Math.round(e.nativeEvent.contentOffset.x / width))}>
              {pages.map((p, i) => (
                <View key={i} style={{ width }} accessibilityLabel={t.biz.servicesPage(i + 1, pages.length)}>
                  <View style={s.grid}>{p.map((x) => <GridTile key={x.label} item={x} />)}</View>
                </View>
              ))}
            </ScrollView>
          )}
          <View style={s.dots}>{pages.map((_, i) => <View key={i} style={[s.dot, i === page && s.dotOn]} />)}</View>
        </View>
      )}
    </>
  )
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card style={s.tile}>
      <Text style={s.tileLabel}>{label}</Text>
      <Text style={s.tileValue}>{value}</Text>
      {sub && <Text style={s.tileSub}>{sub}</Text>}
    </Card>
  )
}

const s = StyleSheet.create({
  hero: { paddingHorizontal: 16, paddingBottom: 26, borderBottomLeftRadius: radius.xl, borderBottomRightRadius: radius.xl },
  column: { width: '100%', maxWidth: CONTENT_MAX, alignSelf: 'center', paddingHorizontal: 16 },
  business: { color: colors.heroText, fontSize: 20, fontWeight: '800' },
  code: { color: colors.heroMuted, fontSize: 13, marginTop: 2 },
  label: { color: colors.heroMuted, fontSize: 13, marginTop: 20 },
  amount: { color: colors.heroText, fontSize: 36, fontWeight: '800', marginTop: 2 },
  cents: { fontSize: 24, fontWeight: '700' },
  sub: { color: colors.heroMuted, fontSize: 13, marginTop: 2 },
  offline: { color: '#FCD34D', fontSize: 12.5, marginTop: 8 },
  actions: { flexDirection: 'row', backgroundColor: colors.surface, marginTop: 16, paddingVertical: 16, paddingHorizontal: 6, borderRadius: radius.lg },
  services: { flexDirection: 'row', flexWrap: 'wrap', rowGap: 16, paddingVertical: 16, paddingHorizontal: 4 },
  tiles: { flexDirection: 'row', gap: 10, marginTop: 16 },
  tile: { flex: 1, padding: 12, borderRadius: radius.md },
  tileLabel: { fontSize: 11.5, color: colors.muted },
  tileValue: { fontSize: 16, fontWeight: '800', color: colors.text, marginTop: 4 },
  tileSub: { fontSize: 11.5, color: colors.muted, marginTop: 2 },
  rowAmount: { fontSize: 15, fontWeight: '700', color: colors.text },
  none: { color: colors.muted, textAlign: 'center', paddingVertical: 20 },
  welcome: { fontSize: 19, fontWeight: '700', color: colors.text, textAlign: 'center', marginBottom: 14 },
  todayCard: { backgroundColor: colors.surface, borderRadius: radius.lg, padding: 16, borderWidth: 1, borderColor: colors.border },
  todayTop: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 8 },
  todayTitle: { fontSize: 17, fontWeight: '600', color: colors.text },
  currency: { fontSize: 12.5, fontWeight: '700', color: colors.primary, backgroundColor: colors.primarySoft, paddingHorizontal: 10, paddingVertical: 3, borderRadius: radius.pill, overflow: 'hidden' },
  account: { fontSize: 13.5, color: colors.muted },
  primaryPill: { fontSize: 11.5, fontWeight: '600', color: colors.primary, backgroundColor: colors.primarySoft, paddingHorizontal: 10, paddingVertical: 2, borderRadius: radius.pill, overflow: 'hidden' },
  floatLine: { fontSize: 13.5, color: colors.muted, marginBottom: 6 },
  floatValue: { fontSize: 15, fontWeight: '800', color: colors.text },
  todayRow: { flexDirection: 'row', alignItems: 'center', borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 12, marginTop: 4 },
  divider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch', backgroundColor: colors.border, marginHorizontal: 12 },
  smallCaps: { fontSize: 11.5, fontWeight: '600', color: colors.muted, textTransform: 'uppercase', letterSpacing: 0.4 },
  todayValue: { fontSize: 18, fontWeight: '800', color: colors.text, marginTop: 4 },
  pagesHead: { flexDirection: 'row', alignItems: 'center', marginTop: 22, marginBottom: 10 },
  viewAll: { fontSize: 14, fontWeight: '700', color: colors.primary },
  dots: { flexDirection: 'row', justifyContent: 'center', gap: 6, marginTop: 10 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.border },
  dotOn: { width: 16, backgroundColor: colors.primary },
  gridTitle: { fontSize: 15.5, fontWeight: '600', color: colors.text, marginTop: 22, marginBottom: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  gridTile: { width: '31.5%', minHeight: 92, backgroundColor: colors.surface, borderRadius: radius.md, padding: 12, justifyContent: 'space-between', borderWidth: 1, borderColor: colors.border },
  gridLabel: { fontSize: 13, fontWeight: '600', color: colors.text, marginTop: 10 },
})
