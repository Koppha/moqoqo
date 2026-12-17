import { resolve } from 'node:path'
import type { AppKind } from '../../shared/api'
import type { EcoCashOpenApiConfig } from './gateways/ecocashOpenApi'
import type { EtlSocietiesConfig } from './gateways/etlSocieties'
import type { AppStoreConfig, PlayConfig } from './gateways/stores'

export interface Config {
  port: number
  host: string
  databaseUrl: string | null
  /** PGlite data dir; null = in-memory (tests). */
  dataDir: string | null
  corsOrigins: string[] | '*'
  adminEmail: string | null
  adminPassword: string | null
  pushEnabled: boolean
  /** Expo access token, needed once "enhanced security for push" is on for the Expo project. */
  expoAccessToken: string | null
  logLevel: string
  /** How often the maintenance watcher checks for windows starting/ending. */
  maintenanceTickMs: number
  /** Seed demo data into an empty database. */
  seed: boolean
  /** Claude API key for the EcoCash Assistant; null = assistant off (it says so in the chat). */
  anthropicApiKey: string | null
  assistantModel: string
  assistantEffort: 'low' | 'medium' | 'high'
  /** Wallets are bound to one phone per app; a new phone goes through sign-up (ID check + OTP). Off only for old tests. */
  deviceBinding: boolean
  /** Test builds may say "pretend I'm on Econet" (emulators have test SIMs). Must be false in production. */
  allowSimulatedNetwork: boolean
  /** Shared secret Econet sends as x-webhook-secret to POST /v1/hooks/sim-swap; null = webhook off. */
  simSwapWebhookSecret: string | null
  /** Econet's SIM swap API (ECONET_SIMSWAP_URL + ECONET_SIMSWAP_KEY); null = MockSimSwap (swaps simulated in the portal). */
  econetSimSwap: { url: string; key: string; header: string; cacheSeconds: number; timeoutMs: number } | null
  /** EcoSure policy manager package list (funeral prices and cover terms); null = keep the catalogue in the database. */
  ecosurePackages: { url: string; syncMinutes: number; timeoutMs: number } | null
  /** The live EcoCash wallet (EcoCash Open API); null = the in-database stand-in ledger. */
  ecocash: (EcoCashOpenApiConfig & {
    allowMoney: boolean
    merchantPay: 'push' | 'pinless' | 'consent'
    pendingWaitMs: number
    verifyPins: boolean
    callbackSecret: string | null
  }) | null
  /** Shared secret EcoCash's USSD platform sends (x-ussd-token) with USSD usage events; null = the hook is off. */
  ussdEventsToken: string | null
  /** ETL's Mekhatlo societies system through its external proxy; null = societies kept on this server. */
  etlSocieties: (EtlSocietiesConfig & { approvalPin: 'mekhatlo' | 'ecocash'; allowWrites: boolean }) | null
  /** Google Play Console installs reports (App analytics downloads); null until its key is set. */
  googlePlay: PlayConfig | null
  /** App Store Connect sales reports (App analytics downloads); null until its key is set. */
  appStore: AppStoreConfig | null
  /** Per-connection limit on sign-in, PIN and sign-up attempts (on unless RATE_LIMIT=false). */
  rateLimit: boolean
  /** Android SMS Retriever app hashes per app, from SMS_APP_HASHES="customer:AbC123xyZ_1,business:…". */
  smsAppHashes: Partial<Record<string, string>>
  /** Field encryption keys, "kid:base64-32-bytes,…" (first = current); unset = stored as is (development). */
  dataKeys: string | null
  /** Serve https directly with these PEM files (otherwise TLS ends at the proxy). */
  tlsCertFile: string | null
  tlsKeyFile: string | null
  /** Refuse any request that didn't arrive over https (directly or as X-Forwarded-Proto from the proxy). */
  requireTls: boolean
}

const DEFAULT_ORIGINS = [
  'http://localhost:5173', // portal (Vite dev)
  'http://127.0.0.1:5173',
  'http://localhost:8081', // Expo dev server / web
  'http://localhost:19006', // Expo web (legacy port)
]

/** Our four apps on the stores (app.config.ts). */
const DEFAULT_PACKAGES: Partial<Record<AppKind, string>> = {
  customer: 'com.ecocashsuper.app', business: 'com.ecocashsuper.business', ecosure: 'com.ecocashsuper.ecosure', society: 'com.ecocashsuper.mekhatlo',
}
/** "customer:com.x,ecosure:com.y" → { customer: 'com.x', ecosure: 'com.y' }; unset → the defaults. */
function appMap(raw: string | undefined, fallback: Partial<Record<AppKind, string>>): Partial<Record<AppKind, string>> {
  if (!raw?.trim()) return fallback
  const out: Partial<Record<AppKind, string>> = {}
  for (const part of raw.split(',')) {
    const [app, id] = part.split(':').map((x) => x.trim())
    if ((['customer', 'business', 'ecosure', 'society'] as string[]).includes(app) && id) out[app as AppKind] = id
  }
  return out
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const origins = env.CORS_ORIGINS?.trim()
  return {
    port: Number(env.PORT ?? 4000),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: env.DATABASE_URL?.trim() || null,
    dataDir: resolve(env.DATA_DIR?.trim() || './.data'),
    corsOrigins: origins === '*' ? '*' : origins ? origins.split(',').map((o) => o.trim()).filter(Boolean) : DEFAULT_ORIGINS,
    adminEmail: env.ADMIN_EMAIL?.trim() || null,
    adminPassword: env.ADMIN_PASSWORD || null,
    pushEnabled: env.PUSH_ENABLED === 'true',
    expoAccessToken: env.EXPO_ACCESS_TOKEN?.trim() || null,
    logLevel: env.LOG_LEVEL ?? 'info',
    maintenanceTickMs: 15_000,
    seed: env.SEED !== 'false',
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || null,
    assistantModel: env.ASSISTANT_MODEL?.trim() || 'claude-opus-5-5',
    assistantEffort: env.ASSISTANT_EFFORT === 'low' || env.ASSISTANT_EFFORT === 'high' ? env.ASSISTANT_EFFORT : 'medium',
    deviceBinding: env.DEVICE_BINDING !== 'false',
    allowSimulatedNetwork: env.ALLOW_SIMULATED_NETWORK !== 'false',
    simSwapWebhookSecret: env.SIM_SWAP_WEBHOOK_SECRET?.trim() || null,
    econetSimSwap: env.ECONET_SIMSWAP_URL?.trim() && env.ECONET_SIMSWAP_KEY?.trim()
      ? {
          url: env.ECONET_SIMSWAP_URL.trim(),
          key: env.ECONET_SIMSWAP_KEY.trim(),
          header: env.ECONET_SIMSWAP_HEADER?.trim() || 'Authorization',
          cacheSeconds: Number(env.ECONET_SIMSWAP_CACHE_SECONDS) > 0 ? Number(env.ECONET_SIMSWAP_CACHE_SECONDS) : 300,
          timeoutMs: 4000,
        }
      : null,
    ecosurePackages: env.ECOSURE_PACKAGES_URL?.trim()
      ? {
          url: env.ECOSURE_PACKAGES_URL.trim(),
          syncMinutes: Number(env.ECOSURE_PACKAGES_SYNC_MINUTES) > 0 ? Number(env.ECOSURE_PACKAGES_SYNC_MINUTES) : 60,
          timeoutMs: 8000,
        }
      : null,
    ecocash: env.ECOCASH_GATEWAY_URL?.trim() || env.ECOCASH_WALLET_URL?.trim()
      ? (() => {
          // One gateway address (8086: /openapi, /pas, /api and a /Token sign-in) wins over the split wallet/services pair.
          const gateway = env.ECOCASH_GATEWAY_URL?.trim() || null
          const username = env.ECOCASH_USERNAME?.trim() || ''
          const list = (v: string | undefined, d: string) => (v?.trim() || d).split(',').map((x) => x.trim()).filter(Boolean)
          const secret = env.ECOCASH_CALLBACK_SECRET?.trim() || null
          const algo = env.ECOCASH_CHECKSUM_ALGORITHM?.trim()
          const merchantPay = env.ECOCASH_MERCHANT_PAY?.trim()
          return {
            walletUrl: gateway ?? env.ECOCASH_WALLET_URL!.trim(),
            servicesUrl: gateway ?? (env.ECOCASH_SERVICES_URL?.trim() || null),
            layout: (gateway ? 'gateway' : 'split') as 'gateway' | 'split',
            token: username ? { username, password: env.ECOCASH_PASSWORD ?? '', grantType: env.ECOCASH_GRANT_TYPE?.trim() || 'password' } : null,
            vendorCode: env.ECOCASH_VENDOR_CODE?.trim() ?? '',
            apiKey: env.ECOCASH_API_KEY?.trim() ?? '',
            authorization: env.ECOCASH_AUTHORIZATION?.trim() ?? '',
            checksum: {
              algorithm: algo === 'md5' || algo === 'sha1' || algo === 'sha256' || algo === 'hmac-sha256' ? algo : 'none',
              template: env.ECOCASH_CHECKSUM_TEMPLATE ?? '',
              secret: env.ECOCASH_CHECKSUM_SECRET ?? '',
              uppercase: env.ECOCASH_CHECKSUM_UPPERCASE === 'true',
            },
            successStatuses: list(env.ECOCASH_SUCCESS_STATUSES, '200,SUCCESS,SUCCESSFUL,TS'),
            pendingStatuses: list(env.ECOCASH_PENDING_STATUSES, 'PENDING,PROCESSING,TI,201,202'),
            callbackUrl: env.ECOCASH_CALLBACK_URL?.trim() ? `${env.ECOCASH_CALLBACK_URL.trim()}${secret ? `?token=${encodeURIComponent(secret)}` : ''}` : null,
            timeoutMs: Number(env.ECOCASH_TIMEOUT_MS) > 0 ? Number(env.ECOCASH_TIMEOUT_MS) : 30_000,
            // Live money only when switched on explicitly.
            allowMoney: env.ECOCASH_ALLOW_MONEY === 'true',
            merchantPay: merchantPay === 'pinless' || merchantPay === 'consent' ? merchantPay : 'push',
            pendingWaitMs: Number(env.ECOCASH_PENDING_WAIT_MS) >= 0 && env.ECOCASH_PENDING_WAIT_MS ? Number(env.ECOCASH_PENDING_WAIT_MS) : 20_000,
            verifyPins: env.ECOCASH_VERIFY_PINS !== 'false',
            callbackSecret: secret,
          }
        })()
      : null,
    ussdEventsToken: env.USSD_EVENTS_TOKEN?.trim() || null,
    etlSocieties: env.ETL_SOCIETIES_URL?.trim()
      ? {
          url: env.ETL_SOCIETIES_URL.trim(),
          header: env.ETL_SOCIETIES_HEADER?.trim() || null,
          key: env.ETL_SOCIETIES_KEY?.trim() || null,
          timeoutMs: Number(env.ETL_SOCIETIES_TIMEOUT_MS) > 0 ? Number(env.ETL_SOCIETIES_TIMEOUT_MS) : 20_000,
          refPrefix: env.ETL_SOCIETIES_REF_PREFIX?.trim() || 'EcoSuperPAY',
          approveStatus: env.ETL_SOCIETIES_APPROVE_STATUS?.trim() || '1',
          rejectStatus: env.ETL_SOCIETIES_REJECT_STATUS?.trim() || '2',
          approvalPin: env.ETL_SOCIETIES_APPROVAL_PIN === 'ecocash' ? 'ecocash' : 'mekhatlo',
          // The proxy's live system is production: payments, payouts and member changes only when switched on.
          allowWrites: env.ETL_SOCIETIES_ALLOW_WRITES === 'true',
        }
      : null,
    googlePlay: env.GOOGLE_PLAY_KEY_FILE?.trim() && env.GOOGLE_PLAY_REPORTS_BUCKET?.trim()
      ? { keyFile: env.GOOGLE_PLAY_KEY_FILE.trim(), bucket: env.GOOGLE_PLAY_REPORTS_BUCKET.trim(), packages: appMap(env.GOOGLE_PLAY_PACKAGES, DEFAULT_PACKAGES) }
      : null,
    appStore: env.APP_STORE_KEY_ID?.trim() && env.APP_STORE_ISSUER_ID?.trim() && env.APP_STORE_KEY_FILE?.trim() && env.APP_STORE_VENDOR_NUMBER?.trim()
      ? {
          keyId: env.APP_STORE_KEY_ID.trim(),
          issuerId: env.APP_STORE_ISSUER_ID.trim(),
          keyFile: env.APP_STORE_KEY_FILE.trim(),
          vendorNumber: env.APP_STORE_VENDOR_NUMBER.trim(),
          appleIds: appMap(env.APP_STORE_APPLE_IDS, {}),
        }
      : null,
    rateLimit: env.RATE_LIMIT !== 'false',
    dataKeys: env.DATA_KEYS?.trim() || null,
    tlsCertFile: env.TLS_CERT_FILE?.trim() || null,
    tlsKeyFile: env.TLS_KEY_FILE?.trim() || null,
    requireTls: env.REQUIRE_TLS === 'true',
    smsAppHashes: Object.fromEntries((env.SMS_APP_HASHES ?? '').split(',').map((p) => p.trim().split(':')).filter((x) => x.length === 2 && /^[A-Za-z0-9+/_-]{11}$/.test(x[1]))),
  }
}
