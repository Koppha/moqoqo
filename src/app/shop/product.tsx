import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import * as ImagePicker from 'expo-image-picker'
import { router, useLocalSearchParams } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native'
import type { MarketDeliveryPricing, MarketProduct, MarketProductBody, MarketProductKind, MarketShop, RidePlace } from '../../../shared/api'
import { LocationPicker } from '../../components/LocationPicker'
import { MARKET, ProductPhoto } from '../../components/Market'
import { Button, Card, Header, Screen } from '../../components/ui'
import { useT } from '../../i18n'
import { api } from '../../lib/api'
import { fmt } from '../../lib/format'
import { useLocalized } from '../../lib/services'
import { useMoqoqo } from '../../state/useMoqoqo'
import { colors, radius } from '../../theme'

const EMPTY: MarketProductBody = { categoryId: '', kind: 'physical', title: '', description: '', price: 0, stock: null, pickup: true, delivery: false, deliveryFee: 0, pickupAddress: '', active: true }

/** Add or edit an item: details, how buyers get it, a photo, and (vouchers) the codes to sell. */
export default function ShopProduct() {
  const { id } = useLocalSearchParams<{ id?: string }>()
  const t = useT()
  const sh = t.shop
  const loc = useLocalized()
  const { fail, toast } = useMoqoqo()
  const [shop, setShop] = useState<MarketShop | null>(null)
  const [saved, setSaved] = useState<MarketProduct | null>(null)
  const [v, setV] = useState<MarketProductBody>(EMPTY)
  const [price, setPrice] = useState('')
  const [stock, setStock] = useState('')
  const [fee, setFee] = useState('')
  const [perKm, setPerKm] = useState('')
  const [maxKm, setMaxKm] = useState('')
  const [shopAt, setShopAt] = useState<RidePlace | null>(null)
  const [codes, setCodes] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<MarketShop>('/v1/market/mine').then((s) => {
      setShop(s)
      const p = id ? s.products.find((x) => x.id === id) : undefined
      if (p) {
        setSaved(p)
        setV({ categoryId: p.categoryId, kind: p.kind, title: p.title, description: p.description, price: p.price, stock: p.stock, pickup: p.pickup, delivery: p.delivery, deliveryFee: p.deliveryFee, pickupAddress: p.pickupAddress ?? '', active: p.status === 'active' })
        setPrice(String(p.price))
        setStock(p.kind === 'digital' || p.stock == null ? '' : String(p.stock))
        setFee(p.deliveryFee ? String(p.deliveryFee) : '')
        setV((x) => ({ ...x, deliveryPricing: p.deliveryPricing }))
        setPerKm(p.deliveryPerKm != null ? String(p.deliveryPerKm) : '')
        setMaxKm(p.deliveryMaxKm != null ? String(p.deliveryMaxKm) : '')
      } else setV((x) => ({ ...x, categoryId: s.categories[0]?.id ?? '' }))
      // The shop's pin: this item's, or (new item) the one set on another item.
      const at = p?.shopAt ?? s.products.find((x) => x.shopAt)?.shopAt
      if (at) setShopAt({ ...at, name: sh.shopAt })
    }).catch(fail)
  }, [id, fail, sh.shopAt])

  if (!shop) return <Screen><Header title={id ? sh.edit : sh.newItem} /><ActivityIndicator color={MARKET} style={{ marginTop: 32 }} /></Screen>
  const num = (x: string) => Number(x.replace(',', '.'))
  const digital = v.kind === 'digital'
  const pricing: MarketDeliveryPricing = v.deliveryPricing ?? 'fixed'
  const byDistance = v.delivery && pricing === 'distance'
  const distanceReady = !byDistance || (!!shopAt && num(perKm) >= 0 && perKm.trim() !== '' && num(maxKm) >= 1)

  const save = async () => {
    setBusy(true)
    try {
      const body: MarketProductBody = { ...v, price: num(price), stock: digital || !stock.trim() ? null : Math.floor(num(stock)), deliveryFee: fee ? num(fee) : 0, pickupAddress: v.pickupAddress?.trim() || undefined,
        deliveryPricing: pricing, deliveryPerKm: byDistance ? num(perKm) : undefined, deliveryMaxKm: byDistance ? num(maxKm) : undefined,
        shopAt: shopAt ? { lat: shopAt.lat, lng: shopAt.lng } : null }
      const p = saved
        ? await api<MarketProduct>(`/v1/market/products/${saved.id}`, { method: 'PUT', body })
        : await api<MarketProduct>('/v1/market/products', { body })
      setSaved(p)
      toast(sh.saved)
      if (!saved && !digital) router.back()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const photo = async () => {
    if (!saved) return
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync()
    if (!perm.granted) return
    const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 1, exif: false })
    const a = r.canceled ? undefined : r.assets[0]
    if (!a) return
    setBusy(true)
    try {
      const side = Math.min(a.width, a.height)
      const ctx = ImageManipulator.manipulate(a.uri)
      ctx.crop({ originX: Math.floor((a.width - side) / 2), originY: Math.floor((a.height - side) / 2), width: side, height: side })
      ctx.resize({ width: 800, height: 800 })
      const out = await (await ctx.renderAsync()).saveAsync({ format: SaveFormat.JPEG, compress: 0.8, base64: true })
      setSaved(await api<MarketProduct>(`/v1/market/products/${saved.id}/photo`, { method: 'PUT', body: { contentType: 'image/jpeg', base64: out.base64 } }))
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  const addCodes = async () => {
    if (!saved) return
    setBusy(true)
    try {
      setSaved(await api<MarketProduct>(`/v1/market/products/${saved.id}/codes`, { body: { codes: codes.split(/\r?\n/).map((c) => c.trim()).filter(Boolean) } }))
      setCodes('')
      toast(sh.codesAdded)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Screen style={{ gap: 12 }}>
      <Header title={saved ? sh.edit : sh.newItem} />
      {saved && (
        <Pressable accessibilityRole="button" accessibilityLabel={saved.photo ? sh.changePhoto : sh.photo} onPress={photo} style={{ alignItems: 'center', gap: 6 }}>
          <ProductPhoto photo={saved.photo} kind={saved.kind} style={s.photo} />
          <Text style={s.link}>{saved.photo ? sh.changePhoto : sh.photo}</Text>
        </Pressable>
      )}
      <Card style={{ gap: 10 }}>
        <Text style={s.label}>{sh.kind}</Text>
        <View style={s.chips}>
          {(['physical', 'digital', 'service'] as MarketProductKind[]).map((k) => <Chip key={k} on={v.kind === k} label={sh.kinds[k]} onPress={() => setV({ ...v, kind: k })} />)}
        </View>
        <Text style={s.label}>{sh.category}</Text>
        <View style={s.chips}>
          {shop.categories.map((c) => <Chip key={c.id} on={v.categoryId === c.id} label={loc(c.name)} onPress={() => setV({ ...v, categoryId: c.id })} />)}
        </View>
        <Text style={s.label}>{sh.name}</Text>
        <TextInput style={s.input} value={v.title} onChangeText={(title) => setV({ ...v, title })} maxLength={80} accessibilityLabel={sh.name} />
        <Text style={s.label}>{sh.description}</Text>
        <TextInput style={[s.input, s.multi]} value={v.description} onChangeText={(description) => setV({ ...v, description })} multiline maxLength={1500} accessibilityLabel={sh.description} />
        <Text style={s.label}>{sh.price}</Text>
        <TextInput style={s.input} value={price} onChangeText={(x) => setPrice(x.replace(/[^0-9.,]/g, ''))} keyboardType="decimal-pad" accessibilityLabel={sh.price} />
        {!digital && (
          <>
            <Text style={s.label}>{sh.stock}</Text>
            <TextInput style={s.input} value={stock} onChangeText={(x) => setStock(x.replace(/\D/g, ''))} keyboardType="number-pad" accessibilityLabel={sh.stock} />
          </>
        )}
      </Card>

      {!digital && (
        <Card style={{ gap: 10 }}>
          <Toggle label={sh.pickup} value={v.pickup} onChange={(pickup) => setV({ ...v, pickup })} />
          {v.pickup && <TextInput style={s.input} value={v.pickupAddress} onChangeText={(pickupAddress) => setV({ ...v, pickupAddress })} placeholder={sh.pickupAddress} placeholderTextColor={colors.muted} accessibilityLabel={sh.pickupAddress} maxLength={200} />}
          <Toggle label={sh.delivery} value={v.delivery} onChange={(delivery) => setV({ ...v, delivery })} />
          {v.delivery && (
            <>
              <Text style={s.label}>{sh.deliveryPricing}</Text>
              <View style={s.chips}>
                {(['fixed', 'distance'] as MarketDeliveryPricing[]).map((k) => (
                  <Chip key={k} on={pricing === k} label={k === 'fixed' ? sh.pricingFixed : sh.pricingDistance} onPress={() => setV({ ...v, deliveryPricing: k })} />
                ))}
              </View>
              <TextInput style={s.input} value={fee} onChangeText={(x) => setFee(x.replace(/[^0-9.,]/g, ''))} keyboardType="decimal-pad" placeholder={byDistance ? sh.baseFee : sh.deliveryFee} placeholderTextColor={colors.muted} accessibilityLabel={byDistance ? sh.baseFee : sh.deliveryFee} />
              {byDistance && (
                <>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <TextInput style={[s.input, { flex: 1 }]} value={perKm} onChangeText={(x) => setPerKm(x.replace(/[^0-9.,]/g, ''))} keyboardType="decimal-pad" placeholder={sh.perKm} placeholderTextColor={colors.muted} accessibilityLabel={sh.perKm} />
                    <TextInput style={[s.input, { flex: 1 }]} value={maxKm} onChangeText={(x) => setMaxKm(x.replace(/[^0-9.,]/g, ''))} keyboardType="decimal-pad" placeholder={sh.maxKm} placeholderTextColor={colors.muted} accessibilityLabel={sh.maxKm} />
                  </View>
                  {perKm.trim() ? <Text style={s.muted}>{sh.feeExample('5', fmt((fee ? num(fee) : 0) + 5 * num(perKm)))}</Text> : null}
                  <Text style={s.label}>{sh.shopAt}</Text>
                  <Text style={s.muted}>{sh.shopAtHint}</Text>
                  <LocationPicker value={shopAt} onChange={(x) => setShopAt({ ...x, name: x.name || sh.shopAt })} color={MARKET} kind="pickup" />
                  {!shopAt ? <Text style={s.warn}>{sh.shopNeeded}</Text> : null}
                </>
              )}
            </>
          )}
        </Card>
      )}

      <Card><Toggle label={sh.show} value={v.active} onChange={(active) => setV({ ...v, active })} /></Card>
      <Button label={sh.save} onPress={save} disabled={busy || !v.title.trim() || !(num(price) > 0) || !v.categoryId || !distanceReady} style={{ backgroundColor: MARKET, marginTop: 0 }} />

      {saved && digital && (
        <Card style={{ gap: 8 }}>
          <Text style={s.label}>{sh.codes} · {sh.codesLeft(saved.stock ?? 0)}</Text>
          <Text style={s.muted}>{sh.codesHint}</Text>
          <TextInput style={[s.input, s.multi]} value={codes} onChangeText={setCodes} multiline autoCapitalize="characters" autoCorrect={false} accessibilityLabel={sh.codes} />
          <Button label={sh.addCodes} variant="ghost" onPress={addCodes} disabled={busy || !codes.trim()} style={{ marginTop: 0 }} />
        </Card>
      )}
    </Screen>
  )
}

function Chip({ on, label, onPress }: { on: boolean; label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ selected: on }} onPress={onPress} style={[s.chip, on && s.chipOn]}>
      <Text style={[s.chipText, on && { color: '#fff' }]}>{label}</Text>
    </Pressable>
  )
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (b: boolean) => void }) {
  return (
    <View style={s.toggle}>
      <Text style={s.body}>{label}</Text>
      <Switch value={value} onValueChange={onChange} trackColor={{ true: MARKET }} accessibilityLabel={label} />
    </View>
  )
}

const s = StyleSheet.create({
  photo: { width: 160, height: 160, borderRadius: radius.lg },
  link: { color: MARKET, fontWeight: '700' },
  label: { color: colors.text, fontSize: 14, fontWeight: '700' },
  body: { color: colors.text, fontSize: 15, flex: 1 },
  muted: { color: colors.muted, fontSize: 13 },
  warn: { color: colors.danger, fontSize: 13, fontWeight: '700' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 12, height: 36, borderRadius: radius.pill, borderWidth: 1, borderColor: '#FBCFE8', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface },
  chipOn: { backgroundColor: MARKET, borderColor: MARKET },
  chipText: { color: colors.text, fontWeight: '600' },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface, paddingHorizontal: 12, height: 48, fontSize: 16, color: colors.text },
  multi: { height: 96, textAlignVertical: 'top', paddingTop: 10 },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 12 },
})
