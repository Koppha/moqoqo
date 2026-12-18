import { useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { FoodItem, FoodItemBody, FoodKitchen, FoodKitchenRestaurant } from '../../../../shared/api'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../../components/ui'
import { useT } from '../../../i18n'
import { api } from '../../../lib/api'
import { FOOD, FOOD_SOFT } from '../../../lib/food'
import { fmt } from '../../../lib/format'
import { useMoqoqo } from '../../../state/useMoqoqo'
import { colors, radius } from '../../../theme'

interface Draft { id: string | null; categoryId: string | null; name: string; description: string; price: string; photo: string; available: boolean; extras: { name: string; price: string }[] }
const fromItem = (i: FoodItem): Draft => ({
  id: i.id, categoryId: i.categoryId, name: i.name, description: i.description, price: String(i.price), photo: i.photo ?? '', available: i.available,
  extras: i.extras.map((e) => ({ name: e.name, price: String(e.price) })),
})

/** Menu editor (Kitchen): sections, dishes with prices, extras and a sold-out switch. ?id= is the restaurant. */
export default function KitchenMenu() {
  const t = useT()
  const f = t.food
  const { id } = useLocalSearchParams<{ id: string }>()
  const { fail, toast } = useMoqoqo()
  const [r, setR] = useState<FoodKitchenRestaurant | null>(null)
  const [section, setSection] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api<FoodKitchen>('/v1/food/kitchen').then((k) => setR(k.restaurants.find((x) => x.id === id) ?? null)), [id])
  useEffect(() => { load().catch(fail) }, [load, fail])

  const run = async (fn: () => Promise<FoodKitchenRestaurant>, done?: string) => {
    setBusy(true)
    try {
      setR(await fn())
      if (done) toast(done)
      return true
    } catch (e) {
      fail(e)
      return false
    } finally {
      setBusy(false)
    }
  }

  if (!r) return <Screen><Header title={f.editMenu} /><ActivityIndicator color={FOOD} style={{ marginTop: 32 }} /></Screen>
  const base = `/v1/food/kitchen/restaurants/${r.id}`

  const addSection = async () => {
    if (section.trim().length < 2) return
    if (await run(() => api(`${base}/categories`, { body: { name: section.trim() } }))) setSection('')
  }
  const removeSection = (cid: string, name: string) => Alert.alert(f.deleteAsk(name), undefined, [
    { text: f.cancel, style: 'cancel' },
    { text: f.delete, style: 'destructive', onPress: () => run(() => api(`${base}/categories/${cid}`, { method: 'DELETE' })) },
  ])
  const saveDraft = async () => {
    if (!draft) return
    const body: FoodItemBody = {
      categoryId: draft.categoryId, name: draft.name.trim(), description: draft.description.trim(), price: Number(draft.price), photo: draft.photo.trim() || null,
      available: draft.available, extras: draft.extras.filter((e) => e.name.trim()).map((e) => ({ name: e.name.trim(), price: Number(e.price) || 0 })),
    }
    const ok = await run(() => api(draft.id ? `${base}/items/${draft.id}` : `${base}/items`, { method: draft.id ? 'PUT' : 'POST', body }), f.saved)
    if (ok) setDraft(null)
  }
  const removeItem = (i: FoodItem) => Alert.alert(f.deleteAsk(i.name), undefined, [
    { text: f.cancel, style: 'cancel' },
    { text: f.delete, style: 'destructive', onPress: () => run(() => api(`${base}/items/${i.id}`, { method: 'DELETE' })).then(() => setDraft(null)) },
  ])
  const toggleAvailable = (i: FoodItem, on: boolean) => {
    const d = fromItem(i)
    void run(() => api(`${base}/items/${i.id}`, {
      method: 'PUT',
      body: { categoryId: d.categoryId, name: d.name, description: d.description, price: i.price, photo: i.photo ?? null, available: on, extras: i.extras.map((e) => ({ name: e.name, price: e.price })) },
    }))
  }

  const groups = [...r.menu.map((c) => ({ id: c.id as string | null, name: c.name, items: c.items })), ...(r.other.length ? [{ id: null, name: f.noSection, items: r.other }] : [])]
  const okDraft = !!draft && draft.name.trim().length >= 2 && Number(draft.price) > 0

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={`${f.editMenu} · ${r.name}`} />
      {draft ? (
        <Card style={s.editor}>
          <Text style={s.groupName}>{draft.id ? f.editItem : f.addItem}</Text>
          <Text style={s.label}>{f.itemName}</Text>
          <TextInput value={draft.name} onChangeText={(v) => setDraft({ ...draft, name: v })} style={s.input} maxLength={80} accessibilityLabel={f.itemName} />
          <Text style={s.label}>{f.itemDescription}</Text>
          <TextInput value={draft.description} onChangeText={(v) => setDraft({ ...draft, description: v })} style={s.input} maxLength={300} multiline accessibilityLabel={f.itemDescription} />
          <Text style={s.label}>{f.price}</Text>
          <TextInput value={draft.price} onChangeText={(v) => setDraft({ ...draft, price: v.replace(/[^\d.]/g, '') })} style={s.input} keyboardType="decimal-pad" maxLength={8} accessibilityLabel={f.price} />
          <Text style={s.label}>{f.sections}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {[{ id: null as string | null, name: f.noSection }, ...r.menu.map((c) => ({ id: c.id as string | null, name: c.name }))].map((c) => (
              <Pressable key={c.id ?? 'none'} accessibilityRole="button" onPress={() => setDraft({ ...draft, categoryId: c.id })} style={[s.chip, draft.categoryId === c.id && s.chipOn]}>
                <Text style={[s.chipText, draft.categoryId === c.id && { color: '#fff' }]}>{c.name}</Text>
              </Pressable>
            ))}
          </ScrollView>
          <Text style={s.label}>{f.photo}</Text>
          <TextInput value={draft.photo} onChangeText={(v) => setDraft({ ...draft, photo: v })} style={s.input} maxLength={500} autoCapitalize="none" accessibilityLabel={f.photo} />
          <Text style={s.label}>{f.extras}</Text>
          {draft.extras.map((e, idx) => (
            <View key={idx} style={s.addRow}>
              <TextInput value={e.name} placeholder={f.extraName} placeholderTextColor={colors.muted} style={[s.input, { flex: 2 }]} maxLength={60} accessibilityLabel={f.extraName}
                onChangeText={(v) => setDraft({ ...draft, extras: draft.extras.map((x, j) => (j === idx ? { ...x, name: v } : x)) })} />
              <TextInput value={e.price} placeholder={f.extraPrice} placeholderTextColor={colors.muted} style={[s.input, { flex: 1 }]} keyboardType="decimal-pad" maxLength={6} accessibilityLabel={f.extraPrice}
                onChangeText={(v) => setDraft({ ...draft, extras: draft.extras.map((x, j) => (j === idx ? { ...x, price: v.replace(/[^\d.]/g, '') } : x)) })} />
              <Pressable accessibilityRole="button" accessibilityLabel={f.delete} onPress={() => setDraft({ ...draft, extras: draft.extras.filter((_, j) => j !== idx) })} hitSlop={8}>
                <Icon name="close-circle" size={22} color={colors.muted} />
              </Pressable>
            </View>
          ))}
          {draft.extras.length < 20 ? <Pressable onPress={() => setDraft({ ...draft, extras: [...draft.extras, { name: '', price: '' }] })}><Text style={s.link}>+ {f.addExtra}</Text></Pressable> : null}
          <View style={s.addRow}>
            <Text style={[s.label, { flex: 1 }]}>{f.available}</Text>
            <Switch value={draft.available} onValueChange={(v) => setDraft({ ...draft, available: v })} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={f.available} />
          </View>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Button label={f.cancel} variant="ghost" onPress={() => setDraft(null)} style={{ flex: 1 }} />
            <Button label={f.save} onPress={saveDraft} disabled={!okDraft || busy} style={{ flex: 1, backgroundColor: FOOD }} />
          </View>
          {draft.id ? <Button label={f.delete} variant="ghost" onPress={() => { const i = [...r.other, ...r.menu.flatMap((c) => c.items)].find((x) => x.id === draft.id); if (i) removeItem(i) }} /> : null}
        </Card>
      ) : null}

      <SectionTitle title={f.sections} />
      <View style={[s.addRow, { alignItems: 'stretch' }]}>
        <TextInput value={section} onChangeText={setSection} placeholder={f.sectionName} placeholderTextColor={colors.muted} style={[s.input, { flex: 1 }]} maxLength={60}
          accessibilityLabel={f.sectionName} />
        <Button label={f.addSection} onPress={addSection} disabled={busy || section.trim().length < 2} inline style={{ backgroundColor: FOOD }} />
      </View>

      {groups.map((g) => (
        <View key={g.id ?? 'none'} style={{ gap: 8 }}>
          <View style={s.groupHead}>
            <Text style={s.groupName}>{g.name}</Text>
            {g.id ? <Pressable accessibilityRole="button" accessibilityLabel={f.delete} onPress={() => removeSection(g.id!, g.name)} hitSlop={8}><Icon name="trash-outline" size={18} color={colors.danger} /></Pressable> : null}
          </View>
          {g.items.length === 0 ? <Text style={s.small}>{f.noItems}</Text> : g.items.map((i) => (
            <Card key={i.id} style={s.item}>
              <Pressable style={{ flex: 1 }} onPress={() => setDraft(fromItem(i))}>
                <Text style={s.itemName}>{i.name}</Text>
                <Text style={s.small}>{fmt(i.price)}{i.extras.length ? ` · ${i.extras.length} ${f.extras.toLowerCase()}` : ''}</Text>
              </Pressable>
              <View style={{ alignItems: 'center' }}>
                <Switch value={i.available} onValueChange={(v) => toggleAvailable(i, v)} disabled={busy} trackColor={{ true: colors.success, false: colors.border }} thumbColor="#fff" accessibilityLabel={f.available} />
                <Text style={s.tiny}>{i.available ? f.available : f.soldOut}</Text>
              </View>
            </Card>
          ))}
          <Pressable accessibilityRole="button" onPress={() => setDraft({ id: null, categoryId: g.id, name: '', description: '', price: '', photo: '', available: true, extras: [] })} style={s.addItem}>
            <Icon name="add" size={16} color={FOOD} /><Text style={s.addItemText}>{f.addItem}</Text>
          </Pressable>
        </View>
      ))}
      {groups.length === 0 ? (
        <Pressable accessibilityRole="button" onPress={() => setDraft({ id: null, categoryId: null, name: '', description: '', price: '', photo: '', available: true, extras: [] })} style={s.addItem}>
          <Icon name="add" size={16} color={FOOD} /><Text style={s.addItemText}>{f.addItem}</Text>
        </Pressable>
      ) : null}

    </Screen>
  )
}

const s = StyleSheet.create({
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, color: colors.text, backgroundColor: colors.surface },
  groupHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 },
  groupName: { fontSize: 16, fontWeight: '800', color: colors.text },
  item: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  itemName: { fontSize: 15, fontWeight: '700', color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  tiny: { fontSize: 11, color: colors.muted },
  addItem: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: FOOD_SOFT },
  addItemText: { color: FOOD, fontWeight: '700', fontSize: 13 },
  editor: { gap: 6, borderWidth: 1.5, borderColor: FOOD },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginTop: 4 },
  chip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: radius.pill, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
  chipOn: { backgroundColor: FOOD, borderColor: FOOD },
  chipText: { fontSize: 13, fontWeight: '600', color: colors.text },
  link: { color: colors.primary, fontWeight: '700', fontSize: 13 },
})
