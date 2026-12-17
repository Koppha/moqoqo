import { CameraView, useCameraPermissions } from 'expo-camera'
import { router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { MoneyResult, PublicUser, School, SchoolsList } from '../../shared/api'
import { RecentPayees } from '../components/RecentPayees'
import { Avatar, Button, Card, Header, Icon, Screen } from '../components/ui'
import { useT } from '../i18n'
import { api, ApiFailure, errorCode } from '../lib/api'
import { fmt } from '../lib/format'
import { FORM_MAX } from '../lib/layout'
import { rememberPayee } from '../lib/recentPayees'
import { useDialogs } from '../state/Dialogs'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

/**
 * School fees: pick the school (from the portal's list, or type a school's merchant code when the portal allows), enter
 * the reference the school uses (student number…), the amount, and pay with the PIN. It's a merchant payment; the
 * reference travels in its note, so the school sees who the money is for. The school can also be picked by scanning
 * its EcoCash merchant QR (the sticker every merchant prints from My QR: moqoqo://pay?m=<code>).
 */

/** The merchant code in a scanned QR: moqoqo://pay?m=<code>, or a bare merchant code. */
function merchantCodeFromQr(data: string): string | null {
  const text = data.trim()
  const m = /^moqoqo:\/\/pay\?(?:.*&)?m=([^&]+)/.exec(text)
  const code = m ? decodeURIComponent(m[1]) : text
  return /^\d{3,10}$/.test(code) ? code : null
}
export default function SchoolFees() {
  const t = useT()
  const { state, settled, fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const [list, setList] = useState<SchoolsList | null>(null)
  const [query, setQuery] = useState('')
  const [school, setSchool] = useState<School | null>(null)
  const [code, setCode] = useState('')
  const [finding, setFinding] = useState(false)
  const [reference, setReference] = useState('')
  const [student, setStudent] = useState('')
  const [amount, setAmount] = useState('')
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [permission, requestPermission] = useCameraPermissions()
  const scanned = useRef(false)

  useEffect(() => {
    api<SchoolsList>('/v1/schools').then(setList, (e) => { setList({ schools: [], allowOtherMerchants: false }); fail(e) })
  }, [fail])

  const pick = (s: School, values?: { reference?: string; studentName?: string; amount?: number }) => {
    setSchool(s)
    setReference(values?.reference ?? '')
    setStudent(values?.studentName ?? '')
    setAmount(values?.amount ? String(values.amount) : '')
  }

  /** A school that isn't listed: its merchant code. */
  const findCode = async (typed = code) => {
    setFinding(true)
    try {
      const m = await api<PublicUser & { code: string }>(`/v1/merchants/${encodeURIComponent(typed.trim())}`)
      pick({ code: m.code, name: m.businessName ?? m.name, referenceLabel: t.school.reference, enabled: true })
    } catch (e) {
      if (e instanceof ApiFailure && e.code === 'NOT_FOUND') toast(t.school.notFound)
      else fail(e)
    } finally {
      setFinding(false)
    }
  }

  const openScanner = async () => {
    if (!permission?.granted && !(await requestPermission()).granted) return
    scanned.current = false
    setScanning(true)
  }

  /** A listed school opens straight away; another merchant only when the portal allows other schools. */
  const onScan = ({ data }: { data: string }) => {
    if (scanned.current) return
    const found = merchantCodeFromQr(data)
    if (!found) return toast(t.school.notSchoolQr)
    scanned.current = true
    setScanning(false)
    const known = list?.schools.find((x) => x.code === found)
    if (known) return pick(known)
    if (list?.allowOtherMerchants) return void findCode(found)
    toast(t.school.notListed)
  }

  const value = Math.round(Number(amount) * 100) / 100
  const pattern = school?.referencePattern ? new RegExp(school.referencePattern) : null
  const refOk = reference.trim().length > 0 && (!pattern || pattern.test(reference.trim()))
  const canPay = !!school && refOk && value > 0 && !busy

  const pay = async () => {
    if (!school || !canPay) return
    const pin = await askPin({ amount: value, label: `${t.school.title} · ${school.name}` })
    if (!pin) return
    setBusy(true)
    try {
      const studentName = student.trim() || undefined
      settled(await api<MoneyResult>('/v1/schools/pay', { body: { merchantCode: school.code, reference: reference.trim(), studentName, amount: value, pin } }))
      rememberPayee('school', {
        key: `${school.code}|${reference.trim().toUpperCase()}`,
        title: `${school.name} · ${reference.trim()}${studentName ? ` · ${studentName}` : ''}`,
        values: { code: school.code, reference: reference.trim(), ...(studentName ? { studentName } : {}) },
        amount: value,
      })
      toast(t.school.paid(fmt(value), school.name))
      router.back()
    } catch (e) {
      if (e instanceof ApiFailure && errorCode(e) === 'VALIDATION' && e.message) toast(e.message)
      else fail(e)
    } finally {
      setBusy(false)
    }
  }

  const shown = (list?.schools ?? []).filter((s) => `${s.name} ${s.town ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <Screen>
      <Header title={t.school.title} />
      <View style={s.column}>
        {!school ? (
          <>
            <Text style={s.intro}>{t.school.intro}</Text>
            {scanning ? (
              <>
                <View style={s.cameraBox}>
                  <CameraView style={StyleSheet.absoluteFill} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={onScan} />
                  <View style={s.frame} pointerEvents="none" />
                </View>
                <Text style={[s.hint, { textAlign: 'center', marginTop: 8 }]}>{t.school.scanHint}</Text>
                <Button label={t.school.closeScan} variant="ghost" onPress={() => setScanning(false)} style={{ marginTop: 6 }} />
              </>
            ) : (
              <Button label={t.school.scan} icon="qr-code-outline" variant="ghost" onPress={openScanner} style={{ marginTop: 10, marginBottom: 6 }} />
            )}
            <RecentPayees group="school" icon="school-outline" onPick={(p) => {
              const known = list?.schools.find((x) => x.code === p.values?.code)
              const target = known ?? { code: p.values?.code ?? '', name: p.title.split(' · ')[0], referenceLabel: t.school.reference, enabled: true }
              if (target.code) pick(target, { reference: p.values?.reference, studentName: p.values?.studentName, amount: p.amount })
            }} />
            {!list ? <ActivityIndicator color={colors.primary} style={{ marginTop: 30 }} /> : (
              <>
                {list.schools.length > 4 && (
                  <TextInput style={s.input} value={query} onChangeText={setQuery} placeholder={t.school.search} placeholderTextColor={colors.muted} accessibilityLabel={t.school.search} />
                )}
                {list.schools.length === 0 && <Text style={s.muted}>{t.school.noSchools}</Text>}
                {shown.map((x) => (
                  <Pressable key={x.code} accessibilityRole="button" onPress={() => pick(x)} style={({ pressed }) => [s.row, pressed && { opacity: 0.7 }]}>
                    <View style={s.icon}><Icon name="school" size={20} color={colors.primary} /></View>
                    <View style={{ flex: 1 }}>
                      <Text style={s.name}>{x.name}</Text>
                      <Text style={s.muted}>{[x.town, t.receive.merchantCode(x.code)].filter(Boolean).join(' · ')}</Text>
                    </View>
                    <Icon name="chevron-forward" size={18} color={colors.muted} />
                  </Pressable>
                ))}
                {list.allowOtherMerchants && (
                  <>
                    <Text style={s.label}>{t.school.otherCode}</Text>
                    <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                      <TextInput style={[s.input, { flex: 1, marginBottom: 0 }]} value={code} onChangeText={(v) => setCode(v.replace(/[^0-9A-Za-z-]/g, '').slice(0, 20))}
                        keyboardType="number-pad" placeholder={t.school.codePh} placeholderTextColor={colors.muted} accessibilityLabel={t.school.codePh}
                        onSubmitEditing={() => code.trim() && findCode()} />
                      <Button label={t.school.find} disabled={!code.trim() || finding} onPress={() => findCode()} style={s.findBtn} />
                    </View>
                  </>
                )}
              </>
            )}
          </>
        ) : (
          <>
            <Card style={s.school}>
              <Avatar name={school.name} icon="school" color={colors.primary} size={48} />
              <View style={{ flex: 1 }}>
                <Text style={s.name}>{school.name}</Text>
                <Text style={s.muted}>{t.receive.merchantCode(school.code)}</Text>
              </View>
              <Pressable accessibilityRole="button" onPress={() => setSchool(null)} hitSlop={8}><Text style={s.change}>{t.school.change}</Text></Pressable>
            </Card>

            <Text style={s.label}>{school.referenceLabel}</Text>
            <TextInput style={[s.input, reference.trim() && !refOk && s.bad]} value={reference} onChangeText={setReference} autoCapitalize="characters" autoCorrect={false} maxLength={40}
              placeholder={school.referenceLabel} placeholderTextColor={colors.muted} accessibilityLabel={school.referenceLabel} />
            {school.referenceHint ? <Text style={[s.hint, reference.trim() && !refOk && { color: colors.danger }]}>{school.referenceHint}</Text> : null}

            <Text style={s.label}>{t.school.studentName}</Text>
            <TextInput style={s.input} value={student} onChangeText={setStudent} maxLength={60} autoCapitalize="words" placeholder={t.school.studentPh}
              placeholderTextColor={colors.muted} accessibilityLabel={t.school.studentName} />

            <Text style={s.label}>{t.school.amount}</Text>
            <View style={s.amountBox}>
              <Text style={s.currency}>M</Text>
              <TextInput style={s.amountInput} value={amount} onChangeText={(v) => setAmount(v.replace(/[^\d.]/g, ''))} keyboardType="decimal-pad" maxLength={9}
                placeholder="0.00" placeholderTextColor={colors.muted} accessibilityLabel={t.school.amount} />
            </View>
            {value > 0 && state.balance < value ? <Text style={[s.hint, { color: colors.danger }]}>{t.school.notEnough(fmt(state.balance))}</Text> : null}

            <Button label={value > 0 ? t.school.pay(fmt(value)) : t.school.payLabel} icon="school" disabled={!canPay} onPress={pay} style={{ marginTop: 18 }} />
            <Text style={[s.hint, { textAlign: 'center', marginTop: 10 }]}>{t.school.receiptHint}</Text>
          </>
        )}
      </View>
    </Screen>
  )
}

const s = StyleSheet.create({
  column: { width: '100%', maxWidth: FORM_MAX, alignSelf: 'center' },
  intro: { fontSize: 14, color: colors.muted, marginBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: radius.md, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, marginBottom: 8 },
  icon: { width: 38, height: 38, borderRadius: 19, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  name: { fontSize: 15.5, fontWeight: '700', color: colors.text },
  muted: { fontSize: 13, color: colors.muted, marginTop: 2 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginBottom: 6, marginTop: 16 },
  input: { height: 52, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 14, fontSize: 16, color: colors.text, marginBottom: 8 },
  bad: { borderColor: colors.danger },
  hint: { fontSize: 12.5, color: colors.muted, marginTop: -2 },
  school: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  change: { color: colors.primary, fontWeight: '700', fontSize: 14 },
  // Same height as the code field beside it, so the two line up.
  findBtn: { height: 52, minHeight: 52, paddingVertical: 0, paddingHorizontal: 20, marginTop: 0 },
  cameraBox: { height: 300, borderRadius: radius.lg, overflow: 'hidden', backgroundColor: '#000', alignItems: 'center', justifyContent: 'center', marginTop: 10 },
  frame: { width: 200, height: 200, borderRadius: 24, borderWidth: 3, borderColor: '#fff' },
  amountBox: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, paddingHorizontal: 14 },
  currency: { fontSize: 22, fontWeight: '800', color: colors.muted, marginRight: 6 },
  amountInput: { flex: 1, fontSize: 22, fontWeight: '800', color: colors.text, paddingVertical: 12 },
})
