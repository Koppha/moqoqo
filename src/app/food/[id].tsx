import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Image, Pressable, StyleSheet, Text, View } from 'react-native'
import type { FoodExtra, FoodItem, FoodRestaurant } from '../../../shared/api'
import { Button, Card, Header, Icon, Screen, SectionTitle } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { addToCart, cartCount, cartTotal, FOOD, FOOD_SOFT, qtyOf, setQty, useCart } from '../../lib/food'
import { fmt } from '../../lib/format'
import { useHere } from '../../lib/places'
import { photoUri } from '../../lib/server'
import { km } from '../../lib/rides'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

/** A restaurant's menu: tap Add (dishes with extras open a small chooser), then View order. */
export default function Restaurant() {
  const t = useT()
  const f = t.food
  const { id } = useLocalSearchParams<{ id: string }>()
  const { fail } = useMoqoqo()
  const { here } = useHere()
  const cart = useCart()
  const [r, setR] = useState<FoodRestaurant | null>(null)
  const [choosing, setChoosing] = useState<string | null>(null)
  const [picked, setPicked] = useState<string[]>([])

  const lat = here?.lat.toFixed(3)
  const lng = here?.lng.toFixed(3)
  useEffect(() => {
    const qs = lat && lng ? `?lat=${lat}&lng=${lng}` : ''
    api<FoodRestaurant>(`/v1/food/restaurants/${id}${qs}`).then(setR).catch(fail)
  }, [id, lat, lng, fail])

  if (!r) return <Screen><Header title={f.title} /><ActivityIndicator color={FOOD} style={{ marginTop: 32 }} /></Screen>

  const add = (item: FoodItem, extras: FoodExtra[]) => {
    if (addToCart(r, item, extras)) { setChoosing(null); setPicked([]); return }
    Alert.alert(f.cart, f.otherRestaurant, [
      { text: f.cancel, style: 'cancel' },
      { text: f.startNew, onPress: () => { addToCart(r, item, extras, true); setChoosing(null); setPicked([]) } },
    ])
  }
  const onAdd = (item: FoodItem) => {
    if (item.extras.length) { setChoosing(choosing === item.id ? null : item.id); setPicked([]) } else add(item, [])
  }
  /** The minus button takes off the last line of that dish. */
  const onRemove = (item: FoodItem) => {
    const line = [...(cart?.lines ?? [])].reverse().find((l) => l.itemId === item.id)
    if (line) setQty(line.key, line.qty - 1)
  }

  const sections = [...r.menu.filter((c) => c.items.length), ...(r.other.length ? [{ id: 'other', name: f.other, items: r.other }] : [])]
  const n = cart?.restaurantId === r.id ? cartCount(cart) : 0
  return (
    <Screen style={{ gap: 12 }} footer={n ? (
      <View style={s.footer}>
        <Button label={f.viewCart(n, fmt(cartTotal(cart)))} onPress={() => router.push('/food/checkout')} style={{ marginTop: 0, backgroundColor: FOOD }} />
      </View>
    ) : undefined}>
      <Header title={r.name} />
      <Card style={{ gap: 6 }}>
        {r.photo ? <Image source={{ uri: photoUri(r.photo) }} style={s.cover} /> : null}
        <Text style={s.body}>{r.description}</Text>
        <Text style={s.small}>{r.address}</Text>
        <Text style={s.meta}>
          {[f.hours(r.openTime, r.closeTime), r.etaMinutes ? f.minutes(r.etaMinutes) : null, r.distanceKm != null ? f.kmAway(km(r.distanceKm)) : null,
            r.deliveryFee != null ? f.deliveryFee(fmt(r.deliveryFee)) : null, r.minOrder ? f.min(fmt(r.minOrder)) : null].filter(Boolean).join(' · ')}
        </Text>
        {!r.openNow ? <Text style={[s.badge, { color: colors.danger }]}>{f.closed}</Text> : r.delivers === false ? <Text style={[s.badge, { color: colors.danger }]}>{f.tooFar}</Text> : null}
      </Card>

      {sections.map((c) => (
        <View key={c.id} style={{ gap: 8 }}>
          <SectionTitle title={c.name} />
          {c.items.map((i) => {
            const q = cart?.restaurantId === r.id ? qtyOf(cart, i.id) : 0
            return (
              <Card key={i.id} style={[s.item, !i.available && { opacity: 0.5 }]}>
                <View style={s.itemRow}>
                  {i.photo ? <Image source={{ uri: photoUri(i.photo) }} style={s.thumb} /> : null}
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={s.itemName}>{i.name}</Text>
                    {i.description ? <Text style={s.small}>{i.description}</Text> : null}
                    <Text style={s.price}>{fmt(i.price)}</Text>
                  </View>
                  {!i.available ? <Text style={s.soldOut}>{f.soldOut}</Text> : q > 0 && !i.extras.length ? (
                    <View style={s.stepper}>
                      <Pressable accessibilityRole="button" accessibilityLabel="-" onPress={() => onRemove(i)} style={s.stepBtn}><Icon name="remove" size={18} color={FOOD} /></Pressable>
                      <Text style={s.qty}>{q}</Text>
                      <Pressable accessibilityRole="button" accessibilityLabel={f.add} onPress={() => onAdd(i)} style={[s.stepBtn, { backgroundColor: FOOD }]}><Icon name="add" size={18} color="#fff" /></Pressable>
                    </View>
                  ) : (
                    <Pressable accessibilityRole="button" onPress={() => onAdd(i)} style={s.addBtn}>
                      <Text style={s.addText}>{q ? `${f.add} (${q})` : f.add}</Text>
                    </Pressable>
                  )}
                </View>
                {choosing === i.id ? (
                  <View style={s.extras}>
                    <Text style={s.label}>{f.extras}</Text>
                    {i.extras.map((e) => {
                      const on = picked.includes(e.id)
                      return (
                        <Pressable key={e.id} accessibilityRole="checkbox" accessibilityState={{ checked: on }} style={s.extraRow}
                          onPress={() => setPicked((p) => (on ? p.filter((x) => x !== e.id) : [...p, e.id]))}>
                          <Icon name={on ? 'checkbox' : 'square-outline'} size={20} color={on ? FOOD : colors.muted} />
                          <Text style={[s.body, { flex: 1 }]}>{e.name}</Text>
                          <Text style={s.small}>+{fmt(e.price)}</Text>
                        </Pressable>
                      )
                    })}
                    <Button label={f.addToOrder(fmt(i.price + i.extras.filter((e) => picked.includes(e.id)).reduce((a, e) => a + e.price, 0)))}
                      onPress={() => add(i, i.extras.filter((e) => picked.includes(e.id)))} style={{ backgroundColor: FOOD }} />
                  </View>
                ) : null}
              </Card>
            )
          })}
        </View>
      ))}
    </Screen>
  )
}

const s = StyleSheet.create({
  footer: { paddingHorizontal: 16, paddingBottom: 20 },
  cover: { width: '100%', height: 140, borderRadius: radius.md },
  body: { fontSize: 14.5, color: colors.text },
  small: { fontSize: 13, color: colors.muted },
  meta: { fontSize: 12.5, color: colors.text },
  badge: { fontSize: 13, fontWeight: '700' },
  label: { fontSize: 13, fontWeight: '700', color: colors.muted },
  item: { gap: 8 },
  itemRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  thumb: { width: 56, height: 56, borderRadius: radius.sm },
  itemName: { fontSize: 15, fontWeight: '700', color: colors.text },
  price: { fontSize: 14, fontWeight: '800', color: colors.text, marginTop: 2 },
  soldOut: { fontSize: 13, fontWeight: '700', color: colors.muted },
  addBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: radius.pill, backgroundColor: FOOD_SOFT },
  addText: { color: FOOD, fontWeight: '800', fontSize: 13.5 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepBtn: { width: 32, height: 32, borderRadius: 16, borderWidth: 1.5, borderColor: FOOD, alignItems: 'center', justifyContent: 'center' },
  qty: { fontSize: 15, fontWeight: '800', color: colors.text, minWidth: 16, textAlign: 'center' },
  extras: { gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 8 },
  extraRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 },
})
