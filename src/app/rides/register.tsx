import * as ImagePicker from 'expo-image-picker'
import { router } from 'expo-router'
import { useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { RideDriver } from '../../../shared/api'
import { Button, Header, Icon, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { RIDES } from '../../lib/rides'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

type Doc = { status: 'uploading' | 'done'; id?: string } | undefined

/** Register to drive: age (21+), licence, vehicle, and photos of the licence and vehicle disc. ETL approves in the portal. */
export default function RegisterDriver() {
  const t = useT()
  const r = t.rides
  const { fail, toast } = useMoqoqo()
  const [f, setF] = useState({ dob: '', licence: '', make: '', model: '', colour: '', plate: '', year: '' })
  const [docs, setDocs] = useState<{ licence?: Doc; disc?: Doc }>({})
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f) => (v: string) => setF((x) => ({ ...x, [k]: v }))

  const age = (() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.dob)) return null
    const [y, m, d] = f.dob.split('-').map(Number)
    const now = new Date()
    let a = now.getFullYear() - y
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) a--
    return a
  })()
  const ready = age !== null && age >= 21 && f.licence.trim().length >= 4 && f.make.trim().length >= 2 && f.model.trim() && f.colour.trim().length >= 3
    && f.plate.trim().length >= 3 && /^\d{4}$/.test(f.year) && docs.licence?.status === 'done' && docs.disc?.status === 'done'

  const pick = async (key: 'licence' | 'disc', how: 'camera' | 'photos') => {
    const perm = how === 'camera' ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!perm.granted) return toast(r.photoDenied)
    const opts: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.6, base64: true, exif: false }
    const res = how === 'camera' ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts)
    if (res.canceled || !res.assets[0]?.base64) return
    const a = res.assets[0]
    setDocs((d) => ({ ...d, [key]: { status: 'uploading' } }))
    try {
      // The shared document upload (also used by EcoSure claims and portal services); stored sealed.
      const up = await api<{ id: string }>('/v1/ecosure/uploads', {
        body: { fileName: a.fileName ?? `${key}.jpg`, contentType: a.mimeType === 'image/png' ? 'image/png' : 'image/jpeg', base64: a.base64 },
      })
      setDocs((d) => ({ ...d, [key]: { status: 'done', id: up.id } }))
    } catch (e) {
      setDocs((d) => ({ ...d, [key]: undefined }))
      fail(e)
    }
  }

  const submit = async () => {
    setBusy(true)
    try {
      await api<RideDriver>('/v1/rides/driver/register', {
        body: {
          dateOfBirth: f.dob, licenceNumber: f.licence,
          vehicle: { make: f.make, model: f.model, colour: f.colour, plate: f.plate, year: Number(f.year) },
          licenceUploadId: docs.licence?.id, discUploadId: docs.disc?.id,
        },
      })
      toast(r.submitted)
      router.back()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const field = (k: keyof typeof f, label: string, opts: { ph?: string; num?: boolean; max?: number; caps?: boolean } = {}) => (
    <View style={{ gap: 6 }}>
      <Text style={s.label}>{label}</Text>
      <TextInput style={s.input} value={f[k]} onChangeText={set(k)} placeholder={opts.ph} placeholderTextColor={colors.muted} accessibilityLabel={label}
        keyboardType={opts.num ? 'number-pad' : 'default'} maxLength={opts.max ?? 40} autoCapitalize={opts.caps ? 'characters' : 'words'} />
    </View>
  )

  const docRow = (key: 'licence' | 'disc', label: string) => (
    <View style={{ gap: 6 }}>
      <Text style={s.label}>{label}</Text>
      <View style={s.docRow}>
        {docs[key]?.status === 'uploading' ? <ActivityIndicator color={RIDES} /> : docs[key]?.status === 'done' ? <Text style={s.done}>✓ {r.added}</Text> : null}
        <Pressable accessibilityRole="button" onPress={() => pick(key, 'camera')} style={s.small}><Icon name="camera-outline" size={18} color={colors.primary} /><Text style={s.smallText}>{r.camera}</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={() => pick(key, 'photos')} style={s.small}><Icon name="images-outline" size={18} color={colors.primary} /><Text style={s.smallText}>{r.photos}</Text></Pressable>
      </View>
    </View>
  )

  return (
    <Screen style={{ gap: 14 }} footer={<View style={s.footer}><Button label={busy ? '…' : r.submit} onPress={submit} disabled={!ready || busy} style={{ marginTop: 0, backgroundColor: RIDES }} /></View>}>
      <Header title={r.regTitle} />
      <Text style={s.note}>{r.requirements}</Text>
      {field('dob', r.dob, { ph: r.dobPh, max: 10 })}
      {age !== null && age < 21 ? <Text style={s.error}>{r.under21}</Text> : null}
      {field('licence', r.licence, { caps: true })}
      {field('make', r.make, { ph: r.makePh })}
      {field('model', r.model, { ph: r.modelPh })}
      {field('colour', r.colour, { ph: r.colourPh })}
      {field('plate', r.plate, { ph: 'A 1234 B', caps: true, max: 15 })}
      {field('year', r.year, { ph: '2016', num: true, max: 4 })}
      {docRow('licence', r.licencePhoto)}
      {docRow('disc', r.discPhoto)}
      <Text style={s.note}>{r.terms}</Text>
    </Screen>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted },
  input: { height: 52, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 14, fontSize: 16, color: colors.text },
  docRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  small: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 9, borderRadius: radius.sm, backgroundColor: colors.primarySoft },
  smallText: { color: colors.primary, fontWeight: '600', fontSize: 13.5 },
  done: { color: colors.success, fontWeight: '700', fontSize: 13.5, marginRight: 4 },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  error: { fontSize: 12.5, color: colors.danger },
})
