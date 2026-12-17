import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { StayBooking, StayPropertyDetail } from '../../../shared/api'
import { Counter, DateStepper, Stars, StayPhoto, stayStyles as ss } from '../../components/Stays'
import { Button, Card, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { addDays, mapUrl, nightsBetween, queryFromParams, STAYS, STAYS_SOFT, type StayQuery } from '../../lib/stays'
import { useAppState } from '../../state/AppState'
import { useDialogs } from '../../state/Dialogs'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

const newClientId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/** One place: photos, amenities, rooms priced for the stay, policy, reviews; choose a room and pay with the PIN. */
export default function StayProperty() {
  const params = useLocalSearchParams<{ id: string }>()
  const id = params.id
  const t = useT()
  const k = t.stays
  const { state } = useAppState()
  const { askPin } = useDialogs()
  const { fail, toast } = useMoqoqo()
  const [query, setQuery] = useState<StayQuery>(() => queryFromParams(params))
  const [p, setP] = useState<StayPropertyDetail | null>(null)
  const [roomId, setRoomId] = useState<string | null>(null)
  const [guestName, setGuestName] = useState(state.me?.name ?? '')
  const [guestPhone, setGuestPhone] = useState('')
  const [requests, setRequests] = useState('')
  const [busy, setBusy] = useState(false)
  const clientId = useRef(newClientId())

  const load = useCallback(() => api<StayPropertyDetail>(`/v1/stays/properties/${id}?checkIn=${query.checkIn}&checkOut=${query.checkOut}`).then(setP).catch(fail), [id, query.checkIn, query.checkOut, fail])
  useEffect(() => { void load() }, [load])

  if (!p) return <Screen><Header title={k.title} /><ActivityIndicator color={STAYS} style={{ marginTop: 32 }} /></Screen>

  const nights = nightsBetween(query.checkIn, query.checkOut)
  const fits = (a: number, c: number) => a * query.rooms >= query.adults && (a + c) * query.rooms >= query.adults + query.children
  const room = p.rooms.find((r) => r.id === roomId && (r.available ?? 0) >= query.rooms && fits(r.adults, r.children))
  const roomTotal = room ? (room.stayPrice ?? 0) * query.rooms : 0
  const total = roomTotal + (room ? p.settings.serviceFee : 0)
  const set = (patch: Partial<StayQuery>) => setQuery((q) => {
    const next = { ...q, ...patch }
    if (next.checkOut <= next.checkIn) next.checkOut = addDays(next.checkIn, 1)
    return next
  })

  const book = async () => {
    if (!room) return
    const pin = await askPin({ label: k.pinLabel(`${p.name} · ${room.name}`, fmt(total)), amount: total })
    if (!pin) return
    setBusy(true)
    try {
      const b = await api<StayBooking>('/v1/stays/bookings', { body: {
        propertyId: p.id, roomId: room.id, checkIn: query.checkIn, checkOut: query.checkOut, rooms: query.rooms, adults: query.adults, children: query.children,
        guestName: guestName.trim(), guestPhone: guestPhone.trim() || undefined, requests: requests.trim() || undefined, pin, clientId: clientId.current,
      } })
      clientId.current = newClientId()
      toast(k.booked)
      router.replace({ pathname: '/stays/booking/[id]', params: { id: b.id } })
    } catch (e) {
      fail(e)
      void load()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen style={{ gap: 12 }} footer={room ? (
      <View style={ss.footer}>
        <Button label={k.book(fmt(total))} onPress={book} disabled={busy || guestName.trim().length < 2} style={{ marginTop: 0, backgroundColor: STAYS }} />
      </View>
    ) : undefined}>
      <Header title={p.name} />
      <ScrollView horizontal pagingEnabled showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -16 }} contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}>
        {(p.photos.length ? p.photos : ['']).map((u, i) => <StayPhoto key={`${u}${i}`} uri={u || undefined} style={s.photo} />)}
      </ScrollView>
      <View style={{ gap: 4 }}>
        <Text style={s.title}>{p.name}</Text>
        <Text style={ss.small}>{k.types[p.type]} · {p.address || p.town}, {p.district}</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {p.rating != null ? <><Stars rating={p.rating} /><Text style={ss.small}>{p.rating.toFixed(1)} · {k.reviewsN(p.reviews)}</Text></> : <Text style={s.new}>{k.noReviews}</Text>}
        </View>
      </View>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {p.lat != null && p.lng != null && <Button label={k.map} icon="map" variant="ghost" onPress={() => Linking.openURL(mapUrl(p.lat!, p.lng!))} style={{ flex: 1, marginTop: 0 }} />}
        {p.phone && <Button label={k.callProperty} icon="call" variant="ghost" onPress={() => Linking.openURL(`tel:${p.phone!.replace(/\s/g, '')}`)} style={{ flex: 1, marginTop: 0 }} />}
      </View>

      {p.description ? <Text style={ss.body}>{p.description}</Text> : null}
      <Text style={ss.small}>{k.times(p.checkInTime, p.checkOutTime)}</Text>
      {p.amenities.length > 0 && (
        <View style={s.wrap}>
          {p.amenities.map((a) => <View key={a} style={s.amenity}><Icon name="checkmark-circle" size={14} color={STAYS} /><Text style={s.amenityText}>{k.amenity[a] ?? a}</Text></View>)}
        </View>
      )}

      <Card style={{ gap: 10 }}>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <DateStepper label={k.checkIn} value={query.checkIn} onChange={(d) => set({ checkIn: d, checkOut: addDays(d, Math.max(1, nights)) })} />
          <DateStepper label={k.checkOut} value={query.checkOut} min={addDays(query.checkIn, 1)} onChange={(d) => { if (nightsBetween(query.checkIn, d) <= p.settings.maxNights) set({ checkOut: d }) }} />
        </View>
        <Text style={ss.small}>{k.nights(nights)}</Text>
        <Counter label={k.adults} value={query.adults} min={1} max={20} onChange={(n) => set({ adults: n, rooms: Math.min(query.rooms, n) })} />
        <Counter label={k.children} value={query.children} min={0} max={10} onChange={(n) => set({ children: n })} />
        <Counter label={k.rooms} value={query.rooms} min={1} max={Math.min(p.settings.maxRooms, query.adults)} onChange={(n) => set({ rooms: n })} />
      </Card>

      <Text style={ss.h}>{k.chooseRoom}</Text>
      {p.rooms.map((r) => {
        const free = r.available ?? 0
        const ok = free >= query.rooms && fits(r.adults, r.children)
        const on = room?.id === r.id
        return (
          <Pressable key={r.id} accessibilityRole="radio" accessibilityState={{ selected: on, disabled: !ok }} disabled={!ok} onPress={() => setRoomId(r.id)} style={[s.room, on && s.roomOn, !ok && { opacity: 0.55 }]}>
            <StayPhoto uri={r.photos[0]} style={s.roomPhoto} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={s.roomName}>{r.name}</Text>
              <Text style={ss.small}>{r.beds} · {k.sleeps(r.adults, r.children)}</Text>
              <Text style={ss.small}>{k.perNight(fmt(r.price))}{r.weekendPrice ? ` · ${k.weekend(fmt(r.weekendPrice))}` : ''}</Text>
              {free === 0 ? <Text style={[ss.small, { color: colors.danger }]}>{k.soldOut}</Text>
                : <>
                  <Text style={s.stayPrice}>{k.totalFor(fmt((r.stayPrice ?? 0) * query.rooms), nights)}</Text>
                  {free <= 5 && <Text style={[ss.small, { color: '#B45309' }]}>{k.left(free)}</Text>}
                </>}
            </View>
            <Icon name={on ? 'radio-button-on' : 'radio-button-off'} size={22} color={on ? STAYS : colors.muted} />
          </Pressable>
        )
      })}

      {room && (
        <Card style={{ gap: 10 }}>
          <Text style={ss.h}>{k.guestName}</Text>
          <TextInput style={ss.input} value={guestName} onChangeText={setGuestName} accessibilityLabel={k.guestName} maxLength={80} />
          <TextInput style={ss.input} value={guestPhone} onChangeText={setGuestPhone} placeholder={k.guestPhone} placeholderTextColor={colors.muted} accessibilityLabel={k.guestPhone} keyboardType="phone-pad" maxLength={20} />
          <TextInput style={ss.input} value={requests} onChangeText={setRequests} placeholder={k.requestsPh} placeholderTextColor={colors.muted} accessibilityLabel={k.requests} maxLength={500} />
          <View style={ss.row}><Text style={ss.body}>{k.roomPrice} · {query.rooms} × {k.nights(nights)}</Text><Text style={ss.body}>{fmt(roomTotal)}</Text></View>
          {p.settings.serviceFee > 0 && <View style={ss.row}><Text style={ss.body}>{k.fee}</Text><Text style={ss.body}>{fmt(p.settings.serviceFee)}</Text></View>}
          <View style={ss.row}><Text style={ss.h}>{k.total}</Text><Text style={s.total}>{fmt(total)}</Text></View>
          <Text style={ss.small}>{k.held}</Text>
        </Card>
      )}

      <Card style={{ gap: 6 }}>
        <Text style={ss.h}>{k.policy}</Text>
        <Text style={ss.small}>{k.policyText(p.freeCancelDays, p.settings.lateCancelKeptPercent)}</Text>
      </Card>

      {p.reviewList.length > 0 && (
        <View style={{ gap: 8 }}>
          <Text style={ss.h}>{k.reviews}</Text>
          {p.reviewList.map((r) => (
            <Card key={r.id} style={{ gap: 4 }}>
              <View style={ss.row}><Text style={s.roomName}>{r.guestName}</Text><Stars rating={r.rating} size={12} /></View>
              {r.comment ? <Text style={ss.body}>{r.comment}</Text> : null}
            </Card>
          ))}
        </View>
      )}
    </Screen>
  )
}

const s = StyleSheet.create({
  photo: { width: 320, aspectRatio: 16 / 10, borderRadius: radius.lg },
  title: { color: colors.text, fontSize: 21, fontWeight: '800' },
  new: { color: STAYS, fontSize: 13, fontWeight: '700' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  amenity: { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: STAYS_SOFT, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  amenityText: { color: '#134E4A', fontSize: 12, fontWeight: '600' },
  room: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  roomOn: { borderColor: STAYS, backgroundColor: '#F0FDFA' },
  roomPhoto: { width: 76, height: 76, borderRadius: radius.md },
  roomName: { color: colors.text, fontSize: 15, fontWeight: '700' },
  stayPrice: { color: STAYS, fontSize: 15, fontWeight: '800' },
  total: { color: colors.text, fontSize: 18, fontWeight: '800' },
})
