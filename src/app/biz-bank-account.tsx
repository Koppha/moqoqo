import { useEffect, useState } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { Bank, BankAccount, BankAccountName } from '../../shared/api'
import { Button, Card, Header, Icon, ListRow, Screen, SectionTitle } from '../components/ui'
import { useT } from '../i18n'
import { api, ApiFailure } from '../lib/api'
import { FORM_MAX } from '../lib/layout'
import { useDialogs } from '../state/Dialogs'
import { useMoqoqo } from '../state/useMoqoqo'
import { colors, radius } from '../theme'

/**
 * Add a bank account (EcoCash Business, also works for anyone): pick the bank, type the account number, the bank
 * confirms the holder's name, and the PIN saves it. Saved accounts are then ready in Transfer to bank.
 */
export default function AddBankAccount() {
  const t = useT()
  const { fail, toast } = useMoqoqo()
  const { askPin } = useDialogs()
  const [banks, setBanks] = useState<Bank[]>([])
  const [saved, setSaved] = useState<BankAccount[] | null>(null)
  const [bank, setBank] = useState<Bank | null>(null)
  const [account, setAccount] = useState('')
  const [found, setFound] = useState<BankAccountName | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api<Bank[]>('/v1/banks').then((b) => { setBanks(b); setBank(b[0] ?? null) }, fail)
    api<BankAccount[]>('/v1/bank-accounts').then(setSaved, () => setSaved([]))
  }, [fail])

  const check = async () => {
    if (!bank) return
    setBusy(true)
    setError(null)
    try {
      setFound(await api<BankAccountName>(`/v1/banks/lookup?bank=${bank.code}&account=${encodeURIComponent(account.trim())}`))
    } catch (e) {
      setError(e instanceof ApiFailure && e.message ? e.message : t.errors.UNKNOWN)
    }
    setBusy(false)
  }

  const save = async () => {
    if (!bank || !found) return
    const pin = await askPin({ label: t.biz.addBank })
    if (!pin) return
    setBusy(true)
    try {
      const a = await api<BankAccount>('/v1/bank-accounts', { body: { bankCode: bank.code, accountNumber: found.accountNumber, pin } })
      setSaved((list) => [a, ...(list ?? []).filter((x) => x.id !== a.id)])
      toast(t.biz.accountSaved(a.accountName))
      setAccount('')
      setFound(null)
    } catch (e) {
      fail(e)
    }
    setBusy(false)
  }

  return (
    <Screen>
      <Header title={t.biz.addBank} />
      <View style={s.form}>
        <Text style={s.muted}>{t.biz.addBankHint}</Text>
        <Text style={s.label}>{t.biz.bank}</Text>
        <View style={s.banks}>
          {banks.map((b) => {
            const on = b.code === bank?.code
            return (
              <Pressable key={b.code} accessibilityRole="radio" accessibilityState={{ checked: on }} onPress={() => { setBank(b); setFound(null) }} style={[s.bank, on && s.bankOn]}>
                <Text style={[s.bankText, on && { color: '#fff' }]}>{b.name}</Text>
              </Pressable>
            )
          })}
        </View>
        <Text style={s.label}>{t.biz.accountNumber}</Text>
        <TextInput style={s.input} value={account} onChangeText={(v) => { setAccount(v.replace(/\D/g, '').slice(0, bank?.accountLength ?? 20)); setFound(null); setError(null) }}
          keyboardType="number-pad" placeholder={bank ? '0'.repeat(bank.accountLength) : ''} placeholderTextColor={colors.muted} accessibilityLabel={t.biz.accountNumber} />
        {error && <Text style={s.error}>{error}</Text>}
        {found ? (
          <Card style={s.found}>
            <Icon name="checkmark-circle" size={22} color={colors.success} />
            <View style={{ flex: 1 }}>
              <Text style={s.muted}>{t.biz.holder}</Text>
              <Text style={s.name}>{found.accountName}</Text>
            </View>
          </Card>
        ) : null}
        {found
          ? <Button label={t.biz.saveAccount} icon="lock-closed" disabled={busy} onPress={save} style={{ marginTop: 16 }} />
          : <Button label={t.biz.checkAccount} icon="search" disabled={!bank || account.length !== bank.accountLength || busy} onPress={check} style={{ marginTop: 16 }} />}
        {busy && <ActivityIndicator color={colors.primary} style={{ marginTop: 12 }} />}

        {saved && saved.length > 0 && (
          <>
            <SectionTitle title={t.biz.savedAccounts} />
            <Card style={{ paddingVertical: 4 }}>
              {saved.map((a, i) => (
                <ListRow key={a.id} last={i === saved.length - 1} left={<Icon name="business" size={22} color={colors.primary} />}
                  title={a.accountName} subtitle={`${a.bankName} · ••${a.accountNumber.slice(-4)}`} />
              ))}
            </Card>
          </>
        )}
      </View>
    </Screen>
  )
}

const s = StyleSheet.create({
  form: { width: '100%', maxWidth: FORM_MAX, alignSelf: 'center', paddingTop: 8 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginBottom: 8, marginTop: 18 },
  muted: { fontSize: 13, color: colors.muted },
  banks: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  bank: { paddingHorizontal: 14, paddingVertical: 9, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  bankOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  bankText: { fontSize: 14, fontWeight: '600', color: colors.text },
  input: { height: 56, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 16, fontSize: 18, fontWeight: '600', color: colors.text, letterSpacing: 1 },
  error: { color: colors.danger, fontSize: 13.5, marginTop: 10 },
  found: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 14, padding: 14 },
  name: { fontSize: 16, fontWeight: '700', color: colors.text, marginTop: 2 },
})
