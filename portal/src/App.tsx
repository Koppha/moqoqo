import { Navigate, Route, Routes, useLocation } from 'react-router'
import type { ReactNode } from 'react'
import { useAuth } from './auth'
import { Layout } from './components/Layout'
import { AuditPage } from './pages/Audit'
import { DashboardPage } from './pages/Dashboard'
import { EcoSurePage } from './pages/EcoSure'
import { NotificationsPage } from './pages/Notifications'
import { ServicesPage } from './pages/Services'
import { BrandingPage } from './pages/Branding'
import { HomeOffersPage } from './pages/HomeOffers'
import { AdvertsPage } from './pages/Adverts'
import { PlacesPage } from './pages/Places'
import { FeedbackPage } from './pages/Feedback'
import { SupportPage } from './pages/Support'
import { AnalyticsPage } from './pages/Analytics'
import { PerformancePage } from './pages/Performance'
import { AppAnalyticsPage } from './pages/AppAnalytics'
import { StaffPage } from './pages/Staff'
import { RiskPage } from './pages/Risk'
import { CasesPage } from './pages/Cases'
import { AiGovernancePage } from './pages/AiGovernance'
import { SignInMonitorPage } from './pages/SignInMonitor'
import { RemittancePage } from './pages/Remittance'
import { MicroLoansPage } from './pages/MicroLoans'
import { RewardsPage } from './pages/Rewards'
import { StopOrdersPage } from './pages/StopOrders'
import { SchoolsPage } from './pages/Schools'
import { MarketplacePage } from './pages/Marketplace'
import { RidesPage } from './pages/Rides'
import { StaysPage } from './pages/Stays'
import { FoodPage } from './pages/Food'
import { FloatPage } from './pages/Float'
import { AppMigrationPage } from './pages/AppMigration'
import { TicketsPage } from './pages/Tickets'
import { EsimPage } from './pages/Esim'
import { BundlesPage } from './pages/Bundles'
import { DonatePage } from './pages/Donate'
import { UssdPage } from './pages/Ussd'
import { SocietiesPage } from './pages/Societies'
import { SplitBillPage } from './pages/SplitBill'
import { LoginPage } from './pages/Login'
import { MaintenancePage } from './pages/Maintenance'
import { SettingsPage } from './pages/Settings'
import { TransactionsPage } from './pages/Transactions'
import { UsersPage } from './pages/Users'

function RequireAuth({ children }: { children: ReactNode }) {
  const { admin } = useAuth()
  const location = useLocation()
  if (!admin) return <Navigate to="/login" replace state={{ from: location.pathname }} />
  // EcoSure staff use EcoSure only (the server refuses the rest too).
  if (admin.role === 'ecosure' && !location.pathname.startsWith('/ecosure')) return <Navigate to="/ecosure" replace />
  return <>{children}</>
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        element={
          <RequireAuth>
            <Layout />
          </RequireAuth>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="maintenance" element={<MaintenancePage />} />
        <Route path="users" element={<UsersPage />} />
        <Route path="transactions" element={<TransactionsPage />} />
        <Route path="ecosure" element={<EcoSurePage />} />
        <Route path="services" element={<ServicesPage />} />
        <Route path="branding" element={<BrandingPage />} />
        <Route path="remittance" element={<RemittancePage />} />
        <Route path="micro-loans" element={<MicroLoansPage />} />
        <Route path="rewards" element={<RewardsPage />} />
        <Route path="stop-orders" element={<StopOrdersPage />} />
        <Route path="school-fees" element={<SchoolsPage />} />
        <Route path="marketplace" element={<MarketplacePage />} />
        <Route path="rides" element={<RidesPage />} />
        <Route path="stays" element={<StaysPage />} />
        <Route path="food" element={<FoodPage />} />
        <Route path="tickets" element={<TicketsPage />} />
        <Route path="travel-esim" element={<EsimPage />} />
        <Route path="bundles" element={<BundlesPage />} />
        <Route path="split-bill" element={<SplitBillPage />} />
        <Route path="societies" element={<SocietiesPage />} />
        <Route path="donate" element={<DonatePage />} />
        <Route path="ussd" element={<UssdPage />} />
        <Route path="home-offers" element={<HomeOffersPage />} />
        <Route path="adverts" element={<AdvertsPage />} />
        <Route path="places" element={<PlacesPage />} />
        <Route path="support" element={<SupportPage />} />
        <Route path="feedback" element={<FeedbackPage />} />
        <Route path="analytics" element={<AnalyticsPage />} />
        <Route path="performance" element={<PerformancePage />} />
        <Route path="app-analytics" element={<AppAnalyticsPage />} />
        <Route path="staff" element={<StaffPage />} />
        <Route path="risk" element={<RiskPage />} />
        <Route path="cases" element={<CasesPage />} />
        <Route path="cases/:id" element={<CasesPage />} />
        <Route path="ai-governance" element={<AiGovernancePage />} />
        <Route path="float" element={<FloatPage />} />
        <Route path="app-migration" element={<AppMigrationPage />} />
        <Route path="sign-ins" element={<SignInMonitorPage />} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
