import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { Ride, RideHome, RidePlace, RidePoint, RideQuote } from '../../../shared/api'
import { RideMap, type RidePin } from '../../components/RideMap'
import { Button, Card, Header, Icon, ListRow, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { ACTIVE_RIDE, km, newClientId, RIDES } from '../../lib/rides'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/**
 * Rides (passenger): pickup (the phone's location, or a tap on the map), drop-off (a popular place or a tap on the map),
 * then the passenger's own fare offer (not below the day/night minimum). The fare is held with the PIN until the trip ends.
 */
export default function Rides() {
  const t = useT()
  const r = t.rides
  const { fail } = useMoqoqo()
  const { askPin } = useDialogs()
  const { here, status } = useHere()
  const [home, setHome] = useState<RideHome | null>(null)
  const [pickup, setPickup] = useState<RidePlace | null>(null)
  const [drop, setDrop] = useState<RidePlace | null>(null)
  const [picking, setPicking] = useState<'pickup' | 'drop' | null>(null)
  const [quote, setQuote] = useState<RideQuote | null>(null)
  const [offer, setOffer] = useState('')
  const [busy, setBusy] = useState(false)
  const clientId = useRef(newClientId())

  const load = useCallback(() => {
    api<RideHome>('/v1/rides').then(setHome).catch(fail)
  }, [fail])
  useFocusEffect(load)

  // Pickup follows the phone until the person picks another point.
  const from: RidePlace | null = useMemo(() => pickup ?? (here ? { ...here, name: r.myLocation } : null), [pickup, here, r.myLocation])

  useEffect(() => {
    if (!from || !drop) return
    let alive = true
    api<RideQuote>('/v1/rides/quote', { body: { pickup: { lat: from.lat, lng: from.lng }, drop: { lat: drop.lat, lng: drop.lng } } })
      .then((q) => {
        if (!alive) return
        setQuote(q)
        setOffer((o) => (o ? o : String(q.suggestedFare)))
      })
      .catch(() => {})
    return () => { alive = false }
    // Re-quote when the points move, not on every location tick of the same pickup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from?.lat.toFixed(4), from?.lng.toFixed(4), drop?.lat, drop?.lng])

  const pins = useMemo(() => {
    const p: RidePin[] = []
    if (from) p.push({ ...from, kind: 'pickup', label: from.name })
    if (drop) p.push({ ...drop, kind: 'drop', label: drop.name })
    for (const c of quote?.drivers ?? []) p.push({ ...c, kind: 'car' })
    return p
  }, [from, drop, quote])

  const onPick = (pt: RidePoint) => {
    if (picking === 'pickup' || (!picking && !from)) setPickup({ ...pt, name: r.pinnedPlace })
    else if (picking === 'drop' || !drop) { setDrop({ ...pt, name: r.pinnedPlace }); setOffer('') }
    setPicking(null)
  }

  if (!home) return <Screen><Header title={r.title} /><ActivityIndicator color={RIDES} style={{ marginTop: 32 }} /></Screen>

  const current = home.current && ACTIVE_RIDE.includes(home.current.status) ? home.current : null
  const min = quote?.minFare ?? home.minFare
  const night = quote?.night ?? home.night
  const fare = Math.round(Number(offer) * 100) / 100
  const ok = !!from && !!drop && fare >= min

  const request = async () => {
    if (!from || !drop) return
    const pin = await askPin({ label: r.pinLabel(fmt(fare)), amount: fare })
    if (!pin) return
    setBusy(true)
    try {
      const ride = await api<Ride>('/v1/rides', { body: { pickup: from, drop, fare, pin, clientId: clientId.current } })
      clientId.current = newClientId()
      router.push({ pathname: '/rides/[id]', params: { id: ride.id } })
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const driveButton = (
    <Pressable accessibilityRole="button" onPress={() => router.push('/rides/driver')} style={s.drive}>
      <Icon name="car-sport" size={16} color="#fff" />
      <Text style={s.driveText}>{r.drive}</Text>
    </Pressable>
  )

  return (
    <Screen style={{ gap: 12 }} footer={current ? undefined : (
      <View style={s.footer}>
        <Button label={busy ? '…' : r.request(fmt(ok ? fare : min))} onPress={request} disabled={!ok || busy || !home.enabled} style={{ marginTop: 0, backgroundColor: RIDES }} />
      </View>
    )}>
      <Header title={r.title} right={driveButton} />
      {current ? (
        <Pressable onPress={() => router.push({ pathname: '/rides/[id]', params: { id: current.id } })}>
          <Card style={s.current}>
            <Icon name="car" size={22} color="#fff" />
            <View style={{ flex: 1 }}>
              <Text style={s.currentTitle}>{r.current} · {r.status[current.status]}</Text>
              <Text style={s.currentSub} numberOfLines={1}>{current.pickup.name} → {current.drop.name}</Text>
            </View>
            <Icon name="chevron-forward" size={18} color="#fff" />
          </Card>
        </Pressable>
      ) : null}

      <RideMap pins={pins} onPick={onPick} fitKey={`${drop?.lat ?? ''}`} />
      {picking ? <Text style={s.hint}>{picking === 'pickup' ? r.tapMapPickup : r.tapMapDrop}</Text>
        : status === 'denied' && !pickup ? <Text style={s.hint}>{r.noLocation}</Text> : null}

      <Card style={{ gap: 10 }}>
        <PointRow color={colors.success} label={r.from} value={from?.name ?? (status === 'asking' ? r.locating : r.tapMapPickup)}
          action={r.pickOnMap} onAction={() => setPicking('pickup')} />
        <View style={s.sep} />
        <PointRow color={colors.danger} label={r.to} value={drop?.name ?? '—'} action={r.pickOnMap} onAction={() => setPicking('drop')} />
      </Card>

      {!drop ? (
        <>
          <SectionTitle title={r.popular} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {home.places.map((p) => (
              <Pressable key={p.id} accessibilityRole="button" onPress={() => { setDrop(p); setOffer('') }} style={s.chip}>
                <Icon name="location" size={14} color={RIDES} />
                <Text style={s.chipText} numberOfLines={1}>{p.name}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </>
      ) : (
        <Card style={{ gap: 8 }}>
          {quote ? (
            <Text style={s.small}>{r.distance(km(quote.distanceKm))} · {r.carsNear(quote.drivers.length)}</Text>
          ) : <ActivityIndicator color={RIDES} />}
          <Text style={s.label}>{r.yourOffer}</Text>
          <View style={s.offerRow}>
            <Text style={s.m}>M</Text>
            <TextInput style={s.offer} value={offer} onChangeText={(v) => setOffer(v.replace(/[^\d.]/g, ''))} keyboardType="decimal-pad" maxLength={7}
              accessibilityLabel={r.yourOffer} placeholder={String(min)} placeholderTextColor={colors.muted} />
            <Pressable onPress={() => { setDrop(null); setQuote(null); setOffer('') }}><Text style={s.link}>{r.change}</Text></Pressable>
          </View>
          <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            {quote ? <Pressable onPress={() => setOffer(String(quote.suggestedFare))} style={s.pill}><Text style={s.pillText}>{r.suggested(fmt(quote.suggestedFare))}</Text></Pressable> : null}
            <Text style={[s.small, fare > 0 && fare < min && { color: colors.danger }]}>{fare > 0 && fare < min ? r.belowMin(fmt(min)) : r.minimum(fmt(min), night)}</Text>
          </View>
        </Card>
      )}

      <Text style={s.note}>{r.minHint(fmt(home.dayMinFare), fmt(home.nightMinFare))} {r.cashless}</Text>

      <SectionTitle title={r.recent} />
      {home.recent.length ? (
        <Card style={{ paddingVertical: 4 }}>
          {home.recent.map((x, i, arr) => (
            <ListRow key={x.id} last={i === arr.length - 1} onPress={() => router.push({ pathname: '/rides/[id]', params: { id: x.id } })}
              left={<View style={s.recentIc}><Icon name="car" size={18} color={RIDES} /></View>}
              title={`${x.pickup.name} → ${x.drop.name}`} subtitle={`${r.status[x.status]} · ${new Date(x.createdAt).toLocaleDateString()}`}
              right={<Text style={s.fare}>{fmt(x.fare)}</Text>} />
          ))}
        </Card>
      ) : <Text style={s.empty}>{r.noRecent}</Text>}
    </Screen>
  )
}

function PointRow({ color, label, value, action, onAction }: { color: string; label: string; value: string; action: string; onAction: () => void }) {
  return (
    <View style={s.point}>
      <View style={[s.dot, { backgroundColor: color }]} />
      <View style={{ flex: 1 }}>
        <Text style={s.pointLabel}>{label}</Text>
        <Text style={s.pointValue} numberOfLines={1}>{value}</Text>
      </View>
      <Pressable accessibilityRole="button" onPress={onAction} hitSlop={8}><Text style={s.link}>{action}</Text></Pressable>
    </View>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  drive: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: RIDES, paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill },
  driveText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  current: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: RIDES },
  currentTitle: { color: '#fff', fontWeight: '800', fontSize: 15 },
  currentSub: { color: '#D1D5DB', fontSize: 13, marginTop: 2 },
  hint: { textAlign: 'center', color: colors.muted, fontSize: 13 },
  point: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  dot: { width: 12, height: 12, borderRadius: 6 },
  pointLabel: { fontSize: 12, color: colors.muted },
  pointValue: { fontSize: 15, fontWeight: '700', color: colors.text },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: 24 },
  link: { color: colors.primary, fontWeight: '700', fontSize: 13 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, maxWidth: 220 },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginTop: 4 },
  offerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14 },
  m: { fontSize: 24, fontWeight: '800', color: colors.muted },
  offer: { flex: 1, fontSize: 26, fontWeight: '800', color: colors.text, paddingVertical: 10 },
  pill: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: colors.primarySoft },
  pillText: { color: colors.primary, fontWeight: '700', fontSize: 12.5 },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  recentIc: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  fare: { fontSize: 14.5, fontWeight: '700', color: colors.text },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 12 },
})
