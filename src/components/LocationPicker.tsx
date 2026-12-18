import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { RidePlace, RidePlaceSearch, RidePlaceSuggestion, RidePoint } from '../../shared/api'
import { useT } from '../i18n'
import { api } from '../lib/api'
import { useHere } from '../lib/places'
import { colors, radius } from '../theme'
import { RideMap, type RidePin } from './RideMap'
import { Icon } from './ui'

/**
 * Choose a place: the phone's location, a typed search (the same search Rides uses: only the typed words and a rough
 * area go to the server), or a tap on the map. Used for the marketplace drop-off and a shop's own pin.
 * `auto`: start from the phone's location once it is known (when nothing is chosen yet).
 */
export function LocationPicker({ value, onChange, color, kind = 'drop', other, auto = false }: {
  value: RidePlace | null
  onChange: (p: RidePlace) => void
  color: string
  kind?: 'drop' | 'pickup'
  /** Another pin to show for reference (e.g. the shop when choosing the drop-off). */
  other?: RidePin
  auto?: boolean
}) {
  const t = useT()
  const m = t.market
  const { here } = useHere()
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<RidePlaceSuggestion[]>([])
  const [loading, setLoading] = useState(false)
  const autoDone = useRef(false)

  useEffect(() => {
    if (!auto || autoDone.current || value || !here) return
    autoDone.current = true
    onChange({ ...here, name: m.dropMyLocation })
  }, [auto, value, here, onChange, m.dropMyLocation])

  // Typed search, debounced.
  useEffect(() => {
    if (!searching) return
    let alive = true
    const bias = value ?? here
    const timer = setTimeout(() => {
      setLoading(true)
      const qs = `q=${encodeURIComponent(query.trim())}${bias ? `&lat=${bias.lat.toFixed(2)}&lng=${bias.lng.toFixed(2)}` : ''}`
      api<RidePlaceSearch>(`/v1/rides/places/search?${qs}`)
        .then((x) => alive && setFound(x.items))
        .catch(() => alive && setFound([]))
        .finally(() => alive && setLoading(false))
    }, query.trim() ? 350 : 0)
    return () => { alive = false; clearTimeout(timer) }
    // The bias only needs to be rough: don't search again on every location tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching, query])

  const pins = useMemo(() => {
    const p: RidePin[] = []
    if (other) p.push(other)
    if (value) p.push({ lat: value.lat, lng: value.lng, kind, label: value.name })
    return p
  }, [other, value, kind])

  const pick = (pt: RidePoint) => onChange({ ...pt, name: m.dropPinned })

  return (
    <View style={{ gap: 8 }}>
      <RideMap pins={pins} onPick={pick} fitKey={value ? `${value.lat.toFixed(4)},${value.lng.toFixed(4)}` : 'none'} style={s.map} />
      <View style={s.current}>
        <Icon name="location" size={18} color={value ? color : colors.muted} />
        <Text style={[s.currentText, !value && { color: colors.muted }]} numberOfLines={2}>{value ? value.name || m.dropPinned : m.dropNeeded}</Text>
      </View>
      <View style={s.chips}>
        <Pressable accessibilityRole="button" disabled={!here} onPress={() => here && onChange({ ...here, name: m.dropMyLocation })}
          style={[s.chip, { borderColor: color }, !here && { opacity: 0.4 }]}>
          <Icon name="locate" size={15} color={color} />
          <Text style={[s.chipText, { color }]}>{m.dropMyLocation}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: searching }} onPress={() => setSearching((x) => !x)}
          style={[s.chip, { borderColor: color }, searching && { backgroundColor: color }]}>
          <Icon name="search" size={15} color={searching ? '#fff' : color} />
          <Text style={[s.chipText, { color: searching ? '#fff' : color }]}>{m.dropSearch}</Text>
        </Pressable>
      </View>
      {searching ? (
        <View style={{ gap: 4 }}>
          <TextInput style={s.input} value={query} onChangeText={setQuery} placeholder={m.dropSearch} placeholderTextColor={colors.muted}
            accessibilityLabel={m.dropSearch} autoFocus maxLength={100} returnKeyType="search" />
          {loading ? <ActivityIndicator color={color} /> : null}
          {found.slice(0, 6).map((p, i) => (
            <Pressable key={`${p.lat},${p.lng},${i}`} accessibilityRole="button" style={s.result}
              onPress={() => { onChange({ lat: p.lat, lng: p.lng, name: p.name }); setSearching(false); setQuery('') }}>
              <Icon name="location-outline" size={16} color={colors.muted} />
              <View style={{ flex: 1 }}>
                <Text style={s.resultName} numberOfLines={1}>{p.name}</Text>
                {p.detail ? <Text style={s.resultDetail} numberOfLines={1}>{p.detail}</Text> : null}
              </View>
            </Pressable>
          ))}
        </View>
      ) : (
        <Text style={s.hint}>{m.dropHint}</Text>
      )}
    </View>
  )
}

const s = StyleSheet.create({
  map: { height: 200 },
  current: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  currentText: { flex: 1, fontSize: 15, fontWeight: '600', color: colors.text },
  chips: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 8, paddingHorizontal: 12, borderRadius: radius.pill, borderWidth: 1.5 },
  chipText: { fontSize: 13.5, fontWeight: '700' },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 15, color: colors.text },
  result: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  resultName: { fontSize: 14.5, fontWeight: '600', color: colors.text },
  resultDetail: { fontSize: 12.5, color: colors.muted },
  hint: { fontSize: 12.5, color: colors.muted },
})
