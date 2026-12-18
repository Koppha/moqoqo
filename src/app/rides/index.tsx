import { router, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  toMsisdn, type Ride, type RideHome, type RidePayMethod, type RidePlace, type RidePlaceSearch, type RidePlaceSuggestion, type RidePoint, type RidePricing,
  type RideQuote, type RideType,
} from '../../../shared/api'
import { ContactPickButton } from '../../components/ContactPickButton'
import { RideMap, type RidePin } from '../../components/RideMap'
import { Sheet } from '../../components/Sheet'
import { Button, Icon, type IconName, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { ACTIVE_RIDE, km, newClientId, RIDE_TYPE_ICON, RIDE_WHENS, RIDES, timeLabel, whenToIso, type RideWhen } from '../../lib/rides'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

type Mode = 'home' | 'search' | 'pin' | 'options'
/** Which point the search or the pin is for. A stop: its index, or -1 to add one. */
type Target = { kind: 'pickup' } | { kind: 'drop' } | { kind: 'stop'; index: number } | { kind: 'save'; as: 'home' | 'work' }

const SOURCE_ICON: Record<RidePlaceSuggestion['source'], IconName> = {
  saved: 'star', recent: 'time-outline', popular: 'flame-outline', map: 'storefront-outline', search: 'map-outline',
}
const PAY_ICON: Record<RidePayMethod, IconName> = { wallet_auto: 'wallet-outline', wallet_pin: 'keypad-outline', cash: 'cash-outline', payer: 'people-outline' }
const PAY_METHODS: RidePayMethod[] = ['wallet_auto', 'wallet_pin', 'cash', 'payer']

/**
 * Rides (passenger), like the big ride apps but in EcoCash colours: a full-screen map with a "Where to?" sheet. Type
 * to search (Home/Work, recent drop-offs, popular places, EcoCash places, and the optional map search), or pick the
 * point by moving the map under the pin. Then ride types with upfront prices and ETAs (or offer your own fare), extra
 * stops, pay method (nothing is taken now), now or later, and booking for someone else.
 */
export default function Rides() {
  const t = useT()
  const r = t.rides
  const { fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const { here, status } = useHere()
  const insets = useSafeAreaInsets()
  const [home, setHome] = useState<RideHome | null>(null)
  const [pickup, setPickup] = useState<RidePlace | null>(null)
  const [drop, setDrop] = useState<RidePlace | null>(null)
  const [stops, setStops] = useState<RidePlace[]>([])
  const [mode, setMode] = useState<Mode>('home')
  const [target, setTarget] = useState<Target>({ kind: 'drop' })
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<RidePlaceSearch | null>(null)
  const [searching, setSearching] = useState(false)
  const [pinAt, setPinAt] = useState<RidePoint | null>(null)
  const [pinStart, setPinStart] = useState<RidePoint | null>(null)
  const [pinName, setPinName] = useState('')
  const [quote, setQuote] = useState<RideQuote | null>(null)
  const [rideType, setRideType] = useState<RideType | null>(null)
  const [pricing, setPricing] = useState<RidePricing>('fixed')
  const [offer, setOffer] = useState('')
  const [payMethod, setPayMethod] = useState<RidePayMethod>('wallet_auto')
  const [when, setWhen] = useState<RideWhen>('now')
  const [forSomeone, setForSomeone] = useState(false)
  const [riderName, setRiderName] = useState('')
  const [riderPhone, setRiderPhone] = useState('')
  const [payerPhone, setPayerPhone] = useState('')
  const [contactOpen, setContactOpen] = useState(false)
  const [contact, setContact] = useState({ name: '', msisdn: '' })
  const [busy, setBusy] = useState(false)
  const clientId = useRef(newClientId())

  const load = useCallback(() => {
    api<RideHome>('/v1/rides').then(setHome).catch(fail)
  }, [fail])
  useFocusEffect(load)

  // Pickup follows the phone until the person picks another point.
  const from: RidePlace | null = useMemo(() => pickup ?? (here ? { ...here, name: r.myLocation } : null), [pickup, here, r.myLocation])

  // Typed search (debounced). Only the words and a rough area go to the server; the server decides about outside search.
  useEffect(() => {
    if (mode !== 'search') return
    let alive = true
    const bias = from ?? here
    const timer = setTimeout(() => {
      setSearching(true)
      const qs = `q=${encodeURIComponent(query.trim())}${bias ? `&lat=${bias.lat.toFixed(2)}&lng=${bias.lng.toFixed(2)}` : ''}`
      api<RidePlaceSearch>(`/v1/rides/places/search?${qs}`)
        .then((x) => alive && setFound(x))
        .catch(() => alive && setFound({ items: [], searched: false, searchFailed: true }))
        .finally(() => alive && setSearching(false))
    }, query.trim() ? 350 : 0)
    return () => { alive = false; clearTimeout(timer) }
    // The bias only needs to be rough: don't search again on every location tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, query])

  // Upfront prices and ETAs for every ride type, again when a point, a stop or the time changes.
  const stopsKey = stops.map((x) => `${x.lat},${x.lng}`).join('|')
  useEffect(() => {
    if (!from || !drop) return
    let alive = true
    api<RideQuote>('/v1/rides/quote', {
      body: { pickup: { lat: from.lat, lng: from.lng }, drop: { lat: drop.lat, lng: drop.lng }, stops: stops.map((x) => ({ lat: x.lat, lng: x.lng })), at: whenToIso(when) },
    })
      .then((q) => {
        if (!alive) return
        setQuote(q)
        setRideType((cur) => (cur && q.options.some((o) => o.id === cur) ? cur : (q.options.find((o) => o.drivers > 0) ?? q.options[0])?.id ?? null))
        setOffer((o) => o || String(q.suggestedFare))
      })
      .catch(() => {})
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from?.lat.toFixed(4), from?.lng.toFixed(4), drop?.lat, drop?.lng, stopsKey, when])

  const pins = useMemo(() => {
    if (mode === 'pin') return pinStart ? [{ ...pinStart, kind: 'me' as const }] : []
    const p: RidePin[] = []
    if (from) p.push({ ...from, kind: 'pickup', label: from.name })
    stops.forEach((x) => p.push({ ...x, kind: 'stop', label: x.name }))
    if (drop) p.push({ ...drop, kind: 'drop', label: drop.name })
    for (const c of quote?.drivers ?? []) p.push({ ...c, kind: 'car' })
    return p
  }, [mode, pinStart, from, stops, drop, quote])

  if (!home) return <Screen><ActivityIndicator color={RIDES} style={{ marginTop: 64 }} /></Screen>

  const current = home.current && ACTIVE_RIDE.includes(home.current.status) ? home.current : null
  const option = quote?.options.find((o) => o.id === rideType) ?? null
  const min = quote?.minFare ?? home.minFare
  const fare = pricing === 'offer' ? Math.round(Number(offer) * 100) / 100 : option?.price ?? 0
  const owes = home.debts.reduce((a, d) => a + d.amount, 0)
  // Lesotho numbers only (the same rule as the server): the rider's for the SMS, the payer's EcoCash wallet.
  const riderMsisdn = toMsisdn(riderPhone)
  const payerMsisdn = toMsisdn(payerPhone)
  const methods = PAY_METHODS.filter((m) => m !== 'payer' || home.payerEnabled)
  const ok = !!from && !!drop && !!option && fare > 0 && (pricing === 'fixed' || fare >= min) && !owes && home.enabled
    && (!forSomeone || (riderName.trim().length >= 2 && !!riderMsisdn)) && (payMethod !== 'payer' || !!payerMsisdn)

  // ---------- moving between steps ----------
  const openSearch = (to: Target, text = '') => {
    setTarget(to)
    setQuery(text)
    setFound(null)
    setMode('search')
  }
  const goOn = (p: RidePlace | null = drop) => setMode(p && from ? 'options' : 'home')
  const choose = async (p: RidePlace) => {
    const place = { name: p.name, lat: p.lat, lng: p.lng }
    if (target.kind === 'save') {
      try {
        await api(`/v1/rides/places/${target.as}`, { method: 'PUT', body: place })
        toast(r.savedPlace(target.as === 'home' ? r.home : r.work))
        load()
      } catch (e) { fail(e) }
      setMode(drop ? 'options' : 'home')
      return
    }
    if (target.kind === 'pickup') { setPickup(place); goOn() }
    else if (target.kind === 'drop') { setDrop(place); setOffer(''); goOn(place) }
    else {
      setStops((xs) => (target.index < 0 ? [...xs, place] : xs.map((x, i) => (i === target.index ? place : x))))
      setMode('options')
    }
  }
  const startPin = () => {
    const cur = target.kind === 'pickup' ? from : target.kind === 'drop' ? drop : target.kind === 'stop' && target.index >= 0 ? stops[target.index] : null
    const start = cur ?? from ?? here ?? home.places[0] ?? null
    setPinStart(start ? { lat: start.lat, lng: start.lng } : null)
    setPinAt(start ? { lat: start.lat, lng: start.lng } : null)
    setPinName(query.trim())
    setMode('pin')
  }
  const confirmPin = () => {
    if (!pinAt) return
    choose({ ...pinAt, name: pinName.trim() || r.pinnedPlace })
  }
  const targetLabel = target.kind === 'pickup' ? r.pickup : target.kind === 'drop' ? r.dropoff : target.kind === 'save' ? (target.as === 'home' ? r.home : r.work) : r.stop(target.index < 0 ? stops.length + 1 : target.index + 1)

  // ---------- money ----------
  const payDebt = async (id: string, amount: number) => {
    const pin = await askPin({ label: r.payDebtPin(fmt(amount)), amount })
    if (!pin) return
    try {
      await api(`/v1/rides/debts/${id}/pay`, { body: { pin } })
      toast(r.debtPaid)
      load()
    } catch (e) { fail(e) }
  }
  const request = async () => {
    if (!from || !drop || !option) return
    // Nothing is taken now. Wallet (automatic): the PIN is the passenger's OK to take the fare when the trip ends.
    let pin: string | undefined
    if (payMethod === 'wallet_auto') {
      const p = await askPin({ label: r.consentPin(fmt(fare + (quote?.stopsFee ?? 0))) })
      if (!p) return
      pin = p
    }
    setBusy(true)
    try {
      const ride = await api<Ride>('/v1/rides', {
        body: {
          pickup: from, drop, stops, rideType: option.id, pricing, fare: pricing === 'offer' ? fare : undefined, payMethod, pin,
          riderName: forSomeone ? riderName.trim() : undefined, riderMsisdn: forSomeone ? riderMsisdn ?? undefined : undefined,
          payerMsisdn: payMethod === 'payer' ? payerMsisdn ?? undefined : undefined, scheduledFor: whenToIso(when), clientId: clientId.current,
        },
      })
      clientId.current = newClientId()
      setDrop(null); setStops([]); setQuote(null); setOffer(''); setMode('home'); setWhen('now'); setForSomeone(false); setRiderName(''); setRiderPhone('')
      router.push({ pathname: '/rides/[id]', params: { id: ride.id } })
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  // ---------- trusted contact ----------
  const saveContact = async (remove = false) => {
    try {
      if (remove) await api('/v1/rides/contact', { method: 'DELETE' })
      else await api('/v1/rides/contact', { method: 'PUT', body: { name: contact.name.trim(), msisdn: contact.msisdn.trim() } })
      toast(remove ? r.contactRemove : r.contactSaved)
      setContactOpen(false)
      load()
    } catch (e) { fail(e) }
  }

  // ---------- the sheet ----------
  const sheetTop = mode === 'search' ? insets.top + 8 : undefined

  const searchSheet = (
    <>
      <View style={s.searchHead}>
        <Pressable accessibilityRole="button" accessibilityLabel={r.back} onPress={() => goOn()} hitSlop={8}><Icon name="arrow-back" size={22} color={colors.text} /></Pressable>
        <View style={s.searchBox}>
          <View style={[s.dot, { backgroundColor: target.kind === 'pickup' ? colors.success : target.kind === 'stop' ? colors.warn : colors.danger }]} />
          <TextInput style={s.searchInput} value={query} onChangeText={setQuery} autoFocus placeholder={target.kind === 'pickup' ? r.searchPickup : r.searchDrop}
            placeholderTextColor={colors.muted} accessibilityLabel={targetLabel} returnKeyType="search" maxLength={100} />
          {query ? <Pressable accessibilityLabel="×" onPress={() => setQuery('')} hitSlop={8}><Icon name="close-circle" size={18} color={colors.muted} /></Pressable> : null}
        </View>
      </View>
      {target.kind === 'pickup' && here ? (
        <PlaceRow icon="locate" title={r.myLocation} onPress={() => { setPickup(null); goOn() }} />
      ) : null}
      <PlaceRow icon="pin-outline" title={r.pickOnMap} subtitle={query.trim() ? r.useTyped(query.trim()) : r.pickOnMapHint} onPress={startPin} accent />
      {found?.searchFailed ? <Text style={s.note}>{r.searchFailed}</Text> : null}
      {searching && !found ? <ActivityIndicator color={RIDES} style={{ marginTop: 12 }} /> : null}
      {found ? (
        found.items.length ? found.items.map((p, i) => (
          <PlaceRow key={`${p.source}-${i}-${p.lat}`} icon={SOURCE_ICON[p.source]} title={p.name} subtitle={[r.source[p.source], p.detail].filter(Boolean).join(' · ')} onPress={() => choose(p)} />
        )) : query.trim() && !searching ? <Text style={s.empty}>{r.noMatches}</Text> : null
      ) : null}
    </>
  )

  const pinSheet = (
    <View style={{ gap: 10 }}>
      <Text style={s.sheetTitle}>{targetLabel}</Text>
      <Text style={s.note}>{r.pickOnMapHint}</Text>
      <TextInput style={s.input} value={pinName} onChangeText={setPinName} placeholder={r.pinNamePh} placeholderTextColor={colors.muted} accessibilityLabel={r.pinName} maxLength={120} />
      <View style={{ flexDirection: 'row', gap: 10 }}>
        <Button label={r.back} variant="ghost" onPress={() => setMode('search')} style={{ flex: 1, marginTop: 0 }} />
        <Button label={r.confirmPin(targetLabel.toLowerCase())} onPress={confirmPin} disabled={!pinAt} style={{ flex: 2, marginTop: 0, backgroundColor: RIDES }} />
      </View>
    </View>
  )

  const savedChip = (as: 'home' | 'work') => {
    const p = home.saved[as]
    return (
      <Pressable key={as} accessibilityRole="button" style={s.chip}
        onPress={() => (p ? (setDrop(p), setOffer(''), goOn(p)) : openSearch({ kind: 'save', as }))}
        onLongPress={() => openSearch({ kind: 'save', as })}>
        <Icon name={as === 'home' ? 'home' : 'briefcase'} size={15} color={RIDES} />
        <Text style={s.chipText} numberOfLines={1}>{p ? (as === 'home' ? r.home : r.work) : as === 'home' ? r.setHome : r.setWork}</Text>
      </Pressable>
    )
  }

  const debtBanner = home.debts.length ? (
    <View style={s.debt}>
      <Icon name="alert-circle" size={20} color={colors.danger} />
      <View style={{ flex: 1 }}>
        <Text style={s.debtTitle}>{r.owe(fmt(owes))}</Text>
        <Text style={s.small}>{r.oweHint}</Text>
      </View>
      <Pressable accessibilityRole="button" style={s.debtBtn} onPress={() => payDebt(home.debts[0].id, home.debts[0].amount)}><Text style={s.debtBtnText}>{r.payNow}</Text></Pressable>
    </View>
  ) : null

  const rideCard = (x: Ride) => (
    <Pressable key={x.id} accessibilityRole="button" onPress={() => router.push({ pathname: '/rides/[id]', params: { id: x.id } })} style={s.current}>
      <Icon name={x.status === 'scheduled' ? 'calendar' : 'car'} size={22} color="#fff" />
      <View style={{ flex: 1 }}>
        <Text style={s.currentTitle}>{x.status === 'scheduled' && x.scheduledFor ? r.bookedFor(timeLabel(x.scheduledFor)) : `${r.current} · ${r.status[x.status]}`}</Text>
        <Text style={s.currentSub} numberOfLines={1}>{x.pickup.name} → {x.drop.name}</Text>
      </View>
      <Icon name="chevron-forward" size={18} color="#fff" />
    </Pressable>
  )

  const homeSheet = (
    <View style={{ gap: 12 }}>
      {!home.enabled ? <Text style={s.empty}>{r.off}</Text> : null}
      {debtBanner}
      {/* Someone asked me to pay for their ride. */}
      {home.payRequests.filter((x) => x.canDecide).map((x) => (
        <Pressable key={x.token} accessibilityRole="button" onPress={() => router.push({ pathname: '/rides/pay/[token]', params: { token: x.token } })} style={s.askCard}>
          <Icon name="people" size={20} color={RIDES} />
          <View style={{ flex: 1 }}>
            <Text style={s.placeTitle} numberOfLines={1}>{r.payAsked(x.askedBy.split(' ')[0])}</Text>
            <Text style={s.small} numberOfLines={1}>{x.pickup.name} → {x.drop.name} · {fmt(x.kind === 'booking' ? x.estimate : x.cap)}</Text>
          </View>
          <Icon name="chevron-forward" size={18} color={RIDES} />
        </Pressable>
      ))}
      {current ? rideCard(current) : null}
      {home.upcoming.map(rideCard)}
      <Pressable accessibilityRole="search" onPress={() => openSearch({ kind: 'drop' })} style={s.whereTo}>
        <Icon name="search" size={20} color={colors.text} />
        <Text style={s.whereToText}>{r.whereTo}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={() => openSearch({ kind: 'pickup' })} style={s.fromRow}>
        <View style={[s.dot, { backgroundColor: colors.success }]} />
        <Text style={s.small} numberOfLines={1}>{r.pickup}: {from?.name ?? (status === 'asking' ? r.locating : r.noLocation)}</Text>
        <Text style={s.link}>{r.change}</Text>
      </Pressable>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {savedChip('home')}
        {savedChip('work')}
        {home.places.map((p) => (
          <Pressable key={p.id} accessibilityRole="button" onPress={() => { setDrop(p); setOffer(''); goOn(p) }} style={s.chip}>
            <Icon name="location" size={14} color={RIDES} />
            <Text style={s.chipText} numberOfLines={1}>{p.name}</Text>
          </Pressable>
        ))}
      </ScrollView>
      {home.recentPlaces.slice(0, 3).map((p, i) => (
        <PlaceRow key={`recent-${i}`} icon="time-outline" title={p.name} onPress={() => { setDrop(p); setOffer(''); goOn(p) }} />
      ))}
      <Pressable accessibilityRole="button" onPress={() => { setContact(home.trustedContact ?? { name: '', msisdn: '' }); setContactOpen(true) }} style={s.fromRow}>
        <Icon name="shield-checkmark-outline" size={18} color={RIDES} />
        <Text style={[s.small, { flex: 1 }]} numberOfLines={1}>{home.trustedContact ? `${r.contact}: ${home.trustedContact.name}` : r.contactNone}</Text>
        <Icon name="chevron-forward" size={16} color={colors.muted} />
      </Pressable>
      {home.recent.length ? (
        <>
          <Text style={s.section}>{r.recent}</Text>
          {home.recent.slice(0, 5).map((x) => (
            <PlaceRow key={x.id} icon="car-outline" title={`${x.pickup.name} → ${x.drop.name}`} subtitle={`${r.status[x.status]} · ${new Date(x.createdAt).toLocaleDateString()} · ${fmt(x.total)}`}
              onPress={() => router.push({ pathname: '/rides/[id]', params: { id: x.id } })} />
          ))}
        </>
      ) : <Text style={s.empty}>{r.noRecent}</Text>}
    </View>
  )

  const optionsSheet = (
    <View style={{ gap: 12 }}>
      {debtBanner}
      {/* The route: pickup, stops, drop-off. Tap any to change it. */}
      <View style={s.route}>
        <RouteRow color={colors.success} label={r.pickup} value={from?.name ?? r.locating} onPress={() => openSearch({ kind: 'pickup' })} />
        {stops.map((x, i) => (
          <RouteRow key={i} color={colors.warn} label={r.stop(i + 1)} value={x.name} onPress={() => openSearch({ kind: 'stop', index: i })}
            onRemove={() => setStops(stops.filter((_, j) => j !== i))} removeLabel={r.removeStop} />
        ))}
        <RouteRow color={colors.danger} label={r.dropoff} value={drop?.name ?? ''} onPress={() => openSearch({ kind: 'drop' })} />
        {stops.length < home.maxStops ? (
          <Pressable accessibilityRole="button" onPress={() => openSearch({ kind: 'stop', index: -1 })} style={s.addStop}>
            <Icon name="add-circle-outline" size={18} color={RIDES} /><Text style={s.link}>{r.addStop}</Text>
          </Pressable>
        ) : null}
      </View>

      {quote ? (
        <Text style={s.small}>
          {r.distance(km(quote.distanceKm), quote.durationMin)}
          {quote.surge > 1 ? ` · ${r.busy(quote.surge.toFixed(2).replace(/0$/, ''))}` : ''}{quote.night ? ` · ${r.nightRates}` : ''}
        </Text>
      ) : <ActivityIndicator color={RIDES} />}

      {quote?.options.map((o) => {
        const on = o.id === rideType
        return (
          <Pressable key={o.id} accessibilityRole="radio" accessibilityState={{ selected: on }} onPress={() => setRideType(o.id)} style={[s.type, on && s.typeOn]}>
            <View style={[s.typeIc, on && { backgroundColor: RIDES }]}><Icon name={RIDE_TYPE_ICON[o.id]} size={22} color={on ? '#fff' : RIDES} /></View>
            <View style={{ flex: 1 }}>
              <Text style={s.typeName}>{o.name} <Text style={s.small}>· {r.seats(o.seats)}</Text></Text>
              <Text style={s.small} numberOfLines={1}>{o.etaMinutes != null ? r.etaMin(o.etaMinutes) : r.noDrivers} · {o.description}</Text>
            </View>
            <Text style={s.typePrice}>{fmt(o.price + quote.stopsFee)}</Text>
          </Pressable>
        )
      })}
      {quote && quote.stopsFee > 0 ? <Text style={s.small}>{r.stopsFee(fmt(quote.stopsFee))}</Text> : null}

      {home.offerFareEnabled ? (
        <View style={s.segment}>
          {(['fixed', 'offer'] as const).map((p) => (
            <Pressable key={p} accessibilityRole="radio" accessibilityState={{ selected: pricing === p }} onPress={() => setPricing(p)} style={[s.segBtn, pricing === p && s.segOn]}>
              <Text style={[s.segText, pricing === p && { color: '#fff' }]}>{p === 'fixed' ? r.upfront : r.offerFare}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {pricing === 'fixed' ? <Text style={s.note}>{r.upfrontHint}</Text> : (
        <View style={{ gap: 6 }}>
          <Text style={s.note}>{r.offerHint}</Text>
          <View style={s.offerRow}>
            <Text style={s.m}>M</Text>
            <TextInput style={s.offer} value={offer} onChangeText={(v) => setOffer(v.replace(/[^\d.]/g, ''))} keyboardType="decimal-pad" maxLength={7}
              accessibilityLabel={r.yourOffer} placeholder={String(min)} placeholderTextColor={colors.muted} />
            {quote ? <Pressable onPress={() => setOffer(String(quote.suggestedFare))} style={s.pill}><Text style={s.pillText}>{r.suggested(fmt(quote.suggestedFare))}</Text></Pressable> : null}
          </View>
          <Text style={[s.small, fare > 0 && fare < min && { color: colors.danger }]}>{fare > 0 && fare < min ? r.belowMin(fmt(min)) : r.minimum(fmt(min), quote?.night ?? home.night)}</Text>
        </View>
      )}

      <Text style={s.section}>{r.payWith}</Text>
      <View style={s.chips}>
        {methods.map((m) => (
          <Pressable key={m} accessibilityRole="radio" accessibilityState={{ selected: payMethod === m }} onPress={() => setPayMethod(m)} style={[s.chip, payMethod === m && s.chipOn]}>
            <Icon name={PAY_ICON[m]} size={15} color={payMethod === m ? '#fff' : RIDES} />
            <Text style={[s.chipText, payMethod === m && { color: '#fff' }]}>{r.pay[m]}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={s.note}>{payMethod === 'wallet_pin' ? r.payHint.wallet_pin(home.payAtEndMinutes) : r.payHint[payMethod]}</Text>
      {payMethod === 'payer' ? (
        <View style={{ gap: 6 }}>
          <PhoneField value={payerPhone} onChange={setPayerPhone} label={r.payerNumber} />
          {payerPhone.trim() && !payerMsisdn ? <Text style={[s.small, { color: colors.danger }]}>{r.payerBadNumber}</Text> : null}
          {/* The rules, plainly: the cap, and who owes it if the payer is short at the end (the passenger). */}
          <View style={s.rules}>
            <Icon name="information-circle-outline" size={18} color={RIDES} />
            <Text style={[s.note, { flex: 1, color: colors.text }]}>
              {r.payerRules(home.payerMinutes, fmt(Math.round((fare + (quote?.stopsFee ?? 0)) * home.payerCapFactor * 100) / 100))}
            </Text>
          </View>
        </View>
      ) : null}

      <Text style={s.section}>{r.when}</Text>
      <View style={s.chips}>
        {RIDE_WHENS.map((w) => (
          <Pressable key={String(w)} accessibilityRole="radio" accessibilityState={{ selected: when === w }} onPress={() => setWhen(w)} style={[s.chip, when === w && s.chipOn]}>
            <Text style={[s.chipText, when === w && { color: '#fff' }]}>{w === 'now' ? r.now : w === 30 ? r.in30 : w === 60 ? r.in60 : w === 120 ? r.in120 : r.tomorrow7}</Text>
          </Pressable>
        ))}
      </View>
      {when !== 'now' ? <Text style={s.note}>{r.findingFrom(home.scheduleLeadMinutes)}</Text> : null}

      <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: forSomeone }} onPress={() => setForSomeone(!forSomeone)} style={s.fromRow}>
        <Icon name={forSomeone ? 'checkbox' : 'square-outline'} size={20} color={RIDES} />
        <Text style={[s.small, { flex: 1, color: colors.text }]}>{r.forSomeone}</Text>
      </Pressable>
      {forSomeone ? (
        <>
          <TextInput style={s.input} value={riderName} onChangeText={setRiderName} placeholder={r.riderName} placeholderTextColor={colors.muted} accessibilityLabel={r.riderName} maxLength={60} />
          <PhoneField value={riderPhone} onChange={setRiderPhone} label={r.riderPhone}
            onPick={(n, name) => { setRiderPhone(n); if (!riderName.trim() && name) setRiderName(name) }} />
          {riderPhone.trim() && !riderMsisdn ? <Text style={[s.small, { color: colors.danger }]}>{r.riderBadNumber}</Text> : null}
          <Text style={s.note}>{r.riderPhoneHint}</Text>
        </>
      ) : null}

      <Button label={busy ? '…' : (when === 'now' ? r.request : r.book)(fmt(fare + (quote?.stopsFee ?? 0)))} onPress={request}
        disabled={!ok || busy} style={{ marginTop: 4, backgroundColor: RIDES }} />
    </View>
  )

  return (
    <Screen scroll={false} style={{ maxWidth: undefined }}>
      <View style={StyleSheet.absoluteFill}>
        <RideMap pins={pins} onCenter={mode === 'pin' ? setPinAt : undefined} fitKey={`${mode}-${drop?.lat ?? ''}-${stopsKey}-${pickup?.lat ?? ''}`}
          padBottom={mode === 'options' ? 420 : 300} style={{ flex: 1, height: undefined, borderRadius: 0 }} />
      </View>

      {mode !== 'search' ? (
        <View style={s.top}>
          <Pressable accessibilityRole="button" accessibilityLabel={t.common.back} onPress={() => (mode === 'home' ? (router.canGoBack() ? router.back() : router.replace('/')) : setMode(mode === 'pin' ? 'search' : 'home'))} style={s.round}>
            <Icon name="arrow-back" size={20} color={colors.text} />
          </Pressable>
          <Text style={s.title}>{r.title}</Text>
          <Pressable accessibilityRole="button" onPress={() => router.push('/rides/driver')} style={s.drive}>
            <Icon name="car-sport" size={16} color="#fff" /><Text style={s.driveText}>{r.drive}</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={[s.sheet, sheetTop != null ? { top: sheetTop } : { maxHeight: mode === 'options' ? '72%' : '60%' }]}>
        <View style={s.grab} />
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: insets.bottom + 16 }} showsVerticalScrollIndicator={false}>
          {mode === 'search' ? searchSheet : mode === 'pin' ? pinSheet : mode === 'options' ? optionsSheet : homeSheet}
        </ScrollView>
      </View>

      <Sheet visible={contactOpen} title={r.contact} onClose={() => setContactOpen(false)} typing>
        <Text style={s.note}>{r.contactHint}</Text>
        <TextInput style={[s.input, { marginTop: 8 }]} value={contact.name} onChangeText={(v) => setContact({ ...contact, name: v })} placeholder={r.contactName} placeholderTextColor={colors.muted} accessibilityLabel={r.contactName} maxLength={60} />
        <TextInput style={[s.input, { marginTop: 8 }]} value={contact.msisdn} onChangeText={(v) => setContact({ ...contact, msisdn: v.replace(/[^\d+ ]/g, '') })} placeholder={r.contactPhone} placeholderTextColor={colors.muted}
          accessibilityLabel={r.contactPhone} keyboardType="phone-pad" maxLength={20} />
        <Button label={r.contactSave} onPress={() => saveContact()} disabled={contact.name.trim().length < 2 || contact.msisdn.replace(/\D/g, '').length < 8} style={{ backgroundColor: RIDES }} />
        {home.trustedContact ? <Button label={r.contactRemove} variant="ghost" onPress={() => saveContact(true)} /> : null}
      </Sheet>
    </Screen>
  )
}

function PlaceRow({ icon, title, subtitle, onPress, accent }: { icon: IconName; title: string; subtitle?: string; onPress: () => void; accent?: boolean }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={s.placeRow}>
      <View style={[s.placeIc, accent && { backgroundColor: RIDES }]}><Icon name={icon} size={18} color={accent ? '#fff' : RIDES} /></View>
      <View style={{ flex: 1 }}>
        <Text style={s.placeTitle} numberOfLines={1}>{title}</Text>
        {subtitle ? <Text style={s.small} numberOfLines={1}>{subtitle}</Text> : null}
      </View>
    </Pressable>
  )
}

/** A Lesotho phone number field with the phone's contact picker. */
function PhoneField({ value, onChange, label, onPick }: { value: string; onChange: (v: string) => void; label: string; onPick?: (number: string, name: string) => void }) {
  return (
    <View style={s.phoneRow}>
      <Text style={s.prefix}>+266</Text>
      <TextInput style={s.phoneInput} value={value} onChangeText={(v) => onChange(v.replace(/[^\d+ ]/g, ''))} placeholder={label} placeholderTextColor={colors.muted}
        accessibilityLabel={label} keyboardType="phone-pad" maxLength={20} />
      <ContactPickButton onPick={onPick ?? ((n) => onChange(n))} />
    </View>
  )
}

function RouteRow({ color, label, value, onPress, onRemove, removeLabel }: { color: string; label: string; value: string; onPress: () => void; onRemove?: () => void; removeLabel?: string }) {
  return (
    <View style={s.routeRow}>
      <View style={[s.dot, { backgroundColor: color }]} />
      <Pressable accessibilityRole="button" accessibilityLabel={`${label}: ${value}`} onPress={onPress} style={{ flex: 1 }}>
        <Text style={s.routeLabel}>{label}</Text>
        <Text style={s.routeValue} numberOfLines={1}>{value}</Text>
      </Pressable>
      {onRemove ? <Pressable accessibilityRole="button" accessibilityLabel={removeLabel} onPress={onRemove} hitSlop={8}><Icon name="close" size={18} color={colors.muted} /></Pressable> : null}
    </View>
  )
}

const shadow = { elevation: 6, shadowColor: '#000', shadowOpacity: 0.15, shadowRadius: 8, shadowOffset: { width: 0, height: 2 } }
const s = StyleSheet.create({
  top: { position: 'absolute', top: 8, left: 12, right: 12, flexDirection: 'row', alignItems: 'center', gap: 10 },
  round: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', ...shadow },
  title: { flex: 1, fontSize: 18, fontWeight: '800', color: colors.text, textShadowColor: '#fff', textShadowRadius: 6 },
  drive: { flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: RIDES, paddingHorizontal: 12, paddingVertical: 9, borderRadius: radius.pill, ...shadow },
  driveText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, backgroundColor: colors.surface, borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 16, paddingTop: 8, ...shadow },
  grab: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: colors.border, marginBottom: 10 },
  sheetTitle: { fontSize: 17, fontWeight: '800', color: colors.text },
  whereTo: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: colors.bg, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 15 },
  whereToText: { fontSize: 18, fontWeight: '800', color: colors.text },
  fromRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  searchHead: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6 },
  searchBox: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: colors.bg, borderRadius: radius.md, paddingHorizontal: 12 },
  searchInput: { flex: 1, fontSize: 16, color: colors.text, paddingVertical: 12 },
  placeRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  placeIc: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  placeTitle: { fontSize: 15, fontWeight: '700', color: colors.text },
  current: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: RIDES, borderRadius: radius.md, padding: 14 },
  currentTitle: { color: '#fff', fontWeight: '800', fontSize: 15 },
  currentSub: { color: '#E9DDFB', fontSize: 13, marginTop: 2 },
  debt: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#FDECEC', borderRadius: radius.md, padding: 12 },
  debtTitle: { fontSize: 14, fontWeight: '800', color: colors.danger },
  debtBtn: { backgroundColor: colors.danger, borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 7 },
  debtBtnText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  route: { backgroundColor: colors.bg, borderRadius: radius.md, padding: 12, gap: 10 },
  routeRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  routeLabel: { fontSize: 11.5, color: colors.muted },
  routeValue: { fontSize: 15, fontWeight: '700', color: colors.text },
  addStop: { flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 22 },
  dot: { width: 12, height: 12, borderRadius: 6 },
  type: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border },
  typeOn: { borderColor: RIDES, backgroundColor: '#F4EEFC' },
  typeIc: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#F4EEFC', alignItems: 'center', justifyContent: 'center' },
  typeName: { fontSize: 15.5, fontWeight: '800', color: colors.text },
  typePrice: { fontSize: 17, fontWeight: '800', color: colors.text },
  segment: { flexDirection: 'row', backgroundColor: colors.bg, borderRadius: radius.pill, padding: 3 },
  segBtn: { flex: 1, paddingVertical: 9, borderRadius: radius.pill, alignItems: 'center' },
  segOn: { backgroundColor: RIDES },
  segText: { fontWeight: '700', fontSize: 13.5, color: colors.text },
  section: { fontSize: 13, fontWeight: '700', color: colors.muted, marginTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, maxWidth: 240 },
  chipOn: { backgroundColor: RIDES, borderColor: RIDES },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  link: { color: RIDES, fontWeight: '700', fontSize: 13 },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  empty: { color: colors.muted, textAlign: 'center', marginVertical: 12 },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, color: colors.text, backgroundColor: colors.surface },
  offerRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14 },
  m: { fontSize: 24, fontWeight: '800', color: colors.muted },
  offer: { flex: 1, fontSize: 26, fontWeight: '800', color: colors.text, paddingVertical: 10 },
  pill: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: colors.primarySoft },
  pillText: { color: colors.primary, fontWeight: '700', fontSize: 12.5 },
  phoneRow: { flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 12, backgroundColor: colors.surface },
  prefix: { fontSize: 15, fontWeight: '700', color: colors.muted },
  phoneInput: { flex: 1, fontSize: 15, color: colors.text, paddingVertical: 12 },
  rules: { flexDirection: 'row', gap: 8, backgroundColor: '#F4EEFC', borderRadius: radius.md, padding: 10 },
  askCard: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: '#F4EEFC', borderRadius: radius.md, padding: 12, borderWidth: 1, borderColor: RIDES },
})
