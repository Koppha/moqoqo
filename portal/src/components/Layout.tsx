import { useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router'
import { ADMIN_ROLE_LABEL, type AdminRole } from '../../../shared/api'
import { useAuth } from '../auth'
import { MASERU_LABEL } from '../time'
import { Icon, type IconName } from './Icon'
import { TitleSlot } from './ui'
import ecocashLogo from '../assets/ecocash-logo.png'

/** roles: who sees it (default: admins and support). EcoSure staff see EcoSure only. */
type NavItem = { to: string; label: string; icon: IconName; roles?: AdminRole[] }
/** The menu in sections that open and close (like the operator portals staff already use). */
const GROUPS: { key: string; label: string; items: NavItem[] }[] = [
  { key: 'overview', label: 'Overview', items: [
    { to: '/', label: 'Dashboard', icon: 'dashboard' },
    { to: '/analytics', label: 'Analytics', icon: 'bars' },
    { to: '/performance', label: 'Performance', icon: 'trend' },
    { to: '/app-analytics', label: 'App analytics', icon: 'bars' },
  ] },
  { key: 'customers', label: 'Customers & money', items: [
    { to: '/users', label: 'Users', icon: 'users' },
    { to: '/transactions', label: 'Transactions', icon: 'swap' },
    { to: '/stop-orders', label: 'Stop orders', icon: 'swap' },
    { to: '/school-fees', label: 'School fees', icon: 'users' },
    { to: '/remittance', label: 'Remittance', icon: 'send' },
    { to: '/split-bill', label: 'Split bill', icon: 'users' },
  ] },
  { key: 'products', label: 'Products', items: [
    { to: '/services', label: 'Services', icon: 'grid' },
    { to: '/bundles', label: 'Bundles', icon: 'bars' },
    { to: '/micro-loans', label: 'Micro loans', icon: 'coin' },
    { to: '/rewards', label: 'Rewards', icon: 'star' },
    { to: '/marketplace', label: 'Marketplace', icon: 'grid' },
    { to: '/tickets', label: 'Events & tickets', icon: 'calendar' },
    { to: '/travel-esim', label: 'Travel eSIM', icon: 'send' },
    { to: '/rides', label: 'Rides', icon: 'pin' },
    { to: '/food', label: 'Food delivery', icon: 'store' },
    { to: '/stays', label: 'Hotels & stays', icon: 'store' },
    { to: '/ecosure', label: 'EcoSure', icon: 'shield', roles: ['admin', 'support', 'ecosure'] },
    { to: '/societies', label: 'Society (Mekhatlo)', icon: 'users' },
    { to: '/donate', label: 'Donate', icon: 'users' },
  ] },
  { key: 'content', label: 'App content', items: [
    { to: '/home-offers', label: 'Home & offers', icon: 'dashboard' },
    { to: '/adverts', label: 'Adverts', icon: 'image' },
    { to: '/notifications', label: 'Notifications', icon: 'bell' },
    { to: '/places', label: 'Places (Find us)', icon: 'pin' },
    { to: '/branding', label: 'Branding', icon: 'image' },
    { to: '/ussd', label: 'USSD fallback', icon: 'settings' },
  ] },
  { key: 'risk', label: 'Risk & compliance', items: [
    { to: '/risk', label: 'Risk', icon: 'alert' },
    { to: '/cases', label: 'Cases (financial crime)', icon: 'file' },
    { to: '/sign-ins', label: 'Sign-in monitoring', icon: 'shield' },
    { to: '/ai-governance', label: 'AI governance', icon: 'shield' },
    { to: '/float', label: 'Float Optimizer', icon: 'trend' },
    { to: '/app-migration', label: 'USSD to App migration', icon: 'trend' },
    { to: '/audit', label: 'Audit log', icon: 'audit' },
  ] },
  { key: 'support', label: 'Support', items: [
    { to: '/support', label: 'Help & support', icon: 'help' },
    { to: '/feedback', label: 'Feedback', icon: 'star' },
  ] },
  { key: 'system', label: 'System', items: [
    { to: '/maintenance', label: 'Maintenance', icon: 'wrench' },
    { to: '/settings', label: 'App settings', icon: 'settings' },
    { to: '/staff', label: 'Staff accounts', icon: 'users', roles: ['admin'] },
  ] },
]
const NAV = GROUPS.flatMap((g) => g.items.map((item) => ({ ...item, group: g.label })))
const OPEN_KEY = 'portal.nav.open'
const readOpen = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '["overview"]') as string[]
  } catch {
    return ['overview']
  }
}

/** "Kopano Hatasi" → "KH". */
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w.at(0)?.toUpperCase() ?? '').join('') || '?'

/** The sidebar item the page belongs to: /users/42 → Users. */
const section = (path: string) => NAV.find((n) => (n.to === '/' ? path === '/' : path === n.to || path.startsWith(`${n.to}/`)))

export function Layout() {
  const { admin, logout } = useAuth()
  const { pathname } = useLocation()
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null)
  const current = section(pathname)
  const role = admin?.role ?? 'support'
  const allowed = (n: NavItem) => (n.roles ?? ['admin', 'support']).includes(role)
  const groups = GROUPS.map((g) => ({ ...g, items: g.items.filter(allowed) })).filter((g) => g.items.length > 0)
  const [open, setOpen] = useState<string[]>(readOpen)
  const currentGroup = groups.find((g) => g.items.some((n) => n.to === current?.to))?.key
  // The section of the page you are on is always open.
  useEffect(() => {
    if (currentGroup) setOpen((o) => (o.includes(currentGroup) ? o : [...o, currentGroup]))
  }, [currentGroup])
  useEffect(() => {
    localStorage.setItem(OPEN_KEY, JSON.stringify(open))
  }, [open])
  const toggle = (key: string) => setOpen((o) => (o.includes(key) ? o.filter((k) => k !== key) : [...o, key]))
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar">
        {role === 'ecosure' ? (
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              E
            </span>
            <span>
              <span className="brand-name">EcoSure</span>
              <span className="brand-sub">Staff portal</span>
            </span>
          </div>
        ) : (
          <div className="brand brand-logo">
            <img src={ecocashLogo} alt="EcoCash" className="brand-logo-img" />
            <span className="brand-sub">Super App · Staff portal</span>
          </div>
        )}
        <nav aria-label="Main">
          {groups.length === 1 ? (
            <ul className="nav">
              {groups[0].items.map((n) => <NavItemLink key={n.to} item={n} />)}
            </ul>
          ) : (
            <ul className="nav nav-groups">
              {groups.map((g) => {
                const isOpen = open.includes(g.key)
                return (
                  <li key={g.key} className={`nav-group${isOpen ? ' open' : ''}${g.key === currentGroup ? ' current' : ''}`}>
                    <button type="button" className="nav-group-head" aria-expanded={isOpen} onClick={() => toggle(g.key)}>
                      <span>{g.label}</span>
                      <Icon name="chevronDown" size={16} />
                    </button>
                    <ul className="nav nav-group-items">
                      {g.items.map((n) => <NavItemLink key={n.to} item={n} />)}
                    </ul>
                  </li>
                )
              })}
            </ul>
          )}
        </nav>
        <div className="sidebar-foot">
          <div className="operator">
            <span className="operator-dot" aria-hidden="true" />
            <span>
              <span className="operator-name">Econet Telecom Lesotho</span>
              <span className="operator-sub">Connecting Basotho</span>
            </span>
          </div>
          <p className="tz-note">Times are {MASERU_LABEL}</p>
        </div>
      </aside>
      <main id="main" className="main" tabIndex={-1}>
        <div className="topbar">
          {current && (
            <span className="topbar-icon" aria-hidden="true">
              <Icon name={current.icon} size={22} />
            </span>
          )}
          <div className="topbar-main">
            {current && (
              <nav aria-label="Breadcrumb" className="topbar-crumbs">
                <span>{current.group}</span>
                <Icon name="chevronRight" size={14} />
                <strong>{current.label}</strong>
              </nav>
            )}
            <div className="topbar-title" ref={setTitleSlot} data-label={current?.label ?? ''} />
          </div>
          {admin && (
            <>
              {role !== 'ecosure' && (
                <Link to="/notifications" className="topbar-bell" aria-label="Notifications" title="Notifications">
                  <Icon name="bell" size={20} />
                </Link>
              )}
              {/* Who is signed in, their role, and sign-out. */}
              <details className="user-menu">
                <summary>
                  <span className="avatar" aria-hidden="true">{initials(admin.name)}</span>
                  <span className="user-name">{admin.name}</span>
                  <Icon name="chevronDown" size={16} />
                </summary>
                <div className="user-menu-panel">
                  <span className="who-email">{admin.email}</span>
                  <span className={`chip chip-role-${admin.role}`}>{ADMIN_ROLE_LABEL[admin.role]}</span>
                  <button type="button" className="btn btn-ghost btn-sm signout" onClick={logout}>
                    <Icon name="logout" size={16} />
                    Sign out
                  </button>
                </div>
              </details>
            </>
          )}
        </div>
        <div className="content">
          <TitleSlot.Provider value={titleSlot}>
            <Outlet />
          </TitleSlot.Provider>
        </div>
      </main>
    </div>
  )
}

function NavItemLink({ item }: { item: NavItem }) {
  return (
    <li>
      <NavLink to={item.to} end={item.to === '/'} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
        <Icon name={item.icon} size={18} />
        <span>{item.label}</span>
      </NavLink>
    </li>
  )
}
