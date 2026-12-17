import { router, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { STAY_AMENITIES, STAY_DISTRICTS, STAY_PROPERTY_TYPES, type StayPropertyType, type StaySearch } from '../../../shared/api'
import { Sheet } from '../../components/Sheet'
import { Counter, DateStepper, Stars, StayPhoto, stayStyles as ss } from '../../components/Stays'
import { Button, Card, CircleIconButton, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { addDays, nightsBetween, queryFromParams, STAYS, toParams, type StayQuery } from '../../lib/stays'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

const PRICES = [0, 600, 900, 1300, 2000]

/** Search places by district and dates; results show the price for the whole stay and rooms left. */
export default function Stays() {
  const t = useT()
  const k = t.stays
  const { fail } = useMoqoqo()
  const params = useLocalSearchParams()
  const [query, setQuery] = useState<StayQuery>(() => queryFromParams(params))
  const [text, setText] = useState('')
  const [search, setSearch] = useState('')
  const [type, setType] = useState<StayPropertyType | ''>('')
  const [maxPrice, setMaxPrice] = useState(0)
  const [amenities, setAmenities] = useState<string[]>([])
  const [sheet, setSheet] = useState<'' | 'where' | 'guests' | 'filters'>('')
  const [data, setData] = useState<StaySearch | null>(null)

  useEffect(() => {
    const id = setTimeout(() => setSearch(text), 350)
    return () => clearTimeout(id)
  }, [text])

  const load = useCallback(() => {
    const p = new URLSearchParams({ checkIn: query.checkIn, checkOut: query.checkOut, adults: String(query.adults), children: String(query.children), rooms: String(query.rooms) })
    if (query.district) p.set('district', query.district)
    if (search.trim()) p.set('q', search.trim())
    if (type) p.set('type', type)
    if (maxPrice) p.set('maxPrice', String(maxPrice))
    if (amenities.length) p.set('amenities', amenities.join(','))
    return api<StaySearch>(`/v1/stays?${p}`).then(setData).catch(fail)
  }, [query, search, type, maxPrice, amenities, fail])
  useEffect(() => { void load() }, [load])

  const set = (patch: Partial<StayQuery>) => setQuery((q) => {
    const next = { ...q, ...patch }
    if (next.checkOut <= next.checkIn) next.checkOut = addDays(next.checkIn, 1)
    return next
  })
  const nights = nightsBetween(query.checkIn, query.checkOut)
  const maxNights = data?.settings.maxNights ?? 30
  const filterCount = (type ? 1 : 0) + (maxPrice ? 1 : 0) + amenities.length
  const right = (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      <CircleIconButton icon="briefcase-outline" label={k.myTrips} onPress={() => router.push('/stays/trips')} />
    </View>
  )

  if (data && !data.settings.enabled) return <Screen><Header title={k.title} /><Text style={ss.small}>{k.off}</Text></Screen>

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={k.title} right={right} />
      <Card style={{ gap: 10 }}>
        <Pressable accessibilityRole="button" onPress={() => setSheet('where')} style={s.field}>
          <Icon name="location" size={18} color={STAYS} />
          <View style={{ flex: 1 }}>
            <Text style={s.fieldLabel}>{k.where}</Text>
            <Text style={s.fieldValue}>{query.district || k.anywhere}</Text>
          </View>
          <Icon name="chevron-down" size={18} color={colors.muted} />
        </Pressable>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <DateStepper label={k.checkIn} value={query.checkIn} onChange={(d) => set({ checkIn: d, checkOut: addDays(d, Math.max(1, nights)) })} />
          <DateStepper label={k.checkOut} value={query.checkOut} min={addDays(query.checkIn, 1)}
            onChange={(d) => { if (nightsBetween(query.checkIn, d) <= maxNights) set({ checkOut: d }) }} />
        </View>
        <Pressable accessibilityRole="button" onPress={() => setSheet('guests')} style={s.field}>
          <Icon name="people" size={18} color={STAYS} />
          <View style={{ flex: 1 }}>
            <Text style={s.fieldLabel}>{k.guests} · {k.nights(nights)}</Text>
            <Text style={s.fieldValue}>{k.guestsN(query.adults, query.children)} · {k.roomsN(query.rooms)}</Text>
          </View>
          <Icon name="chevron-down" size={18} color={colors.muted} />
        </Pressable>
      </Card>

      <View style={{ flexDirection: 'row', gap: 8 }}>
        <View style={s.search}>
          <Icon name="search" size={18} color={colors.muted} />
          <TextInput style={s.searchInput} value={text} onChangeText={setText} placeholder={k.searchPh} placeholderTextColor={colors.muted} accessibilityLabel={k.searchPh} returnKeyType="search" />
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={k.filters} onPress={() => setSheet('filters')} style={[s.filterBtn, filterCount > 0 && { borderColor: STAYS }]}>
          <Icon name="options" size={20} color={STAYS} />
          {filterCount > 0 && <Text style={s.badge}>{filterCount}</Text>}
        </Pressable>
      </View>

      {!data ? <ActivityIndicator color={STAYS} style={{ marginTop: 24 }} /> : (
        <>
          <Text style={ss.small}>{k.results(data?.results.length ?? 0)}</Text>
          {data?.results.length === 0 && <Text style={[ss.small, { textAlign: 'center', marginTop: 16 }]}>{k.none}</Text>}
          {data?.results.map(({ property: p, total, perNight, roomsLeft, roomName }) => (
            <Pressable key={p.id} accessibilityRole="button" accessibilityLabel={p.name}
              onPress={() => router.push({ pathname: '/stays/[id]', params: { id: p.id, ...toParams(query) } })} style={s.result}>
              <StayPhoto uri={p.photos[0]} style={s.photo} />
              <View style={{ padding: 12, gap: 3 }}>
                <View style={ss.row}>
                  <Text style={s.name} numberOfLines={1}>{p.name}</Text>
                  {p.rating != null ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}><Stars rating={p.rating} size={12} /><Text style={ss.small}>{p.rating.toFixed(1)}</Text></View>
                    : <Text style={s.new}>{k.noReviews}</Text>}
                </View>
                <Text style={ss.small}>{k.types[p.type]} · {p.town}, {p.district}</Text>
                {perNight != null && total != null ? (
                  <>
                    <Text style={s.price}>{k.perNight(fmt(perNight))}</Text>
                    <Text style={ss.small}>{roomName} · {k.totalFor(fmt(total), data.nights ?? nights)}</Text>
                    {roomsLeft != null && roomsLeft <= 5 ? <Text style={[ss.small, { color: '#B45309', fontWeight: '600' }]}>{k.left(roomsLeft)}</Text> : null}
                  </>
                ) : p.fromPrice != null ? <Text style={s.price}>{k.from(fmt(p.fromPrice))}</Text> : null}
              </View>
            </Pressable>
          ))}
        </>
      )}

      <Sheet title={k.where} visible={sheet === 'where'} onClose={() => setSheet('')}>
        <ScrollView style={{ maxHeight: 420 }}>
          {['', ...STAY_DISTRICTS].map((d) => (
            <Pressable key={d || 'any'} accessibilityRole="radio" accessibilityState={{ selected: query.district === d }} onPress={() => { set({ district: d }); setSheet('') }} style={s.option}>
              <Text style={[ss.body, query.district === d && { color: STAYS, fontWeight: '700' }]}>{d || k.anywhere}</Text>
              {query.district === d && <Icon name="checkmark" size={20} color={STAYS} />}
            </Pressable>
          ))}
        </ScrollView>
      </Sheet>

      <Sheet title={k.guests} visible={sheet === 'guests'} onClose={() => setSheet('')}>
        <Counter label={k.adults} value={query.adults} min={1} max={20} onChange={(n) => set({ adults: n, rooms: Math.min(query.rooms, n) })} />
        <Counter label={k.children} value={query.children} min={0} max={10} onChange={(n) => set({ children: n })} />
        <Counter label={k.rooms} value={query.rooms} min={1} max={Math.min(data?.settings.maxRooms ?? 5, query.adults)} onChange={(n) => set({ rooms: n })} />
        <Button label={k.search} onPress={() => setSheet('')} style={{ backgroundColor: STAYS }} />
      </Sheet>

      <Sheet title={k.filters} visible={sheet === 'filters'} onClose={() => setSheet('')}>
        <ScrollView style={{ maxHeight: 480 }} contentContainerStyle={{ gap: 10 }}>
          <Text style={ss.h}>{k.placeType}</Text>
          <View style={s.wrap}>
            {(['', ...STAY_PROPERTY_TYPES] as const).map((v) => (
              <Pressable key={v || 'all'} accessibilityRole="radio" accessibilityState={{ selected: type === v }} onPress={() => setType(v)} style={[ss.chip, type === v && ss.chipOn]}>
                <Text style={[ss.chipText, type === v && { color: '#fff' }]}>{v ? k.types[v] : k.allTypes}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={ss.h}>{k.maxPrice}</Text>
          <View style={s.wrap}>
            {PRICES.map((v) => (
              <Pressable key={v} accessibilityRole="radio" accessibilityState={{ selected: maxPrice === v }} onPress={() => setMaxPrice(v)} style={[ss.chip, maxPrice === v && ss.chipOn]}>
                <Text style={[ss.chipText, maxPrice === v && { color: '#fff' }]}>{v ? fmt(v) : k.anyPrice}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={ss.h}>{k.amenities}</Text>
          <View style={s.wrap}>
            {STAY_AMENITIES.map((a) => {
              const on = amenities.includes(a)
              return (
                <Pressable key={a} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => setAmenities(on ? amenities.filter((x) => x !== a) : [...amenities, a])} style={[ss.chip, on && ss.chipOn]}>
                  <Text style={[ss.chipText, on && { color: '#fff' }]}>{k.amenity[a]}</Text>
                </Pressable>
              )
            })}
          </View>
        </ScrollView>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Button label={k.clear} variant="ghost" onPress={() => { setType(''); setMaxPrice(0); setAmenities([]) }} style={{ flex: 1 }} />
          <Button label={k.apply} onPress={() => setSheet('')} style={{ flex: 1, backgroundColor: STAYS }} />
        </View>
      </Sheet>
    </Screen>
  )
}

const s = StyleSheet.create({
  field: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 },
  fieldLabel: { color: colors.muted, fontSize: 12, fontWeight: '600' },
  fieldValue: { color: colors.text, fontSize: 15, fontWeight: '700' },
  search: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 46 },
  searchInput: { flex: 1, fontSize: 15, color: colors.text },
  filterBtn: { width: 46, height: 46, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', top: -6, right: -6, backgroundColor: STAYS, color: '#fff', fontSize: 11, fontWeight: '800', borderRadius: 9, minWidth: 18, textAlign: 'center', overflow: 'hidden', paddingHorizontal: 4 },
  result: { borderRadius: radius.lg, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, overflow: 'hidden' },
  photo: { width: '100%', aspectRatio: 16 / 9 },
  name: { color: colors.text, fontSize: 16, fontWeight: '700', flex: 1 },
  new: { color: STAYS, fontSize: 12, fontWeight: '700' },
  price: { color: STAYS, fontSize: 17, fontWeight: '800', marginTop: 2 },
  option: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
})
