// App analytics: what the app tells the server so staff can see usage and app health (Portal › App analytics).
// Only launches (with how long the app took to start), screen routes without ids, and error names. No personal data:
// the install id is random, kept per installation, and not the phone's id. Sent in small batches, at most every 30
// seconds and when the app goes to the background; failures are dropped quietly (analytics never gets in the way).
import * as Application from 'expo-application'
import * as SecureStore from 'expo-secure-store'
import { AppState, Platform } from 'react-native'
import { APP_EVENTS_MAX, type AppEventInput } from '../../shared/api'
import { api } from './api'
import { APP } from './variant'

/** When the JavaScript started: the launch time is measured from here to the first screen. */
const STARTED = Date.now()
const KEY_INSTALL = 'moqoqo.installId'
const FLUSH_MS = 30_000
const MAX_QUEUE = 200

let queue: AppEventInput[] = []
let installId: Promise<string> | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let sending = false
let launched = false

function getInstallId(): Promise<string> {
  installId ??= (async () => {
    let id = await SecureStore.getItemAsync(KEY_INSTALL).catch(() => null)
    if (!id) {
      id = `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
      await SecureStore.setItemAsync(KEY_INSTALL, id).catch(() => {})
    }
    return id
  })()
  return installId
}

async function flush(): Promise<void> {
  if (timer) clearTimeout(timer)
  timer = null
  if (sending || !queue.length) return
  sending = true
  const batch = queue.slice(0, APP_EVENTS_MAX)
  try {
    await api('/v1/analytics/events', {
      body: {
        app: APP,
        platform: Platform.OS === 'ios' ? 'ios' : 'android',
        appVersion: Application.nativeApplicationVersion ?? '0.0.0',
        installId: await getInstallId(),
        events: batch,
      },
    })
  } catch {
    // Offline or refused: these events are dropped, not retried, so nothing piles up.
  } finally {
    queue = queue.slice(batch.length)
    sending = false
    if (queue.length) schedule()
  }
}

function schedule() {
  if (!timer) timer = setTimeout(() => void flush(), FLUSH_MS)
}

function track(e: Omit<AppEventInput, 'at'>) {
  if (queue.length >= MAX_QUEUE) return
  queue.push({ ...e, at: new Date().toISOString() })
  if (queue.length >= APP_EVENTS_MAX) void flush()
  else schedule()
}

/** The first screen is up: how long the app took to start. Once per launch. */
export function trackLaunch() {
  if (launched) return
  launched = true
  track({ type: 'launch', name: 'cold', ms: Date.now() - STARTED })
}

/** A screen opened, as its route without ids ("/ecosure/claims", "/chat/[id]"). */
export function trackScreen(route: string) {
  track({ type: 'screen', name: route })
}

/** An error the app didn't handle: its name and first line only. */
export function trackError(error: unknown) {
  const e = error instanceof Error ? error : new Error(String(error))
  track({ type: 'error', name: `${e.name}: ${(e.message ?? '').split('\n')[0]}`.slice(0, 200) })
  void flush()
}

/** Sends what's waiting when the app goes to the background, and reports errors the app didn't handle. */
export function startAnalytics() {
  AppState.addEventListener('change', (s) => {
    if (s !== 'active') void flush()
  })
  const errorUtils = (globalThis as { ErrorUtils?: { getGlobalHandler(): (e: unknown, fatal?: boolean) => void; setGlobalHandler(h: (e: unknown, fatal?: boolean) => void): void } }).ErrorUtils
  if (errorUtils) {
    const previous = errorUtils.getGlobalHandler()
    errorUtils.setGlobalHandler((e, fatal) => {
      trackError(e)
      previous(e, fatal)
    })
  }
}
