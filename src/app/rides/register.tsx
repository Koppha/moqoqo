import * as ImagePicker from 'expo-image-picker'
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { RIDE_TYPES, type RideDriver, type RideDriverHome, type RideDriverItemDef, type RideDriverItemNeeded, type RideDriverItemValue, type RideType } from '../../../shared/api'
import { Button, Header, Icon, Screen } from '../../components/ui'
import { useLanguage, useT } from '../../i18n'
import { api } from '../../lib/api'
import { RIDE_TYPE_ICON, RIDES } from '../../lib/rides'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

type Upload = { status: 'uploading' | 'done'; id?: string }
type ItemState = { value: string; upload?: Upload; expiresOn: string }

const isFile = (d: RideDriverItemDef) => d.type === 'photo' || d.type === 'document'
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))

/**
 * Register to drive (or, with ?mode=update, give what EcoCash still needs). The vehicle details are fixed fields; the
 * photos and documents are whatever the portal lists (selfie, licence, disc, car photos…), per ride type. Uploads use
 * the shared sealed upload (owner-checked on the server). EcoCash approves in the portal.
 */
export default function RegisterDriver() {
  const t = useT()
  const r = t.rides
  const { lang } = useLanguage()
  const { mode } = useLocalSearchParams<{ mode?: string }>()
  const updating = mode === 'update'
  const { fail, toast } = useMoqoqo()
  const [home, setHome] = useState<RideDriverHome | null>(null)
  const [f, setF] = useState({ dob: '', licence: '', make: '', model: '', colour: '', plate: '', year: '', seats: '4' })
  const [gender, setGender] = useState<'female' | 'male' | null>(null)
  const [wanted, setWanted] = useState<RideType[]>(['express'])
  const [items, setItems] = useState<Record<string, ItemState>>({})
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }))

  useEffect(() => {
    api<RideDriverHome>('/v1/rides/driver').then(setHome).catch(fail)
  }, [fail])

  const label = (d: { label: { en: string; st: string } }) => d.label[lang] || d.label.en
  const types: RideType[] = useMemo(() => (updating ? (home?.driver?.status === 'approved' ? home.driver.types : home?.driver?.wantedTypes ?? []) : wanted), [updating, home, wanted])
  const needed: Record<string, RideDriverItemNeeded> = useMemo(() => Object.fromEntries((home?.needed ?? []).map((n) => [n.key, n])), [home])
  // The items for this driver's ride types. Updating: what's needed first; if nothing is, any item can be replaced.
  const defs = useMemo(() => {
    const all = (home?.itemDefs ?? []).filter((d) => !d.types.length || d.types.some((x) => types.includes(x)))
    if (!updating) return all
    const want = all.filter((d) => needed[d.key])
    return want.length ? want : all
  }, [home, types, updating, needed])

  const item = (key: string): ItemState => items[key] ?? { value: '', expiresOn: '' }
  const setItem = (key: string, patch: Partial<ItemState>) => setItems((x) => ({ ...x, [key]: { ...item(key), ...x[key], ...patch } }))
  const filled = (d: RideDriverItemDef) => {
    const it = item(d.key)
    const has = isFile(d) ? it.upload?.status === 'done' : it.value.trim().length > 0
    return has && (!d.expires || isDate(it.expiresOn))
  }
  const started = (d: RideDriverItemDef) => { const it = item(d.key); return !!it.upload || !!it.value.trim() || !!it.expiresOn }

  const age = (() => {
    if (!isDate(f.dob)) return null
    const [y, m, d] = f.dob.split('-').map(Number)
    const now = new Date()
    let a = now.getFullYear() - y
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) a--
    return a
  })()

  const itemsOk = updating
    ? defs.some(started) && defs.filter(started).every(filled) && defs.filter((d) => needed[d.key] && d.required).every(filled)
    : defs.filter((d) => d.required).every(filled) && defs.filter(started).every(filled)
  const ready = updating ? itemsOk : age !== null && age >= 21 && !!gender && f.licence.trim().length >= 4 && f.make.trim().length >= 2 && f.model.trim()
    && f.colour.trim().length >= 3 && f.plate.trim().length >= 3 && /^\d{4}$/.test(f.year) && Number(f.seats) >= 1 && wanted.length > 0 && itemsOk

  const pick = async (key: string, how: 'camera' | 'photos') => {
    const perm = how === 'camera' ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!perm.granted) return toast(r.photoDenied)
    const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.6, base64: true, exif: false }
    const res = how === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts)
    if (res.canceled || !res.assets[0]?.base64) return
    const a = res.assets[0]
    setItem(key, { upload: { status: 'uploading' } })
    try {
      // The shared document upload (also used by EcoSure claims and portal services); stored sealed, owner-checked.
      const up = await api<{ id: string }>('/v1/ecosure/uploads', {
        body: { fileName: a.fileName ?? `${key}.jpg`, contentType: a.mimeType === 'image/png' ? 'image/png' : 'image/jpeg', base64: a.base64 },
      })
      setItem(key, { upload: { status: 'done', id: up.id } })
    } catch (e) {
      setItem(key, { upload: undefined })
      fail(e)
    }
  }

  const values = (): RideDriverItemValue[] => defs.filter(started).map((d) => {
    const it = item(d.key)
    return { key: d.key, value: isFile(d) ? undefined : it.value.trim(), uploadId: isFile(d) ? it.upload?.id : undefined, expiresOn: d.expires ? it.expiresOn : undefined }
  })

  const submit = async () => {
    setBusy(true)
    try {
      if (updating) {
        await api<RideDriverItemNeeded[]>('/v1/rides/driver/items', { method: 'PUT', body: { items: values() } })
        toast(r.updated)
      } else {
        await api<RideDriver>('/v1/rides/driver/register', {
          body: {
            dateOfBirth: f.dob, licenceNumber: f.licence, gender, seats: Number(f.seats), wantedTypes: wanted,
            vehicle: { make: f.make, model: f.model, colour: f.colour, plate: f.plate, year: Number(f.year) },
            items: values(),
          },
        })
        toast(r.submitted)
      }
      router.back()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const field = (k: keyof typeof f, title: string, opts: { ph?: string; num?: boolean; max?: number; caps?: boolean } = {}) => (
    <View style={{ gap: 6 }}>
      <Text style={s.label}>{title}</Text>
      <TextInput style={s.input} value={f[k]} onChangeText={set(k)} placeholder={opts.ph} placeholderTextColor={colors.muted} accessibilityLabel={title}
        keyboardType={opts.num ? 'number-pad' : 'default'} maxLength={opts.max ?? 40} autoCapitalize={opts.caps ? 'characters' : 'words'} />
    </View>
  )

  const itemRow = (d: RideDriverItemDef) => {
    const it = item(d.key)
    const need = needed[d.key]
    return (
      <View key={d.key} style={s.item}>
        <Text style={s.itemTitle}>{label(d)}{d.required ? '' : ` (${r.optional})`}</Text>
        {need ? <Text style={[s.small, need.blocking && { color: colors.danger }]}>{r.why[need.why]}{need.note ? `: ${need.note}` : ''}</Text> : null}
        {d.help && (d.help[lang] || d.help.en) ? <Text style={s.small}>{d.help[lang] || d.help.en}</Text> : null}
        {isFile(d) ? (
          <View style={s.docRow}>
            {it.upload?.status === 'uploading' ? <ActivityIndicator color={RIDES} /> : it.upload?.status === 'done' ? <Text style={s.done}>✓ {r.added}</Text> : null}
            <Pressable accessibilityRole="button" accessibilityLabel={`${label(d)}: ${r.camera}`} onPress={() => pick(d.key, 'camera')} style={s.smallBtn}>
              <Icon name="camera-outline" size={18} color={RIDES} /><Text style={s.smallText}>{r.camera}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel={`${label(d)}: ${r.photos}`} onPress={() => pick(d.key, 'photos')} style={s.smallBtn}>
              <Icon name="images-outline" size={18} color={RIDES} /><Text style={s.smallText}>{r.photos}</Text>
            </Pressable>
          </View>
        ) : d.type === 'select' ? (
          <View style={s.chips}>
            {(d.options ?? []).map((o) => (
              <Pressable key={o} accessibilityRole="radio" accessibilityState={{ selected: it.value === o }} onPress={() => setItem(d.key, { value: o })} style={[s.chip, it.value === o && s.chipOn]}>
                <Text style={[s.chipText, it.value === o && { color: '#fff' }]}>{o}</Text>
              </Pressable>
            ))}
          </View>
        ) : (
          <TextInput style={s.input} value={it.value} onChangeText={(v) => setItem(d.key, { value: d.type === 'number' ? v.replace(/[^\d.]/g, '') : v })} accessibilityLabel={label(d)}
            placeholder={d.type === 'date' ? r.dobPh : undefined} placeholderTextColor={colors.muted} keyboardType={d.type === 'number' ? 'decimal-pad' : 'default'} maxLength={d.type === 'date' ? 10 : 200} />
        )}
        {d.expires ? (
          <TextInput style={[s.input, it.expiresOn && !isDate(it.expiresOn) && { borderColor: colors.danger }]} value={it.expiresOn} onChangeText={(v) => setItem(d.key, { expiresOn: v })}
            placeholder={r.expiresOn} placeholderTextColor={colors.muted} accessibilityLabel={`${label(d)}: ${r.expiresOn}`} maxLength={10} />
        ) : null}
      </View>
    )
  }

  if (!home) return <Screen><Header title={updating ? r.updateTitle : r.regTitle} /><ActivityIndicator color={RIDES} style={{ marginTop: 32 }} /></Screen>

  return (
    <Screen style={{ gap: 14 }} footer={(
      <View style={s.footer}>
        <Button label={busy ? '…' : updating ? r.sendUpdate : r.submit} onPress={submit} disabled={!ready || busy} style={{ marginTop: 0, backgroundColor: RIDES }} />
      </View>
    )}>
      <Header title={updating ? r.updateTitle : r.regTitle} />
      {!updating ? (
        <>
          <Text style={s.note}>{r.requirements}</Text>
          <Text style={s.section}>{r.aboutYou}</Text>
          {field('dob', r.dob, { ph: r.dobPh, max: 10 })}
          {age !== null && age < 21 ? <Text style={s.error}>{r.under21}</Text> : null}
          <Text style={s.label}>{r.gender}</Text>
          <View style={s.chips}>
            {(['female', 'male'] as const).map((g) => (
              <Pressable key={g} accessibilityRole="radio" accessibilityState={{ selected: gender === g }} onPress={() => { setGender(g); if (g === 'male') setWanted((w) => w.filter((x) => x !== 'women')) }}
                style={[s.chip, gender === g && s.chipOn]}>
                <Text style={[s.chipText, gender === g && { color: '#fff' }]}>{g === 'female' ? r.female : r.male}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={s.small}>{r.genderHint}</Text>
          {field('licence', r.licence, { caps: true })}

          <Text style={s.section}>{r.yourCar}</Text>
          {field('make', r.make, { ph: r.makePh })}
          {field('model', r.model, { ph: r.modelPh })}
          {field('colour', r.colour, { ph: r.colourPh })}
          {field('plate', r.plate, { ph: 'A 1234 B', caps: true, max: 15 })}
          {field('year', r.year, { ph: '2016', num: true, max: 4 })}
          {field('seats', r.seatsLabel, { num: true, max: 2 })}
          <Text style={s.label}>{r.wantTypes}</Text>
          <View style={s.chips}>
            {RIDE_TYPES.map((x) => {
              const on = wanted.includes(x)
              const off = x === 'women' && gender !== 'female'
              return (
                <Pressable key={x} accessibilityRole="checkbox" accessibilityState={{ checked: on, disabled: off }} disabled={off}
                  onPress={() => setWanted(on ? wanted.filter((y) => y !== x) : [...wanted, x])} style={[s.chip, on && s.chipOn, off && { opacity: 0.4 }]}>
                  <Icon name={RIDE_TYPE_ICON[x]} size={15} color={on ? '#fff' : RIDES} />
                  <Text style={[s.chipText, on && { color: '#fff' }]}>{r.typeNames[x]}</Text>
                </Pressable>
              )
            })}
          </View>
          <Text style={s.small}>{r.typeNote}</Text>
          <Text style={s.section}>{r.photosDocs}</Text>
        </>
      ) : null}
      {defs.map(itemRow)}
      {!updating ? <Text style={s.note}>{r.terms}</Text> : null}
    </Screen>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  section: { fontSize: 16, fontWeight: '800', color: colors.text, marginTop: 6 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted },
  input: { height: 52, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 14, fontSize: 16, color: colors.text },
  item: { gap: 6, padding: 12, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  itemTitle: { fontSize: 14.5, fontWeight: '700', color: colors.text },
  docRow: { flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  smallBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 9, borderRadius: radius.sm, backgroundColor: '#F4EEFC' },
  smallText: { color: RIDES, fontWeight: '600', fontSize: 13.5 },
  done: { color: colors.success, fontWeight: '700', fontSize: 13.5, marginRight: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipOn: { backgroundColor: RIDES, borderColor: RIDES },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  small: { fontSize: 12.5, color: colors.muted },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  error: { fontSize: 12.5, color: colors.danger },
})
