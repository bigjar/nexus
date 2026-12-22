import { chromium, type Browser, type Page } from 'playwright'

export interface NativeTabInfo {
  tab_id: string
  target_id: string
  cdp_ws_url: string
  url: string
  title: string
  active: boolean
  can_go_back: boolean
  can_go_forward: boolean
  loading: boolean
}

export interface NativeSessionState {
  open: boolean
  native: true
  tab_id?: string
  target_id?: string
  cdp_ws_url?: string
  url?: string
  title?: string
  can_go_back?: boolean
  can_go_forward?: boolean
  loading?: boolean
  width?: number
  height?: number
  tabs: NativeTabInfo[]
}

export interface NativeTabResult {
  tab_id: string
  target_id: string
  cdp_ws_url: string
  url: string
  title: string
  state: NativeSessionState
}

export interface NativeCaptureResult {
  open: boolean
  url: string
  title: string
  tab_id: string
  mime_type: string
  width: number
  height: number
  image: string
}

export class NativeBrowserBridge {
  readonly baseUrl: string
  readonly token: string
  readonly enabled: boolean

  constructor() {
    const rawUrl = process.env.WORKBENCH_NATIVE_BROWSER_URL || ''
    const rawToken = process.env.WORKBENCH_NATIVE_BROWSER_TOKEN || ''
    this.baseUrl = rawUrl.replace(/\/+$/, '')
    this.token = rawToken
    this.enabled = Boolean(this.baseUrl && this.token.length >= 32)
  }

  private async post<T>(route: string, body: Record<string, unknown>): Promise<T> {
    if (!this.enabled) throw new Error('Native browser host is not enabled')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const response = await fetch(`${this.baseUrl}${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: controller.signal,
      })
      const payload = (await response.json()) as { ok: boolean; result?: T; error?: string }
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || `Native browser request failed (${response.status})`)
      }
      return payload.result as T
    } finally {
      clearTimeout(timer)
    }
  }

  ensureTab(session: string) {
    return this.post<NativeTabResult>('/session/ensure', { session })
  }

  createTab(session: string, url?: string, activate = true) {
    return this.post<NativeTabResult>('/tab/create', { session, url, activate })
  }

  selectTab(session: string, tabId: string) {
    return this.post<NativeTabResult>('/tab/select', { session, tab_id: tabId })
  }

  closeTab(session: string, tabId: string) {
    return this.post<NativeSessionState>('/tab/close', { session, tab_id: tabId })
  }

  closeSession(session: string) {
    return this.post<{ open: boolean }>('/session/close', { session })
  }

  clearProfile(session: string) {
    return this.post<{ open: boolean; profile_cleared: boolean }>('/session/clear', { session })
  }

  state(session: string) {
    return this.post<NativeSessionState>('/session/state', { session })
  }

  capture(session: string, tabId?: string) {
    return this.post<NativeCaptureResult>('/tab/capture', { session, ...(tabId ? { tab_id: tabId } : {}) })
  }

  async connectTab(cdpWsUrl: string): Promise<{ browser: Browser; page: Page }> {
    const browser = await chromium.connectOverCDP(cdpWsUrl, {
      noDefaults: true,
      timeout: 10000,
      headers: {
        authorization: `Bearer ${this.token}`,
      },
    })
    try {
      const page = browser.contexts()[0]?.pages()[0]
      if (!page) throw new Error('Native browser tab has no attachable page')
      return { browser, page }
    } catch (error) {
      await browser.close().catch(() => {})
      throw error
    }
  }
}
