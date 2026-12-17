import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import type { Ride, RideDriverHome, RideOffer } from '../../../shared/api'
import { FoodCourier } from '../../components/FoodCourier'
import { Button, Card, Header, Icon, ListRow, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { km, RIDES } from '../../lib/rides'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/**
 * Driver mode (the BRS's driver app, inside the super app): register, wait for ETL's approval, then go online. While
 * online and on this screen: the location goes up every ~10 s and nearby requests are polled every ~4 s.
 */
export default function Driver() {
  const t = useT()
  const r = t.rides
  const { fail, toast } = useMoqoqo()
  const [home, setHome] = useState<RideDriverHome | null>(null)
  const [offers, setOffers] = useState<RideOffer[]>([])
  const [busy, setBusy] = useState(false)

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

  // Requests near me (every 4 s), and my current ride.
  const current = home?.current ?? null
  useEffect(() => {
    if (!online || current) return
    let alive = true
    const poll = () => api<RideOffer[]>('/v1/rides/driver/offers').then((o) => alive && setOffers(o)).catch(() => {})
    poll()
    const timer = setInterval(poll, 4000)
    return () => { alive = false; clearInterval(timer) }
  }, [online, current])

  const setOnline = async (on: boolean) => {
    if (on && !here) return toast(r.needLocation)
    setBusy(true)
    try {
      await api('/v1/rides/driver/online', { body: { online: on, at: here ?? undefined } })
      if (!on) setOffers([])
      await load()
    } catch (e) {
      fail(e)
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
      </Screen>
    )
  }

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={r.driverTitle} />
      <Card style={[s.onlineCard, online && { backgroundColor: RIDES }]}>
        <View style={{ flex: 1 }}>
          <Text style={[s.title, online && { color: '#fff' }]}>{online ? r.online : r.offline}</Text>
          <Text style={[s.small, online && { color: '#D1D5DB' }]}>{online ? r.onlineHint : status === 'denied' ? r.needLocation : r.goOnline}</Text>
        </View>
        <Switch value={online} onValueChange={setOnline} disabled={busy} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={r.online} />
      </Card>
      <FoodCourier online={online} rideBusy={!!current} />

      {current ? (
        <Pressable onPress={() => router.push({ pathname: '/rides/[id]', params: { id: current.id } })}>
          <Card style={s.offer}>
            <Text style={s.label}>{r.current_} · {r.driverStatus[current.status]}</Text>
            <Text style={s.route} numberOfLines={1}>{current.pickup.name} → {current.drop.name}</Text>
            <Text style={s.small}>{current.passenger?.name} · {r.youGet(fmt(current.payout ?? 0))}</Text>
          </Card>
        </Pressable>
      ) : online ? (
        <>
          <SectionTitle title={r.offers} />
          {offers.length === 0 ? <Text style={s.empty}>{r.noOffers}</Text> : offers.map((o) => (
            <Card key={o.id} style={s.offer}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <Text style={s.fare}>{fmt(o.fare)}</Text>
                <Text style={s.small}>{r.youGet(fmt(o.payout))}</Text>
              </View>
              <Text style={s.route} numberOfLines={1}>{o.pickup.name} → {o.drop.name}</Text>
              <Text style={s.small}>{r.toPickup(km(o.toPickupKm))} · {r.trip(km(o.distanceKm))} · {o.passenger.name}{o.passenger.rating != null ? ` ★ ${o.passenger.rating.toFixed(1)}` : ''}</Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Button label={r.decline} variant="ghost" onPress={() => decline(o)} style={{ flex: 1, marginTop: 4 }} />
                <Button label={r.accept} onPress={() => accept(o)} disabled={busy} style={{ flex: 1, marginTop: 4, backgroundColor: colors.success }} />
              </View>
            </Card>
          ))}
        </>
      ) : null}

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
      <Text style={s.note}>{r.walletNote(home.commissionPercent)}</Text>
      <Text style={s.small}>{d.vehicle.colour} {d.vehicle.make} {d.vehicle.model} · {d.vehicle.plate}{d.rating != null ? ` · ★ ${d.rating.toFixed(1)}` : ''}</Text>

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
    </Screen>
  )
}

const s = StyleSheet.create({
  bigIc: { width: 72, height: 72, borderRadius: 36, backgroundColor: RIDES, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 18, fontWeight: '800', color: colors.text, textAlign: 'center' },
  body: { fontSize: 15, color: colors.text, textAlign: 'center', lineHeight: 21 },
  small: { fontSize: 13, color: colors.muted },
  label: { fontSize: 12.5, fontWeight: '700', color: colors.muted },
  onlineCard: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  offer: { gap: 6 },
  fare: { fontSize: 24, fontWeight: '800', color: colors.text },
  route: { fontSize: 15, fontWeight: '700', color: colors.text },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 12 },
  tiles: { flexDirection: 'row', gap: 10 },
  tile: { flex: 1, alignItems: 'center', gap: 2, paddingVertical: 12, borderRadius: radius.lg },
  tileAmt: { fontSize: 16, fontWeight: '800', color: colors.text },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  amt: { fontSize: 14, fontWeight: '700', color: colors.success },
})
