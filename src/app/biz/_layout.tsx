import { AppTabs } from '../../components/AppTabs'
import { useT } from '../../i18n'
import { useAppShortcuts } from '../../lib/shortcuts'
import { useAuth } from '../../state/Auth'

/** EcoCash Business (agents and merchants): Home, My QR, History, Chats, Me. */
export default function BusinessTabs() {
  const t = useT()
  useAppShortcuts(useAuth().session?.user.role)
  return (
    <AppTabs items={[
      { name: 'index', href: '/biz', icon: 'home', label: t.tabs.home },
      { name: 'qr', href: '/biz/qr', icon: 'qr-code', label: t.biz.tabQr },
      { name: 'history', href: '/biz/history', icon: 'receipt', label: t.biz.tabHistory },
      { name: 'chats', href: '/biz/chats', icon: 'chatbubbles', label: t.tabs.chats },
      { name: 'me', href: '/biz/me', icon: 'person', label: t.tabs.me },
    ]} />
  )
}
