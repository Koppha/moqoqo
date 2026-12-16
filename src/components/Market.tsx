import { Image, Text, View } from 'react-native'
import type { MarketOrderStatus, MarketProduct } from '../../shared/api'
import { useT } from '../i18n'
import { apiUrl } from '../lib/server'
import { colors, radius } from '../theme'
import { Icon } from './ui'

/** The marketplace colour. */
export const MARKET = '#DB2777'

/** A product's photo, or an icon for its kind. */
export function ProductPhoto({ photo, kind, style }: { photo?: string; kind: MarketProduct['kind']; style: object }) {
  if (photo) return <Image source={{ uri: apiUrl() + photo }} style={style} resizeMode="cover" accessibilityIgnoresInvertColors />
  return (
    <View style={[style, { backgroundColor: '#FCE7F3', alignItems: 'center', justifyContent: 'center' }]}>
      <Icon name={kind === 'digital' ? 'ticket' : kind === 'service' ? 'construct' : 'bag-handle'} size={34} color={MARKET} />
    </View>
  )
}

const TONE: Record<MarketOrderStatus, [string, string]> = {
  paid: ['#DBEAFE', '#1D4ED8'], ready: ['#FEF3C7', '#B45309'], sent: ['#FEF3C7', '#B45309'],
  completed: [colors.successSoft, colors.success], cancelled: ['#F1F5F9', '#64748B'], disputed: ['#FEE2E2', '#B91C1C'],
}

export function OrderStatus({ status, toDo }: { status: MarketOrderStatus; toDo?: boolean }) {
  const m = useT().market
  const [bg, fg] = toDo ? [MARKET, '#fff'] : TONE[status]
  return <Text style={{ backgroundColor: bg, color: fg, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 2, fontSize: 12, fontWeight: '700', overflow: 'hidden' }}>{toDo ? m.toDo : m.status[status]}</Text>
}
