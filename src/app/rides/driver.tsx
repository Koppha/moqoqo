import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { Ride, RideDriverHome, RideOffer, RidePlace, RidePlaceSearch } from '../../../shared/api'
import { FoodCourier } from '../../components/FoodCourier'
import { Sheet } from '../../components/Sheet'
import { Button, Card, Header, Icon, ListRow, Screen, SectionTitle } from '../../components/ui'
import { useLanguage, useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { km, RIDE_TYPE_ICON, RIDES, secondsUntil } from '../../lib/rides'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/**
 * Driver mode (inside the super app): register, wait for EcoCash's approval, then go online. While online and on this
 * screen the location goes up every ~10 s and requests are polled every ~3 s. A fixed-price request is offered to one
 * driver at a time with a countdown; a passenger's own offer goes to drivers nearby. Also: cash commission owed (and
 * paying it), destination mode, earnings, and anything EcoCash still needs (a new, rejected or expiring document).
 */
export default function Driver() {
  const t = useT()
  const r = t.rides
  const { lang } = useLanguage()
  const { fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const [home, setHome] = useState<RideDriverHome | null>(null)
  const [offers, setOffers] = useState<RideOffer[]>([])
  const [busy, setBusy] = useState(false)
  const [destOpen, setDestOpen] = useState(false)
  const [destQuery, setDestQuery] = useState('')
  const [destFound, setDestFound] = useState<RidePlace[]>([])
  const [, tick] = useState(0)

  const load = useCallback(() => api<RideDriverHome>('/v1/rides/driver').then(setHome), [])
  useFocusEffect(useCallback(() => { load().catch(fail) }, [load, fail]))

  const approved = home?.driver?.status === 'approved'
  const online = approved && !!home?.driver?.online
  const { here, status } = useHere()

  // Location: sent when it changes, at most every 10 s, only while online.
  const lastSent = useRef(0)
  useEffect(() => {
    if (!online || !here) return
    const now = Date.now()
    if (now - lastSent.current < 10_000) return
    lastSent.current = now
    api('/v1/rides/driver/location', { body: here }).catch(() => {})
  }, [online, here])
  // Still standing in one place: resend every 10 s so the position stays fresh.
  useEffect(() => {
    if (!online) return
    const timer = setInterval(() => {
      if (here) api('/v1/rides/driver/location', { body: here }).catch(() => {})
    }, 10_000)
    return () => clearInterval(timer)
  }, [online, here])

  // Requests (every 3 s), and the countdown on a request offered to me alone.
  const current = home?.current ?? null
  useEffect(() => {
    if (!online || current) return
    let alive = true
    const poll = () => api<RideOffer[]>('/v1/rides/driver/offers').then((o) => alive && setOffers(o)).catch(() => {})
    poll()
    const timer = setInterval(poll, 3000)
    return () => { alive = false; clearInterval(timer) }
  }, [online, current])
  const counting = offers.some((o) => o.acceptBy)
  useEffect(() => {
    if (!counting) return
    const timer = setInterval(() => {
      tick((n) => n + 1)
      setOffers((xs) => xs.filter((o) => !o.acceptBy || secondsUntil(o.acceptBy) > 0))
    }, 1000)
    return () => clearInterval(timer)
  }, [counting])

  // Destination search (only while the sheet is open).
  useEffect(() => {
    if (!destOpen) return
    let alive = true
    const timer = setTimeout(() => {
      const bias = here ? `&lat=${here.lat.toFixed(2)}&lng=${here.lng.toFixed(2)}` : ''
      api<RidePlaceSearch>(`/v1/rides/places/search?q=${encodeURIComponent(destQuery.trim())}${bias}`).then((x) => alive && setDestFound(x.items)).catch(() => {})
    }, 350)
    return () => { alive = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destOpen, destQuery])

  const setOnline = async (on: boolean) => {
    if (on && !here) return toast(r.needLocation)
    setBusy(true)
    try {
      await api('/v1/rides/driver/online', { body: { online: on, at: here ?? undefined } })
      if (!on) setOffers([])
      await load()
    } catch (e) {
      fail(e)
      load().catch(() => {})
    } finally {
      setBusy(false)
    }
  }

  const accept = async (o: RideOffer) => {
    setBusy(true)
    try {
      const ride = await api<Ride>(`/v1/rides/${o.id}/accept`, { body: {} })
      toast(r.accepted)
      router.push({ pathname: '/rides/[id]', params: { id: ride.id } })
    } catch (e) {
      fail(e)
      setOffers((x) => x.filter((y) => y.id !== o.id))
    } finally {
      setBusy(false)
    }
  }
  const decline = (o: RideOffer) => {
    setOffers((x) => x.filter((y) => y.id !== o.id))
    api(`/v1/rides/${o.id}/decline`, { body: {} }).catch(() => {})
  }

  const settle = async () => {
    if (!home?.driver) return
    const owed = home.driver.commissionOwed
    const pin = await askPin({ label: r.settlePin(fmt(owed)), amount: owed })
    if (!pin) return
    try {
      await api('/v1/rides/driver/settle', { body: { pin } })
      toast(r.settled)
      await load()
    } catch (e) { fail(e) }
  }

  const setDestination = async (p: RidePlace | null) => {
    try {
      if (p) await api('/v1/rides/driver/destination', { method: 'PUT', body: { name: p.name, lat: p.lat, lng: p.lng } })
      else await api('/v1/rides/driver/destination', { method: 'DELETE' })
      setDestOpen(false)
      setDestQuery('')
      await load()
    } catch (e) { fail(e) }
  }

  if (!home) return <Screen><Header title={r.driverTitle} /><ActivityIndicator color={RIDES} style={{ marginTop: 32 }} /></Screen>
  const d = home.driver

  if (!d || d.status === 'rejected') {
    return (
      <Screen style={{ gap: 12 }}>
        <Header title={r.driverTitle} />
        <Card style={{ alignItems: 'center', gap: 10, paddingVertical: 24 }}>
          <View style={s.bigIc}><Icon name="car-sport" size={36} color="#fff" /></View>
          {d?.status === 'rejected' ? <Text style={s.title}>{r.rejected}</Text> : null}
          {d?.note ? <Text style={s.small}>{d.note}</Text> : null}
          <Text style={s.body}>{r.driveIntro}</Text>
          <Text style={s.small}>{r.requirements}</Text>
          <Button label={d ? r.applyAgain : r.register} onPress={() => router.push('/rides/register')} style={{ alignSelf: 'stretch', backgroundColor: RIDES }} />
        </Card>
      </Screen>
    )
  }

  // Something EcoCash still needs: newly required, sent back, expired, or expiring soon.
  const needed = home.needed.length ? (
    <Card style={[s.needed, home.needed.some((n) => n.blocking) && { borderColor: colors.danger }]}>
      <Text style={s.neededTitle}>{r.neededTitle}</Text>
      {home.needed.map((n) => (
        <View key={n.key} style={{ gap: 2 }}>
          <Text style={s.neededItem}>• {n.label[lang] || n.label.en} <Text style={[s.small, n.blocking && { color: colors.danger }]}>({r.why[n.why]})</Text></Text>
          {n.note ? <Text style={s.small}>{n.note}</Text> : null}
          {n.dueBy && !n.blocking ? <Text style={s.small}>{r.dueBy(new Date(n.dueBy).toLocaleDateString())}</Text> : null}
        </View>
      ))}
      <Button label={r.giveNow} onPress={() => router.push({ pathname: '/rides/register', params: { mode: 'update' } })} style={{ marginTop: 6, backgroundColor: RIDES }} />
    </Card>
  ) : null

  if (d.status !== 'approved') {
    return (
      <Screen style={{ gap: 12 }}>
        <Header title={r.driverTitle} />
        <Card style={{ alignItems: 'center', gap: 8, paddingVertical: 24 }}>
          <Icon name={d.status === 'pending' ? 'hourglass-outline' : 'ban'} size={40} color={d.status === 'pending' ? colors.warn : colors.danger} />
          <Text style={s.title}>{d.status === 'pending' ? r.pending : r.suspended}</Text>
          <Text style={s.small}>{d.status === 'pending' ? r.pendingHint : d.note ?? ''}</Text>
          <Text style={s.small}>{d.vehicle.colour} {d.vehicle.make} {d.vehicle.model} · {d.vehicle.plate}</Text>
        </Card>
        {needed}
      </Screen>
    )
  }

  const typeList = d.types.map((x) => r.typeNames[x]).join(', ')

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={r.driverTitle} />
      <Card style={[s.onlineCard, online && { backgroundColor: RIDES }]}>
        <View style={{ flex: 1 }}>
          <Text style={[s.title, { textAlign: 'left' }, online && { color: '#fff' }]}>{online ? r.online : r.offline}</Text>
          <Text style={[s.small, online && { color: '#E9DDFB' }]}>
            {online ? r.onlineHint : !home.canGoOnline ? r.blocked : status === 'denied' ? r.needLocation : r.goOnline}
          </Text>
        </View>
        <Switch value={online} onValueChange={setOnline} disabled={busy || (!online && !home.canGoOnline)} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={r.online} />
      </Card>
      {needed}

      {d.commissionOwed > 0 ? (
        <Card style={[s.owed, d.commissionOwed > home.debtLimit && { borderColor: colors.danger }]}>
          <Text style={s.owedTitle}>{r.owed(fmt(d.commissionOwed))}</Text>
          <Text style={s.small}>{r.owedLimit(fmt(home.debtLimit))}</Text>
          <Button label={r.settle} onPress={settle} style={{ marginTop: 6, backgroundColor: RIDES }} />
        </Card>
      ) : null}

      <FoodCourier online={online} rideBusy={!!current} />

      {current ? (
        <Pressable onPress={() => router.push({ pathname: '/rides/[id]', params: { id: current.id } })}>
          <Card style={s.offer}>
            <Text style={s.label}>{r.current_} · {r.driverStatus[current.status]}</Text>
            <Text style={s.route} numberOfLines={1}>{current.pickup.name} → {current.drop.name}</Text>
            <Text style={s.small}>{current.riderName ?? current.passenger?.name} · {r.pay[current.payMethod]}</Text>
          </Card>
        </Pressable>
      ) : online ? (
        <>
          <SectionTitle title={r.offers} />
          {offers.length === 0 ? <Text style={s.empty}>{r.noOffers}</Text> : offers.map((o) => {
            const left = o.acceptBy ? secondsUntil(o.acceptBy) : null
            return (
              <Card key={o.id} style={[s.offer, left != null && s.offerMine]}>
                <View style={s.offerTop}>
                  <View style={s.typeTag}><Icon name={RIDE_TYPE_ICON[o.rideType]} size={14} color={RIDES} /><Text style={s.typeTagText}>{r.typeNames[o.rideType]}</Text></View>
                  {o.pricing === 'offer' ? <Text style={s.small}>{r.offerTag}</Text> : null}
                  {left != null ? <Text style={s.countdown}>{r.acceptIn(left)}</Text> : null}
                </View>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                  <Text style={s.fare}>{fmt(o.fare)}</Text>
                  <Text style={s.small}>{r.youGet(fmt(o.payout))} · {r.pay[o.payMethod]}</Text>
                </View>
                <Text style={s.route} numberOfLines={1}>{o.pickup.name} → {o.drop.name}</Text>
                <Text style={s.small}>
                  {r.toPickup(km(o.toPickupKm))} · {r.trip(km(o.distanceKm))}{o.stops ? ` · ${r.stopsCount(o.stops)}` : ''} · {o.riderName ?? o.passenger.name}
                  {o.passenger.rating != null ? ` ★ ${o.passenger.rating.toFixed(1)}` : ''}
                </Text>
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <Button label={r.decline} variant="ghost" onPress={() => decline(o)} style={{ flex: 1, marginTop: 4 }} />
                  <Button label={r.accept} onPress={() => accept(o)} disabled={busy} style={{ flex: 1, marginTop: 4, backgroundColor: colors.success }} />
                </View>
              </Card>
            )
          })}
        </>
      ) : null}

      {/* Destination mode: only trips heading the driver's way. */}
      <Card style={s.dest}>
        <Icon name="flag-outline" size={20} color={RIDES} />
        <View style={{ flex: 1 }}>
          <Text style={s.route}>{d.destination ? r.destinationOn(d.destination.name) : r.destination}</Text>
          {!d.destination ? <Text style={s.small}>{r.destinationHint}</Text> : null}
        </View>
        <Pressable accessibilityRole="button" onPress={() => (d.destination ? setDestination(null) : setDestOpen(true))} hitSlop={8}>
          <Text style={s.link}>{d.destination ? r.destinationOff : r.destinationSet}</Text>
        </Pressable>
      </Card>

      <SectionTitle title={r.earnings} />
      <View style={s.tiles}>
        {([[r.today, home.earnings.today, home.earnings.tripsToday], [r.week, home.earnings.week, home.earnings.tripsWeek], [r.month, home.earnings.month, home.earnings.tripsMonth]] as const).map(([label, amount, n]) => (
          <Card key={label} style={s.tile}>
            <Text style={s.small}>{label}</Text>
            <Text style={s.tileAmt}>{fmt(amount)}</Text>
            <Text style={s.small}>{r.trips(n)}</Text>
          </Card>
        ))}
      </View>
      {home.earnings.tipsWeek > 0 ? <Text style={s.small}>{r.tipsWeek(fmt(home.earnings.tipsWeek))}</Text> : null}
      <Text style={s.note}>{r.walletNote(home.commissionPercent)}</Text>
      <Text style={s.small}>{d.vehicle.colour} {d.vehicle.make} {d.vehicle.model} · {d.vehicle.plate}{d.rating != null ? ` · ★ ${d.rating.toFixed(1)}` : ''}</Text>
      {typeList ? <Text style={s.small}>{r.approvedFor(typeList)}</Text> : null}
      <Button label={r.update} icon="document-text-outline" variant="ghost" onPress={() => router.push({ pathname: '/rides/register', params: { mode: 'update' } })} />

      {home.recent.length ? (
        <>
          <SectionTitle title={r.yourTrips} />
          <Card style={{ paddingVertical: 4 }}>
            {home.recent.map((x, i, arr) => (
              <ListRow key={x.id} last={i === arr.length - 1} onPress={() => router.push({ pathname: '/rides/[id]', params: { id: x.id } })}
                title={`${x.pickup.name} → ${x.drop.name}`} subtitle={`${r.driverStatus[x.status]} · ${new Date(x.createdAt).toLocaleDateString()}`}
                right={<Text style={s.amt}>{x.status === 'completed' ? `+${fmt(x.payout ?? 0)}` : '—'}</Text>} />
            ))}
          </Card>
        </>
      ) : null}

      <Sheet visible={destOpen} title={r.destination} onClose={() => setDestOpen(false)} typing>
        <TextInput style={s.input} value={destQuery} onChangeText={setDestQuery} placeholder={r.searchDrop} placeholderTextColor={colors.muted} accessibilityLabel={r.searchDrop} autoFocus maxLength={100} />
        {destFound.slice(0, 8).map((p, i) => (
          <Pressable key={`${i}-${p.lat}`} accessibilityRole="button" onPress={() => setDestination(p)} style={s.destRow}>
            <Icon name="location-outline" size={18} color={RIDES} /><Text style={s.route} numberOfLines={1}>{p.name}</Text>
          </Pressable>
        ))}
      </Sheet>
    </Screen>
  )
}

const s = StyleSheet.create({
  bigIc: { width: 72, height: 72, borderRadius: 36, backgroundColor: RIDES, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 18, fontWeight: '800', color: colors.text, textAlign: 'center' },
  body: { fontSize: 15, color: colors.text, textAlign: 'center', lineHeight: 21 },
  small: { fontSize: 13, color: colors.muted },
  label: { fontSize: 12.5, fontWeight: '700', color: colors.muted },
  link: { color: RIDES, fontWeight: '700', fontSize: 13 },
  onlineCard: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  needed: { gap: 6, borderWidth: 1.5, borderColor: colors.warn },
  neededTitle: { fontSize: 15, fontWeight: '800', color: colors.text },
  neededItem: { fontSize: 14, fontWeight: '600', color: colors.text },
  owed: { gap: 2, borderWidth: 1.5, borderColor: colors.warn },
  owedTitle: { fontSize: 14.5, fontWeight: '800', color: colors.text },
  offer: { gap: 6 },
  offerMine: { borderWidth: 2, borderColor: RIDES },
  offerTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  typeTag: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#F4EEFC', paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill },
  typeTagText: { color: RIDES, fontWeight: '700', fontSize: 12 },
  countdown: { marginLeft: 'auto', color: colors.danger, fontWeight: '800', fontSize: 14 },
  fare: { fontSize: 24, fontWeight: '800', color: colors.text },
  route: { fontSize: 15, fontWeight: '700', color: colors.text, flexShrink: 1 },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 12 },
  dest: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  destRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10 },
  tiles: { flexDirection: 'row', gap: 10 },
  tile: { flex: 1, alignItems: 'center', gap: 2, paddingVertical: 12, borderRadius: radius.lg },
  tileAmt: { fontSize: 16, fontWeight: '800', color: colors.text },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  amt: { fontSize: 14, fontWeight: '700', color: colors.success },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, color: colors.text, backgroundColor: colors.surface, marginBottom: 6 },
})
