import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { FoodKitchen, FoodKitchenRestaurant, FoodRestaurantBody, FoodSettings, RidePoint } from '../../../../shared/api'
import { RideMap, type RidePin } from '../../../components/RideMap'
import { Button, Card, Header, Screen } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { FOOD } from '../../../lib/food'
import { useHere } from '../../../lib/places'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

type Form = Omit<FoodRestaurantBody, 'prepMinutes' | 'radiusKm' | 'minOrder' | 'lat' | 'lng'> & { prepMinutes: string; radiusKm: string; minOrder: string; at: RidePoint | null }

const EMPTY: Form = {
  name: '', cuisine: '', description: '', photo: '', address: '', openTime: '08:00', closeTime: '21:00', prepMinutes: '20', radiusKm: '6', minOrder: '0', isOpen: true, at: null,
}

/** Add or edit a restaurant (Kitchen). New ones wait for EcoCash's approval. ?id= edits. */
export default function KitchenRestaurant() {
  const t = useT()
  const f = t.food
  const { id } = useLocalSearchParams<{ id?: string }>()
  const { fail, toast } = useMoqoqo()
  const { here } = useHere()
  const [form, setForm] = useState<Form | null>(id ? null : EMPTY)
  const [cuisines, setCuisines] = useState<FoodSettings['cuisines']>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<FoodKitchen>('/v1/food/kitchen').then((k) => {
      setCuisines(k.cuisines)
      if (!id) return
      const r = k.restaurants.find((x: FoodKitchenRestaurant) => x.id === id)
      if (!r) return
      setForm({
        name: r.name, cuisine: r.cuisine, description: r.description, photo: r.photo ?? '', address: r.address, openTime: r.openTime, closeTime: r.closeTime,
        prepMinutes: String(r.prepMinutes), radiusKm: String(r.radiusKm), minOrder: String(r.minOrder), isOpen: r.isOpen, at: { lat: r.lat, lng: r.lng },
      })
    }).catch(fail)
  }, [id, fail])

  const at = form?.at ?? here ?? null
  const pins = useMemo<RidePin[]>(() => (at ? [{ ...at, kind: 'pickup', label: form?.name }] : []), [at, form?.name])

  if (!form) return <Screen><Header title={f.editRestaurant} /><ActivityIndicator color={FOOD} style={{ marginTop: 32 }} /></Screen>
  const set = (patch: Partial<Form>) => setForm({ ...form, ...patch })
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/
  const ok = form.name.trim().length >= 2 && !!form.cuisine && !!at && hhmm.test(form.openTime) && hhmm.test(form.closeTime) && Number(form.prepMinutes) >= 1 && Number(form.radiusKm) >= 0.5

  const save = async () => {
    if (!at) return
    setBusy(true)
    try {
      const body: FoodRestaurantBody = {
        name: form.name.trim(), cuisine: form.cuisine, description: form.description.trim(), photo: form.photo?.trim() || null, address: form.address.trim(),
        lat: at.lat, lng: at.lng, openTime: form.openTime, closeTime: form.closeTime, prepMinutes: Math.round(Number(form.prepMinutes)),
        radiusKm: Number(form.radiusKm), minOrder: Number(form.minOrder) || 0, isOpen: form.isOpen,
      }
      await api(id ? `/v1/food/kitchen/restaurants/${id}` : '/v1/food/kitchen/restaurants', { method: id ? 'PUT' : 'POST', body })
      toast(f.saved)
      router.back()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen style={{ gap: 10 }} footer={(
      <View style={s.footer}><Button label={busy ? '…' : f.save} onPress={save} disabled={!ok || busy} style={{ marginTop: 0, backgroundColor: FOOD }} /></View>
    )}>
      <Header title={id ? f.editRestaurant : f.addRestaurant} />
      {!id ? <Text style={s.note}>{f.approvalHint}</Text> : null}
      <Field label={f.name} value={form.name} onChange={(v) => set({ name: v })} max={80} />
      <Text style={s.label}>{f.cuisine}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
        {cuisines.map((c) => (
          <Pressable key={c.id} accessibilityRole="button" onPress={() => set({ cuisine: c.id })} style={[s.chip, form.cuisine === c.id && s.chipOn]}>
            <Text style={[s.chipText, form.cuisine === c.id && { color: '#fff' }]}>{c.name}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <Field label={f.description} value={form.description} onChange={(v) => set({ description: v })} max={400} multiline />
      <Field label={f.address} value={form.address} onChange={(v) => set({ address: v })} max={200} />
      <Text style={s.label}>{f.location}</Text>
      <RideMap pins={pins} onPick={(p) => set({ at: p })} fitKey={form.at ? 'set' : 'here'} />
      <View style={s.two}>
        <Field label={f.openTime} value={form.openTime} onChange={(v) => set({ openTime: v })} max={5} style={{ flex: 1 }} />
        <Field label={f.closeTime} value={form.closeTime} onChange={(v) => set({ closeTime: v })} max={5} style={{ flex: 1 }} />
      </View>
      <View style={s.two}>
        <Field label={f.prepMinutes} value={form.prepMinutes} onChange={(v) => set({ prepMinutes: v.replace(/\D/g, '') })} max={3} numeric style={{ flex: 1 }} />
        <Field label={f.radiusKm} value={form.radiusKm} onChange={(v) => set({ radiusKm: v.replace(/[^\d.]/g, '') })} max={4} numeric style={{ flex: 1 }} />
      </View>
      <Field label={f.minOrder} value={form.minOrder} onChange={(v) => set({ minOrder: v.replace(/[^\d.]/g, '') })} max={6} numeric />
      <Field label={f.photo} value={form.photo ?? ''} onChange={(v) => set({ photo: v })} max={500} />
      <Card style={s.switchRow}>
        <Text style={[s.label, { flex: 1, marginTop: 0 }]}>{f.takingOrders}</Text>
        <Switch value={form.isOpen} onValueChange={(v) => set({ isOpen: v })} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={f.takingOrders} />
      </Card>
    </Screen>
  )
}

function Field({ label, value, onChange, max, multiline, numeric, style }: {
  label: string; value: string; onChange: (v: string) => void; max: number; multiline?: boolean; numeric?: boolean; style?: object
}) {
  return (
    <View style={[{ gap: 4 }, style]}>
      <Text style={s.label}>{label}</Text>
      <TextInput value={value} onChangeText={onChange} maxLength={max} multiline={multiline} keyboardType={numeric ? 'decimal-pad' : 'default'}
        style={[s.input, multiline && { minHeight: 64 }]} accessibilityLabel={label} placeholderTextColor={colors.muted} />
    </View>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  note: { fontSize: 12.5, color: colors.muted, lineHeight: 18 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginTop: 4 },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 10, fontSize: 15, color: colors.text, backgroundColor: colors.surface },
  two: { flexDirection: 'row', gap: 10 },
  chip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipOn: { backgroundColor: FOOD, borderColor: FOOD },
  chipText: { fontSize: 13.5, fontWeight: '600', color: colors.text },
  switchRow: { flexDirection: 'row', alignItems: 'center' },
})
