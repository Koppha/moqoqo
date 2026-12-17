// Typed client for the EcoCash Super App admin API (/admin/v1) plus the public /v1/app-config.
// Contract: ../../shared/api.ts (types only).
import type { BillCategory, BillCategoryBody,
  FloatAgentDetail, FloatAgentRow, FloatAgentSettingsBody, FloatRisk, FloatSettings, FloatSettingsBody, FloatSummary,
  AdminEsimOverview, EsimDestinationBody, EsimPlanBody, EsimSettings,
  UssdSettings,
  Analytics,
  Performance,
  RiskAlert,
  RiskAlertStatus,
  RiskReviewBody,
  RiskRule,
  AiDecision,
  AiModel,
  AiModelBody,
  AiModelKey,
  AiModelVersion,
  AiOutcome,
  CaseCloseBody,
  CaseFreezeBody,
  CaseOpenBody,
  CasePriority,
  CaseStats,
  CaseStatus,
  CaseStrBody,
  CaseUpdateBody,
  FraudCase,
  FraudCaseDetail,
  AuthEvent,
  AuthMonitor,
  SimSwapClearBody,
  SimSwapSimulateBody,
  SimSwapStatus,
  SupportStats,
  SupportTicket,
  SupportTicketDetail,
  TicketStatus,
  Broadcast,
  BroadcastBody,
  HomeLayout,
  Offer,
  OfferBody,
  KycLimits,
  Asset,
  AssetUploadBody,
  Branding,
  BrandingBody,
  MiniAppIconBody,
  MiniAppNewBody,
  MiniAppIconId,
  AdminLoginBody,
  AdminServiceRequest,
  ServiceBody,
  ServiceDef,
  ServiceRequestDecisionBody,
  ServiceRequestStatus,
  AdminNotification,
  AdminLoginResponse,
  Admin,
  AdminStats,
  AdminTransaction,
  AdminUser,
  ApiError,
  AppConfig,
  AppConfigBody,
  AuditEntry,
  BoundDevice,
  CreateUserBody,
  ErrorCode,
  AdminEsCatalogue,
  AdminMicroLoan,
  LoanSettings,
  BundleNode,
  BundleNodeBody,
  LoyaltyOffer,
  AdminRide,
  AdminRideAlert,
  AdminRideDebt,
  AdminRideDriver,
  AdminRideReport,
  RideType,
  RideSettings,
  AdminFoodOrder,
  AdminFoodRestaurant,
  FoodSettings,
  FoodSummary,
  RideSummary,
  MarketOrder,
  MarketProduct,
  MarketSettings,
  MarketSummary,
  LoyaltyOfferBody,
  LoyaltySettings,
  LoyaltySummary,
  StopOrderSettings,
  StopOrderSummary,
  Advert,
  AdvertBody,
  AdvertReport,
  AdvertWithStats,
  ReferralSettings,
  ReferralSummary,
  AppAnalytics,
  AppKind,
  EcoSureAnalytics,
  StaffAccount,
  StaffCreateBody,
  StaffCreated,
  StoreStatus,
  EsClaim,
  EsClaimCheck,
  EsClaimDecisionBody,
  EsContent,
  EsProductTextBody,
  EsClaimStatus,
  EsPolicy,
  EsPolicyStatus,
  EsQuote,
  FloatBody,
  Maintenance,
  MaintenanceBody,
  MaintenanceWindow,
  NewsBody,
  NotificationProviders,
  NotifyCategory,
  NotifyChannel,
  Page,
  PublicUser,
  ResetPinBody,
  Role,
  Tariff,
  RemitSettings,
  SplitSettings,
  AdminSociety,
  CreateSocietyBody,
  SocietyDetail,
  SocietyApplication,
  AdminCause,
  DonateSettings,
  SocietyApplySettings,
  SocietySimBody,
  AdminRemittance,
  Transaction,
  UpdateUserBody,
  UserStatus,
  Place,
  PlaceBody,
  Feedback,
  ContactSettings,
} from '../../shared/api'
import type { AdminTicketEvent, TicketCheckResult, TicketEventBody, TicketReport, TicketSettings, TicketsSummary, TicketTierBody } from '../../shared/api'
import type {
  AppCampaign, AppCampaignBody, AppMigrationCustomer, AppMigrationSettings, AppMigrationSettingsBody, AppMigrationSummary, AppNudge, AppPersona, NudgeChannel, NudgeStatus,
  PropensityBand, UssdEventBody,
} from '../../shared/api'
import type { StayAdminProperty, StayBooking, StayPropertyBody, StayReview, StayRoom, StayRoomBody, StaySettings, StaySummary } from '../../shared/api'

/** Empty string = same origin as the portal (served behind the same proxy as the API). */
export const API_URL: string = (import.meta.env.VITE_API_URL ?? 'http://localhost:4000').replace(/\/+$/, '')

const TOKEN_KEY = 'moqoqo.admin.token'

export const NETWORK_MESSAGE = "Can't reach the EcoCash Super App server. Check your connection or VPN and try again."

export class ApiClientError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly maintenance?: Maintenance

  constructor(code: ErrorCode, message: string, status = 0, maintenance?: Maintenance) {
    super(message)
    this.name = 'ApiClientError'
    this.code = code
    this.status = status
    this.maintenance = maintenance
  }
}

export function isApiError(e: unknown): e is ApiClientError {
  return e instanceof ApiClientError
}

/** A human-readable message for anything thrown by the client (or elsewhere). */
export function errorMessage(e: unknown): string {
  if (isApiError(e)) return e.message
  if (e instanceof Error) return e.message
  return 'Something went wrong.'
}

// ---------- token ----------

export function getToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export function setToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token)
    else sessionStorage.removeItem(TOKEN_KEY)
  } catch {
    // storage unavailable (private mode); the session simply won't survive a reload
  }
}

// ---------- 401 handling ----------

type UnauthorizedHandler = () => void

const defaultUnauthorized: UnauthorizedHandler = () => {
  if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
    window.location.assign('/login')
  }
}

let onUnauthorized: UnauthorizedHandler = defaultUnauthorized

/** The app installs a router-aware handler; returns a function that restores the previous one. */
export function setUnauthorizedHandler(handler: UnauthorizedHandler): () => void {
  const prev = onUnauthorized
  onUnauthorized = handler
  return () => {
    onUnauthorized = prev
  }
}

// ---------- core request ----------

const STATUS_CODES: Record<number, ErrorCode> = {
  400: 'VALIDATION',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'VALIDATION',
  503: 'MAINTENANCE',
}

function isApiErrorBody(v: unknown): v is ApiError {
  if (typeof v !== 'object' || v === null || !('error' in v)) return false
  const err = (v as { error: unknown }).error
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
}

type Query = Record<string, string | number | undefined | null>

function buildUrl(path: string, query?: Query): string {
  let url = API_URL + path
  if (query) {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
    }
    const s = qs.toString()
    if (s) url += '?' + s
  }
  return url
}

export interface RequestOptions {
  body?: unknown
  query?: Query
  signal?: AbortSignal
  /** Skip the global 401 redirect (the login call itself). */
  skipAuthRedirect?: boolean
  /** Public endpoint: don't send the admin token. */
  anonymous?: boolean
}

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  const token = getToken()
  if (token && !opts.anonymous) headers.Authorization = `Bearer ${token}`
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'

  let res: Response
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    throw new ApiClientError('NETWORK', NETWORK_MESSAGE)
  }

  if (res.status === 204) return undefined as T

  const text = await res.text().catch(() => '')
  let json: unknown = undefined
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
  }

  if (!res.ok) {
    let err: ApiClientError
    if (isApiErrorBody(json)) {
      const { code, message, maintenance } = json.error
      err = new ApiClientError(code, message || `Request failed (${res.status}).`, res.status, maintenance)
    } else {
      const code = STATUS_CODES[res.status] ?? 'UNKNOWN'
      err = new ApiClientError(code, `The server answered ${res.status}${res.statusText ? ' ' + res.statusText : ''}.`, res.status)
    }
    if (res.status === 401 && !opts.skipAuthRedirect) {
      setToken(null)
      onUnauthorized()
    }
    throw err
  }

  if (json === undefined && text) {
    throw new ApiClientError('UNKNOWN', 'The server sent a response the portal could not read.', res.status)
  }
  return json as T
}

/** Downloads a file (e.g. a claim document) with the admin token. Errors are thrown like request(). */
export async function requestBlob(path: string): Promise<Blob> {
  const headers: Record<string, string> = {}
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  let res: Response
  try {
    res = await fetch(buildUrl(path), { headers })
  } catch {
    throw new ApiClientError('NETWORK', NETWORK_MESSAGE)
  }
  if (!res.ok) {
    let json: unknown
    try {
      json = await res.json()
    } catch {
      json = undefined
    }
    if (res.status === 401) {
      setToken(null)
      onUnauthorized()
    }
    if (isApiErrorBody(json)) throw new ApiClientError(json.error.code, json.error.message, res.status)
    throw new ApiClientError(STATUS_CODES[res.status] ?? 'UNKNOWN', `The server answered ${res.status}.`, res.status)
  }
  return res.blob()
}

// ---------- endpoints ----------

/** check: the automatic claims checker (when active in AI governance). */
export type AdminEsClaim = EsClaim & { holder: PublicUser; check?: EsClaimCheck }
export type AdminEsQuote = EsQuote & { contactName?: string; msisdn?: string; answers: Record<string, string> }
export type EsQuoteStatus = EsQuote['status']

export interface UserQuery {
  query?: string
  role?: Role | ''
  status?: UserStatus | ''
  page?: number
  pageSize?: number
}

export interface TransactionQuery {
  query?: string
  kind?: Transaction['kind'] | ''
  /** Not in shared/api.ts yet; the server accepts it (transactions where the user is sender or receiver). */
  userId?: string
  /** Only the last N days. */
  days?: number | ''
  page?: number
  pageSize?: number
}

const A = '/admin/v1'

export const api = {
  login: (body: AdminLoginBody) =>
    request<AdminLoginResponse>('POST', `${A}/login`, { body, skipAuthRedirect: true }),
  /** Revokes the session server-side (not in shared/api.ts yet; the server implements it). 204. */
  logout: () => request<void>('POST', `${A}/logout`, { skipAuthRedirect: true }),
  me: () => request<Admin>('GET', `${A}/me`),
  stats: () => request<AdminStats>('GET', `${A}/stats`),

  maintenance: {
    list: () => request<MaintenanceWindow[]>('GET', `${A}/maintenance`),
    create: (body: MaintenanceBody) => request<MaintenanceWindow>('POST', `${A}/maintenance`, { body }),
    update: (id: string, body: Partial<MaintenanceBody>) =>
      request<MaintenanceWindow>('PATCH', `${A}/maintenance/${encodeURIComponent(id)}`, { body }),
    end: (id: string) => request<MaintenanceWindow>('POST', `${A}/maintenance/${encodeURIComponent(id)}/end`),
    cancel: (id: string) => request<MaintenanceWindow>('POST', `${A}/maintenance/${encodeURIComponent(id)}/cancel`),
  },

  users: {
    list: (q: UserQuery) => request<Page<AdminUser>>('GET', `${A}/users`, { query: { ...q } }),
    get: (id: string) => request<AdminUser>('GET', `${A}/users/${encodeURIComponent(id)}`),
    create: (body: CreateUserBody) => request<AdminUser>('POST', `${A}/users`, { body }),
    update: (id: string, body: UpdateUserBody) =>
      request<AdminUser>('PATCH', `${A}/users/${encodeURIComponent(id)}`, { body }),
    resetPin: (id: string, body: ResetPinBody) =>
      request<void>('POST', `${A}/users/${encodeURIComponent(id)}/reset-pin`, { body }),
    float: (id: string, body: FloatBody) =>
      request<AdminUser>('POST', `${A}/users/${encodeURIComponent(id)}/float`, { body }),
    /** Branded QR print-out (HTML) for a merchant or agent. */
    poster: async (id: string, size: 'a4' | 'a5' | 'a6') => (await requestBlob(`${A}/users/${encodeURIComponent(id)}/poster?size=${size}`)).text(),
    statement: async (id: string, from: string, to: string, lang: 'en' | 'st') =>
      (await requestBlob(`${A}/users/${encodeURIComponent(id)}/statement?from=${from}&to=${to}&lang=${lang}`)).text(),
    devices: (id: string) => request<BoundDevice[]>('GET', `${A}/users/${encodeURIComponent(id)}/devices`),
    unbind: (id: string, deviceId: string) =>
      request<BoundDevice[]>('POST', `${A}/users/${encodeURIComponent(id)}/devices/${encodeURIComponent(deviceId)}/unbind`),
    authEvents: (id: string) => request<AuthEvent[]>('GET', `${A}/users/${encodeURIComponent(id)}/auth-events`),
    simSwaps: (id: string) => request<SimSwapStatus>('GET', `${A}/users/${encodeURIComponent(id)}/sim-swaps`),
    simulateSimSwap: (id: string, body: SimSwapSimulateBody) => request<SimSwapStatus>('POST', `${A}/users/${encodeURIComponent(id)}/sim-swaps/simulate`, { body }),
    clearSimSwap: (id: string, body: SimSwapClearBody) => request<SimSwapStatus>('POST', `${A}/users/${encodeURIComponent(id)}/sim-swaps/clear`, { body }),
  },

  transactions: (q: TransactionQuery) =>
    request<Page<AdminTransaction>>('GET', `${A}/transactions`, { query: { ...q } }),
  audit: (page: number) => request<Page<AuditEntry>>('GET', `${A}/audit`, { query: { page } }),

  ecosure: {
    policies: (q: { query?: string; status?: EsPolicyStatus | ''; page?: number }) =>
      request<Page<EsPolicy>>('GET', `${A}/ecosure/policies`, { query: { ...q } }),
    claims: (q: { status?: EsClaimStatus | ''; page?: number }) =>
      request<Page<AdminEsClaim>>('GET', `${A}/ecosure/claims`, { query: { ...q } }),
    decide: (id: string, body: EsClaimDecisionBody) =>
      request<EsClaim>('POST', `${A}/ecosure/claims/${encodeURIComponent(id)}/decision`, { body }),
    recheck: (id: string) => request<AdminEsClaim>('POST', `${A}/ecosure/claims/${encodeURIComponent(id)}/check`, { body: {} }),
    claimDocument: (id: string, index: number) => requestBlob(`${A}/ecosure/claims/${encodeURIComponent(id)}/documents/${index}`),
    quotes: (q: { status?: EsQuoteStatus | ''; page?: number }) =>
      request<Page<AdminEsQuote>>('GET', `${A}/ecosure/quotes`, { query: { ...q } }),
    price: (reference: string, monthlyPremium: number) =>
      request<EsQuote>('POST', `${A}/ecosure/quotes/${encodeURIComponent(reference)}/price`, { body: { monthlyPremium } }),
    /** Not in shared/api.ts: the server also serves a quote's documents. */
    quoteDocument: (reference: string, index: number) =>
      requestBlob(`${A}/ecosure/quotes/${encodeURIComponent(reference)}/documents/${index}`),
    analytics: (days: number) => request<EcoSureAnalytics>('GET', `${A}/ecosure/analytics`, { query: { days } }),
    catalogue: () => request<AdminEsCatalogue>('GET', `${A}/ecosure/catalogue`),
    syncCatalogue: () => request<AdminEsCatalogue>('POST', `${A}/ecosure/catalogue/sync`, { body: {} }),
    productText: (code: string, body: EsProductTextBody) =>
      request<AdminEsCatalogue>('PATCH', `${A}/ecosure/products/${encodeURIComponent(code)}`, { body }),
    content: (body: EsContent) => request<AdminEsCatalogue>('PUT', `${A}/ecosure/content`, { body }),
  },

  appConfig: {
    get: () => request<AppConfig>('GET', '/v1/app-config', { anonymous: true }),
    put: (body: AppConfigBody) => request<AppConfig>('PUT', `${A}/app-config`, { body }),
  },

  tariff: {
    get: () => request<Tariff>('GET', `${A}/tariff`),
    put: (body: Tariff) => request<Tariff>('PUT', `${A}/tariff`, { body }),
  },

  societies: {
    list: () => request<AdminSociety[]>('GET', `${A}/societies`),
    get: (id: string) => request<SocietyDetail>('GET', `${A}/societies/${encodeURIComponent(id)}`),
    create: (body: CreateSocietyBody) => request<AdminSociety>('POST', `${A}/societies`, { body }),
  },
  donate: {
    list: () => request<AdminCause[]>('GET', `${A}/causes`),
    suspend: (id: string, reason: string) => request<AdminCause>('POST', `${A}/causes/${encodeURIComponent(id)}/suspend`, { body: { reason } }),
    reopen: (id: string) => request<AdminCause>('POST', `${A}/causes/${encodeURIComponent(id)}/reopen`, { body: {} }),
    settings: () => request<DonateSettings>('GET', `${A}/donate-settings`),
    saveSettings: (body: DonateSettings) => request<DonateSettings>('PUT', `${A}/donate-settings`, { body }),
  },
  ussd: {
    get: () => request<UssdSettings>('GET', `${A}/ussd-settings`),
    save: (body: UssdSettings) => request<UssdSettings>('PUT', `${A}/ussd-settings`, { body }),
  },
  societyApplications: {
    list: () => request<SocietyApplication[]>('GET', `${A}/society-applications`),
    approve: (id: string) => request<SocietyApplication>('POST', `${A}/society-applications/${encodeURIComponent(id)}/approve`, { body: {} }),
    reject: (id: string, reason: string) => request<SocietyApplication>('POST', `${A}/society-applications/${encodeURIComponent(id)}/reject`, { body: { reason } }),
    activate: (id: string, body: SocietySimBody) => request<SocietyApplication>('POST', `${A}/society-applications/${encodeURIComponent(id)}/activate`, { body }),
    settings: () => request<SocietyApplySettings>('GET', `${A}/society-apply-settings`),
    saveSettings: (body: SocietyApplySettings) => request<SocietyApplySettings>('PUT', `${A}/society-apply-settings`, { body }),
  },
  split: {
    get: () => request<SplitSettings>('GET', `${A}/split-settings`),
    put: (body: SplitSettings) => request<SplitSettings>('PUT', `${A}/split-settings`, { body }),
  },
  remit: {
    get: () => request<RemitSettings>('GET', `${A}/remit`),
    put: (body: RemitSettings) => request<RemitSettings>('PUT', `${A}/remit`, { body }),
    recent: () => request<AdminRemittance[]>('GET', `${A}/remittances`),
  },

  analytics: (days: number) => request<Analytics>('GET', `${A}/analytics`, { query: { days } }),
  performance: (days: number) => request<Performance>('GET', `${A}/performance`, { query: { days } }),
  appAnalytics: (days: number, app: AppKind | '') => request<AppAnalytics>('GET', `${A}/app-analytics`, { query: { days, app } }),
  syncStores: () => request<StoreStatus[]>('POST', `${A}/app-analytics/sync-stores`, { body: {} }),
  loans: {
    list: (q: { status?: string; page?: number }) => request<Page<AdminMicroLoan> & { counts: Record<string, number> }>('GET', `${A}/loans`, { query: { ...q } }),
    settings: () => request<LoanSettings>('GET', `${A}/loan-settings`),
    saveSettings: (body: LoanSettings) => request<LoanSettings>('PUT', `${A}/loan-settings`, { body }),
  },
  bundles: {
    list: () => request<BundleNode[]>('GET', `${A}/bundles`),
    create: (body: BundleNodeBody) => request<BundleNode>('POST', `${A}/bundles`, { body }),
    update: (id: string, body: BundleNodeBody) => request<BundleNode>('PUT', `${A}/bundles/${encodeURIComponent(id)}`, { body }),
    remove: (id: string) => request<void>('DELETE', `${A}/bundles/${encodeURIComponent(id)}`),
  },
  rides: {
    summary: () => request<RideSummary>('GET', `${A}/rides/summary`),
    settings: () => request<RideSettings>('GET', `${A}/rides/settings`),
    saveSettings: (body: RideSettings) => request<RideSettings>('PUT', `${A}/rides/settings`, { body }),
    drivers: (status?: string) => request<{ items: AdminRideDriver[]; counts: Record<string, number> }>('GET', `${A}/rides/drivers`, { query: { status } }),
    decide: (userId: string, body: { status: 'approved' | 'rejected' | 'suspended'; note?: string; types?: RideType[] }) => request<AdminRideDriver>('POST', `${A}/rides/drivers/${encodeURIComponent(userId)}/decision`, { body }),
    file: (userId: string, which: 'licence' | 'disc') => requestBlob(`${A}/rides/drivers/${encodeURIComponent(userId)}/files/${which}`),
    itemFile: (userId: string, key: string) => requestBlob(`${A}/rides/drivers/${encodeURIComponent(userId)}/items/${encodeURIComponent(key)}/file`),
    rejectItem: (userId: string, key: string, reason: string) =>
      request<{ ok: true }>('POST', `${A}/rides/drivers/${encodeURIComponent(userId)}/items/${encodeURIComponent(key)}/reject`, { body: { reason } }),
    trips: (q: { status?: string; page?: number }) => request<Page<AdminRide> & { counts: Record<string, number> }>('GET', `${A}/rides/trips`, { query: { ...q } }),
    cancelTrip: (id: string, reason: string) => request<{ ok: true }>('POST', `${A}/rides/trips/${encodeURIComponent(id)}/cancel`, { body: { reason } }),
    refundTrip: (id: string, amount: number, reason: string) => request<{ ok: true }>('POST', `${A}/rides/trips/${encodeURIComponent(id)}/refund`, { body: { amount, reason } }),
    alerts: (status?: string) => request<AdminRideAlert[]>('GET', `${A}/rides/alerts`, { query: { status } }),
    closeAlert: (id: string, resolution: string) => request<{ ok: true }>('POST', `${A}/rides/alerts/${encodeURIComponent(id)}/close`, { body: { resolution } }),
    debts: (status?: string) => request<AdminRideDebt[]>('GET', `${A}/rides/debts`, { query: { status } }),
    waiveDebt: (id: string, note: string) => request<{ ok: true }>('POST', `${A}/rides/debts/${encodeURIComponent(id)}/waive`, { body: { note } }),
    reports: (status?: string) => request<AdminRideReport[]>('GET', `${A}/rides/reports`, { query: { status } }),
    closeReport: (id: string, resolution: string) => request<{ ok: true }>('POST', `${A}/rides/reports/${encodeURIComponent(id)}/close`, { body: { resolution } }),
  },
  food: {
    summary: () => request<FoodSummary>('GET', `${A}/food/summary`),
    settings: () => request<FoodSettings>('GET', `${A}/food/settings`),
    saveSettings: (body: FoodSettings) => request<FoodSettings>('PUT', `${A}/food/settings`, { body }),
    restaurants: (status?: string) => request<{ items: AdminFoodRestaurant[]; counts: Record<string, number> }>('GET', `${A}/food/restaurants`, { query: { status } }),
    decide: (id: string, body: { status: 'approved' | 'rejected' | 'suspended'; note?: string }) => request<{ ok: true }>('POST', `${A}/food/restaurants/${encodeURIComponent(id)}/decision`, { body }),
    orders: (q: { status?: string; page?: number }) => request<Page<AdminFoodOrder> & { counts: Record<string, number> }>('GET', `${A}/food/orders`, { query: { ...q } }),
    cancel: (id: string, reason: string) => request<{ ok: true }>('POST', `${A}/food/orders/${encodeURIComponent(id)}/cancel`, { body: { reason } }),
  },
  market: {
    summary: () => request<MarketSummary>('GET', `${A}/market-summary`),
    settings: () => request<MarketSettings>('GET', `${A}/market-settings`),
    saveSettings: (body: MarketSettings) => request<MarketSettings>('PUT', `${A}/market-settings`, { body }),
    orders: (q: { status?: string; page?: number }) => request<Page<MarketOrder> & { counts: Record<string, number> }>('GET', `${A}/market/orders`, { query: { ...q } }),
    resolve: (id: string, body: { outcome: 'refund' | 'release'; note: string }) => request<MarketOrder>('POST', `${A}/market/orders/${encodeURIComponent(id)}/resolve`, { body }),
    products: (q: { q?: string; page?: number }) => request<Page<MarketProduct>>('GET', `${A}/market/products`, { query: { ...q } }),
    setProductStatus: (id: string, status: 'active' | 'removed') => request<{ ok: true }>('POST', `${A}/market/products/${encodeURIComponent(id)}/status`, { body: { status } }),
  },
  stays: {
    summary: () => request<StaySummary>('GET', `${A}/stays/summary`),
    settings: () => request<StaySettings>('GET', `${A}/stays/settings`),
    saveSettings: (body: StaySettings) => request<StaySettings>('PUT', `${A}/stays/settings`, { body }),
    properties: () => request<StayAdminProperty[]>('GET', `${A}/stays/properties`),
    createProperty: (body: StayPropertyBody) => request<StayAdminProperty>('POST', `${A}/stays/properties`, { body }),
    updateProperty: (id: string, body: StayPropertyBody) => request<StayAdminProperty>('PUT', `${A}/stays/properties/${encodeURIComponent(id)}`, { body }),
    createRoom: (propertyId: string, body: StayRoomBody) => request<StayRoom>('POST', `${A}/stays/properties/${encodeURIComponent(propertyId)}/rooms`, { body }),
    updateRoom: (id: string, body: StayRoomBody) => request<StayRoom>('PUT', `${A}/stays/rooms/${encodeURIComponent(id)}`, { body }),
    bookings: (q: { status?: string; page?: number }) => request<Page<StayBooking> & { counts: Record<string, number> }>('GET', `${A}/stays/bookings`, { query: { ...q } }),
    resolve: (id: string, body: { outcome: 'refund' | 'release'; note: string }) => request<StayBooking>('POST', `${A}/stays/bookings/${encodeURIComponent(id)}/resolve`, { body }),
    reviews: () => request<StayReview[]>('GET', `${A}/stays/reviews`),
    hideReview: (id: string, hidden: boolean) => request<{ ok: true }>('POST', `${A}/stays/reviews/${encodeURIComponent(id)}/hide`, { body: { hidden } }),
  },
  tickets: {
    summary: () => request<TicketsSummary>('GET', `${A}/tickets/summary`),
    settings: () => request<TicketSettings>('GET', `${A}/tickets/settings`),
    saveSettings: (body: TicketSettings) => request<TicketSettings>('PUT', `${A}/tickets/settings`, { body }),
    events: () => request<AdminTicketEvent[]>('GET', `${A}/tickets/events`),
    createEvent: (body: TicketEventBody) => request<AdminTicketEvent>('POST', `${A}/tickets/events`, { body }),
    updateEvent: (id: string, body: TicketEventBody) => request<AdminTicketEvent>('PUT', `${A}/tickets/events/${encodeURIComponent(id)}`, { body }),
    addTier: (eventId: string, body: TicketTierBody) => request<AdminTicketEvent>('POST', `${A}/tickets/events/${encodeURIComponent(eventId)}/tiers`, { body }),
    updateTier: (tierId: string, body: TicketTierBody) => request<AdminTicketEvent>('PUT', `${A}/tickets/tiers/${encodeURIComponent(tierId)}`, { body }),
    removeTier: (tierId: string) => request<AdminTicketEvent>('DELETE', `${A}/tickets/tiers/${encodeURIComponent(tierId)}`),
    addStaff: (eventId: string, phone: string) => request<AdminTicketEvent>('POST', `${A}/tickets/events/${encodeURIComponent(eventId)}/staff`, { body: { phone } }),
    removeStaff: (eventId: string, userId: string) => request<AdminTicketEvent>('DELETE', `${A}/tickets/events/${encodeURIComponent(eventId)}/staff/${encodeURIComponent(userId)}`),
    refund: (eventId: string, note: string) => request<{ event: AdminTicketEvent; tickets: number; amount: number }>('POST', `${A}/tickets/events/${encodeURIComponent(eventId)}/refund`, { body: { note } }),
    reports: () => request<TicketReport[]>('GET', `${A}/tickets/reports`),
    resolveReport: (id: string) => request<{ ok: true }>('POST', `${A}/tickets/reports/${encodeURIComponent(id)}/resolve`, { body: {} }),
    check: (code: string, checkIn: boolean) => request<TicketCheckResult>('POST', `${A}/tickets/check`, { body: { code, checkIn } }),
  },
  loyalty: {
    settings: () => request<LoyaltySettings>('GET', `${A}/loyalty-settings`),
    saveSettings: (body: LoyaltySettings) => request<LoyaltySettings>('PUT', `${A}/loyalty-settings`, { body }),
    summary: () => request<LoyaltySummary>('GET', `${A}/loyalty-summary`),
    offers: () => request<LoyaltyOffer[]>('GET', `${A}/loyalty-offers`),
    createOffer: (body: LoyaltyOfferBody) => request<LoyaltyOffer>('POST', `${A}/loyalty-offers`, { body }),
    endOffer: (id: string) => request<void>('POST', `${A}/loyalty-offers/${encodeURIComponent(id)}/end`),
    referralSettings: () => request<ReferralSettings>('GET', `${A}/referral-settings`),
    saveReferralSettings: (body: ReferralSettings) => request<ReferralSettings>('PUT', `${A}/referral-settings`, { body }),
    referralSummary: () => request<ReferralSummary>('GET', `${A}/referral-summary`),
  },
  staff: {
    list: () => request<StaffAccount[]>('GET', `${A}/staff`),
    create: (body: StaffCreateBody) => request<StaffCreated>('POST', `${A}/staff`, { body }),
    resetPassword: (id: string) => request<StaffCreated>('POST', `${A}/staff/${encodeURIComponent(id)}/reset-password`, { body: {} }),
    disable: (id: string) => request<StaffAccount[]>('POST', `${A}/staff/${encodeURIComponent(id)}/disable`, { body: {} }),
  },
  risk: {
    alerts: (q: { status?: RiskAlertStatus | ''; severity?: RiskAlert['severity'] | ''; action?: RiskAlert['action'] | ''; page?: number; pageSize?: number }) => request<Page<RiskAlert>>('GET', `${A}/risk/alerts`, { query: { ...q } }),
    review: (id: string, body: RiskReviewBody) => request<RiskAlert>('POST', `${A}/risk/alerts/${encodeURIComponent(id)}/review`, { body }),
    rules: () => request<RiskRule[]>('GET', `${A}/risk/rules`),
    setRules: (body: RiskRule[]) => request<RiskRule[]>('PUT', `${A}/risk/rules`, { body }),
  },

  authMonitor: (days: number) => request<AuthMonitor>('GET', `${A}/auth-monitor`, { query: { days } }),

  float: {
    summary: () => request<FloatSummary>('GET', `${A}/float/summary`),
    agents: (q: { risk?: FloatRisk | ''; query?: string; page?: number; pageSize?: number }) => request<Page<FloatAgentRow>>('GET', `${A}/float/agents`, { query: { ...q } }),
    agent: (id: string) => request<FloatAgentDetail>('GET', `${A}/float/agents/${encodeURIComponent(id)}`),
    setAgent: (id: string, body: FloatAgentSettingsBody) => request<FloatAgentDetail>('PUT', `${A}/float/agents/${encodeURIComponent(id)}`, { body }),
    settings: () => request<FloatSettings>('GET', `${A}/float/settings`),
    saveSettings: (body: FloatSettingsBody) => request<FloatSettings>('PUT', `${A}/float/settings`, { body }),
  },
  appMigration: {
    summary: () => request<AppMigrationSummary>('GET', `${A}/app-migration/summary`),
    customers: (q: { band?: PropensityBand | ''; query?: string; page?: number; pageSize?: number }) => request<Page<AppPersona>>('GET', `${A}/app-migration/customers`, { query: { ...q } }),
    customer: (id: string) => request<AppMigrationCustomer>('GET', `${A}/app-migration/customers/${encodeURIComponent(id)}`),
    nudges: (q: { status?: NudgeStatus | ''; channel?: NudgeChannel | ''; page?: number; pageSize?: number }) => request<Page<AppNudge>>('GET', `${A}/app-migration/nudges`, { query: { ...q } }),
    campaigns: () => request<AppCampaign[]>('GET', `${A}/app-migration/campaigns`),
    createCampaign: (body: AppCampaignBody) => request<AppCampaign>('POST', `${A}/app-migration/campaigns`, { body }),
    saveCampaign: (id: string, body: AppCampaignBody) => request<AppCampaign>('PUT', `${A}/app-migration/campaigns/${encodeURIComponent(id)}`, { body }),
    settings: () => request<AppMigrationSettings>('GET', `${A}/app-migration/settings`),
    saveSettings: (body: AppMigrationSettingsBody) => request<AppMigrationSettings>('PUT', `${A}/app-migration/settings`, { body }),
    addUssd: (body: UssdEventBody) => request<{ recorded: number; nudges: number }>('POST', `${A}/app-migration/ussd-events`, { body }),
    run: () => request<{ evaluated: number; nudges: number }>('POST', `${A}/app-migration/run`),
  },
  ai: {
    models: () => request<AiModel[]>('GET', `${A}/ai/models`),
    setModel: (key: AiModelKey, body: AiModelBody) => request<AiModel>('PUT', `${A}/ai/models/${key}`, { body }),
    versions: (key: AiModelKey) => request<AiModelVersion[]>('GET', `${A}/ai/models/${key}/versions`),
    decisions: (q: { model?: AiModelKey | ''; outcome?: AiOutcome | ''; page?: number; pageSize?: number }) =>
      request<Page<AiDecision>>('GET', `${A}/ai/decisions`, { query: { ...q } }),
  },

  cases: {
    list: (q: { status?: CaseStatus | 'active' | ''; priority?: CasePriority | ''; mine?: '1' | ''; page?: number; pageSize?: number }) =>
      request<Page<FraudCase>>('GET', `${A}/cases`, { query: { ...q } }),
    stats: () => request<CaseStats>('GET', `${A}/cases/stats`),
    open: (body: CaseOpenBody) => request<FraudCaseDetail>('POST', `${A}/cases`, { body }),
    get: (id: string) => request<FraudCaseDetail>('GET', `${A}/cases/${encodeURIComponent(id)}`),
    update: (id: string, body: CaseUpdateBody) => request<FraudCaseDetail>('PATCH', `${A}/cases/${encodeURIComponent(id)}`, { body }),
    close: (id: string, body: CaseCloseBody) => request<FraudCaseDetail>('POST', `${A}/cases/${encodeURIComponent(id)}/close`, { body }),
    freeze: (id: string, body: CaseFreezeBody) => request<FraudCaseDetail>('POST', `${A}/cases/${encodeURIComponent(id)}/freeze`, { body }),
    summary: (id: string) => request<FraudCaseDetail>('POST', `${A}/cases/${encodeURIComponent(id)}/summary`),
    fileStr: (id: string, body: CaseStrBody) => request<FraudCaseDetail>('POST', `${A}/cases/${encodeURIComponent(id)}/str`, { body }),
  },

  support: {
    tickets: (q: { status?: TicketStatus | ''; page?: number }) => request<Page<SupportTicket>>('GET', `${A}/support/tickets`, { query: { ...q } }),
    ticket: (id: string) => request<SupportTicketDetail>('GET', `${A}/support/tickets/${encodeURIComponent(id)}`),
    reply: (id: string, text: string) => request<SupportTicketDetail>('POST', `${A}/support/tickets/${encodeURIComponent(id)}/reply`, { body: { text } }),
    close: (id: string) => request<SupportTicketDetail>('POST', `${A}/support/tickets/${encodeURIComponent(id)}/close`),
    stats: (days: number) => request<SupportStats>('GET', `${A}/support/stats`, { query: { days } }),
  },

  home: {
    offers: () => request<Offer[]>('GET', `${A}/offers`),
    createOffer: (body: OfferBody) => request<Offer>('POST', `${A}/offers`, { body }),
    updateOffer: (id: string, body: OfferBody) => request<Offer>('PUT', `${A}/offers/${encodeURIComponent(id)}`, { body }),
    deleteOffer: (id: string) => request<void>('DELETE', `${A}/offers/${encodeURIComponent(id)}`),
    layout: () => request<HomeLayout>('GET', `${A}/home-layout`),
    setLayout: (body: HomeLayout) => request<HomeLayout>('PUT', `${A}/home-layout`, { body }),
    broadcasts: () => request<Broadcast[]>('GET', `${A}/broadcasts`),
    broadcast: (body: BroadcastBody) => request<Broadcast>('POST', `${A}/broadcasts`, { body }),
  },

  esim: {
    overview: () => request<AdminEsimOverview>('GET', `${A}/esim`),
    saveSettings: (body: EsimSettings) => request<EsimSettings>('PUT', `${A}/esim/settings`, { body }),
    createDestination: (body: EsimDestinationBody) => request<AdminEsimOverview>('POST', `${A}/esim/destinations`, { body }),
    updateDestination: (id: string, body: EsimDestinationBody) => request<AdminEsimOverview>('PUT', `${A}/esim/destinations/${encodeURIComponent(id)}`, { body }),
    removeDestination: (id: string) => request<AdminEsimOverview>('DELETE', `${A}/esim/destinations/${encodeURIComponent(id)}`),
    createPlan: (destinationId: string, body: EsimPlanBody) => request<AdminEsimOverview>('POST', `${A}/esim/destinations/${encodeURIComponent(destinationId)}/plans`, { body }),
    updatePlan: (id: string, body: EsimPlanBody) => request<AdminEsimOverview>('PUT', `${A}/esim/plans/${encodeURIComponent(id)}`, { body }),
    removePlan: (id: string) => request<AdminEsimOverview>('DELETE', `${A}/esim/plans/${encodeURIComponent(id)}`),
    refund: (id: string, reason: string) => request<AdminEsimOverview>('POST', `${A}/esim/orders/${encodeURIComponent(id)}/refund`, { body: { reason } }),
  },
  adverts: {
    list: () => request<AdvertWithStats[]>('GET', `${A}/adverts`),
    stats: (id: string, days: number) => request<AdvertReport>('GET', `${A}/adverts/${encodeURIComponent(id)}/stats`, { query: { days } }),
    create: (body: AdvertBody) => request<Advert>('POST', `${A}/adverts`, { body }),
    update: (id: string, body: AdvertBody) => request<Advert>('PUT', `${A}/adverts/${encodeURIComponent(id)}`, { body }),
    remove: (id: string) => request<void>('DELETE', `${A}/adverts/${encodeURIComponent(id)}`),
  },

  kycLimits: {
    get: () => request<KycLimits>('GET', `${A}/kyc-limits`),
    put: (body: KycLimits) => request<KycLimits>('PUT', `${A}/kyc-limits`, { body }),
  },

  billCategories: {
    list: () => request<BillCategory[]>('GET', `${A}/bill-categories`),
    create: (body: BillCategoryBody) => request<BillCategory>('POST', `${A}/bill-categories`, { body }),
    update: (id: string, body: Omit<BillCategoryBody, 'id'>) => request<BillCategory>('PUT', `${A}/bill-categories/${encodeURIComponent(id)}`, { body }),
    remove: (id: string) => request<void>('DELETE', `${A}/bill-categories/${encodeURIComponent(id)}`),
  },
  stopOrders: {
    settings: () => request<StopOrderSettings>('GET', `${A}/stop-order-settings`),
    saveSettings: (body: StopOrderSettings) => request<StopOrderSettings>('PUT', `${A}/stop-order-settings`, { body }),
    summary: () => request<StopOrderSummary>('GET', `${A}/stop-order-summary`),
  },
  schools: {
    get: () => request<import('../../shared/api').SchoolsSettings>('GET', `${A}/schools`),
    save: (body: import('../../shared/api').SchoolsSettings) => request<import('../../shared/api').SchoolsSettings>('PUT', `${A}/schools`, { body }),
  },
  places: {
    list: () => request<Place[]>('GET', `${A}/places`),
    create: (body: PlaceBody) => request<Place>('POST', `${A}/places`, { body }),
    update: (id: string, body: PlaceBody) => request<Place>('PUT', `${A}/places/${encodeURIComponent(id)}`, { body }),
    remove: (id: string) => request<void>('DELETE', `${A}/places/${encodeURIComponent(id)}`),
  },
  feedback: () => request<Feedback[]>('GET', `${A}/feedback`),
  contact: {
    get: () => request<ContactSettings>('GET', `${A}/contact-settings`),
    put: (body: ContactSettings) => request<ContactSettings>('PUT', `${A}/contact-settings`, { body }),
  },

  branding: {
    get: () => request<Branding>('GET', `${A}/branding`),
    put: (body: BrandingBody) => request<Branding>('PUT', `${A}/branding`, { body }),
    upload: (body: AssetUploadBody) => request<Asset>('POST', `${A}/assets`, { body }),
    miniAppIcon: (id: MiniAppIconId, body: MiniAppIconBody) => request<Branding>('PUT', `${A}/branding/mini-apps/${id}`, { body }),
    miniAppNew: (id: MiniAppIconId, body: MiniAppNewBody) => request<Branding>('PUT', `${A}/branding/mini-apps/${id}/new`, { body }),
  },

  services: {
    list: () => request<ServiceDef[]>('GET', `${A}/services`),
    create: (body: ServiceBody) => request<ServiceDef>('POST', `${A}/services`, { body }),
    update: (id: string, body: ServiceBody) => request<ServiceDef>('PUT', `${A}/services/${encodeURIComponent(id)}`, { body }),
    remove: (id: string) => request<void>('DELETE', `${A}/services/${encodeURIComponent(id)}`),
    requests: (q: { status?: ServiceRequestStatus | ''; page?: number }) =>
      request<Page<AdminServiceRequest>>('GET', `${A}/service-requests`, { query: { ...q } }),
    decide: (id: string, body: ServiceRequestDecisionBody) =>
      request<AdminServiceRequest>('POST', `${A}/service-requests/${encodeURIComponent(id)}/decision`, { body }),
    file: (id: string, key: string) => requestBlob(`${A}/service-requests/${encodeURIComponent(id)}/files/${encodeURIComponent(key)}`),
  },

  notifications: {
    list: (q: { channel?: NotifyChannel | ''; category?: NotifyCategory | ''; query?: string; page?: number }) =>
      request<Page<AdminNotification>>('GET', `${A}/notifications`, { query: { ...q } }),
    providers: () => request<NotificationProviders>('GET', `${A}/notifications/providers`),
    news: (body: NewsBody) => request<{ recipients: number }>('POST', `${A}/notifications/news`, { body }),
  },
}
