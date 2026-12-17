import { useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, TextInput, View } from 'react-native'
import { localNumber, type PublicUser, type ServiceResult } from '../../shared/api'
import { Avatar, Button, Card, Header, Screen } from '../components/ui'
import { useT } from '../i18n'
import { api, ApiFailure } from '../lib/api'
import { maskMsisdn } from '../lib/format'
import { FORM_MAX } from '../lib/layout'
import { useLocalized, useServices } from '../lib/services'
import { colors, radius } from '../theme'
import { ServiceForm } from './service/[id]'

const VALID = /^[56]\d{7}$/

/**
 * EcoCash Business › Upgrade: an agent captures a customer's KYC update for them. Find the customer by number, then
 * fill in the same Update KYC form customers see (ID type and number, ID and selfie photos taken here). The agent's
 * PIN sends it; EcoCash staff check it in the portal and the customer's wallet moves to tier 2.
 */
export default function BusinessUpgrade() {
  const t = useT()
  const L = useLocalized()
  const { services } = useServices()
  const kyc = services.find((s) => s.code === 'KYC')
  const [number, setNumber] = useState('')
  const [customer, setCustomer] = useState<PublicUser | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const msisdn = '+266' + number

  const find = async () => {
    setError(null)
    setBusy(true)
    try {
      setCustomer(await api<PublicUser>(`/v1/users/lookup?msisdn=${encodeURIComponent(msisdn)}`))
    } catch (e) {
      setError(t.errors[e instanceof ApiFailure ? e.code : 'UNKNOWN'])
    }
    setBusy(false)
  }

  if (customer && kyc) {
    return (
      <ServiceForm key={customer.id} def={kyc} title={`${t.biz.upgrade} · ${customer.name}`} startEmpty
        intro={(
          <Card style={s.customer}>
            <Avatar name={customer.name} size={44} photo={customer.photo} />
            <View style={{ flex: 1 }}>
              <Text style={s.name}>{customer.name}</Text>
              <Text style={s.muted}>{maskMsisdn(customer.msisdn)}</Text>
              <Text style={[s.muted, { marginTop: 6 }]}>{t.biz.upgradeHint(customer.name.split(' ')[0])}</Text>
            </View>
          </Card>
        )}
        submit={(values, pin, clientId) => api<ServiceResult>('/v1/agent/upgrade', { body: { customerMsisdn: msisdn, values, pin, clientId } })} />
    )
  }

  return (
    <Screen>
      <Header title={t.biz.upgradeTitle} />
      <View style={s.form}>
        {kyc ? <Text style={s.muted}>{L(kyc.description)}</Text> : null}
        <Text style={s.label}>{t.biz.customerNumber}</Text>
        <View style={s.field}>
          <Text style={s.prefix}>+266</Text>
          <TextInput style={s.input} value={number} keyboardType="number-pad" maxLength={20} placeholder="6200 0021" placeholderTextColor={colors.muted}
            accessibilityLabel={t.biz.customerNumber} autoFocus onChangeText={(v) => { setNumber(localNumber(v)); setError(null) }}
            onSubmitEditing={() => VALID.test(number) && find()} />
        </View>
        <Button label={t.biz.find} icon="search" disabled={!VALID.test(number) || busy || !kyc} onPress={find} style={{ marginTop: 16 }} />
        {busy && <ActivityIndicator color={colors.primary} style={{ marginTop: 16 }} />}
        {error && <Text style={s.error} accessibilityLiveRegion="polite">{error}</Text>}
      </View>
    </Screen>
  )
}

const s = StyleSheet.create({
  form: { width: '100%', maxWidth: FORM_MAX, alignSelf: 'center', paddingTop: 8 },
  label: { fontSize: 13, fontWeight: '600', color: colors.muted, marginBottom: 8, marginTop: 18 },
  field: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.border, paddingHorizontal: 16, height: 56 },
  prefix: { fontSize: 17, fontWeight: '600', color: colors.text, marginRight: 10 },
  input: { flex: 1, fontSize: 18, fontWeight: '600', color: colors.text },
  error: { color: colors.danger, fontSize: 13.5, marginTop: 12 },
  customer: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 14, marginBottom: 16 },
  name: { fontSize: 15.5, fontWeight: '700', color: colors.text },
  muted: { fontSize: 13, color: colors.muted, marginTop: 2 },
})
