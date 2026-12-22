// Native Electron WebContentsView browser manager with an authenticated
// loopback HTTP + RFC 6455 CDP WebSocket bridge backed by webContents.debugger.
// No --remote-debugging-port is ever opened; the main Workbench renderer stays isolated.
const http = require('node:http')
const crypto = require('node:crypto')
const path = require('node:path')

const MAX_TABS = 8
const MAX_SESSIONS = 32
const MAX_PAYLOAD_BYTES = 16_000_000

function sessionKeyFor(workspaceId, threadId) {
  return crypto.createHash('sha256').update(`${workspaceId || 'default'}:${threadId}`).digest('hex')
}

function isValidSessionKey(value) {
  return typeof value === 'string' && /^[a-f0-9]{16,128}$/.test(value)
}

function isValidTabId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)
}

function parseHttpUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return null
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return url.href
  } catch {
    return null
  }
}

function isAllowedNavigation(raw) {
  if (raw === 'about:blank') return true
  return parseHttpUrl(raw) !== null
}

function createMiniWs(socket) {
  let buf = Buffer.alloc(0)
  const handlers = { message: [], close: [] }
  let closed = false
  let fragOpcode = 0
  let fragChunks = []

  function emitClose() {
    if (closed) return
    closed = true
    for (const fn of handlers.close) {
      try { fn() } catch {}
    }
  }

  function sendFrame(opcode, payloadBuf) {
    if (closed || socket.destroyed || !socket.writable) return
    const len = payloadBuf.length
    let header
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len])
    } else if (len < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    try {
      socket.write(Buffer.concat([header, payloadBuf]))
    } catch {
      emitClose()
    }
  }

  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let offset = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        const big = buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_PAYLOAD_BYTES)) {
          socket.destroy()
          emitClose()
          return
        }
        len = Number(big)
        offset = 10
      }
      if (len > MAX_PAYLOAD_BYTES) {
        socket.destroy()
        emitClose()
        return
      }
      const maskLen = masked ? 4 : 0
      if (buf.length < offset + maskLen + len) return
      let payload = buf.subarray(offset + maskLen, offset + maskLen + len)
      if (masked) {
        const mask = buf.subarray(offset, offset + 4)
        payload = Buffer.from(payload)
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      }
      buf = buf.subarray(offset + maskLen + len)
      if (opcode === 0x8) {
        sendFrame(0x8, Buffer.alloc(0))
        socket.end()
        emitClose()
        return
      }
      if (opcode === 0x9) {
        sendFrame(0xA, payload)
        continue
      }
      if (opcode === 0xA) continue
      const op = opcode === 0 ? fragOpcode : opcode
      if (!fin) {
        if (opcode !== 0) fragOpcode = opcode
        fragChunks.push(payload)
        continue
      }
      const full = fragChunks.length ? Buffer.concat([...fragChunks, payload]) : payload
      fragChunks = []
      fragOpcode = 0
      if (op === 0x1) {
        const text = full.toString('utf8')
        for (const fn of handlers.message) {
          try { fn(text) } catch {}
        }
      }
    }
  })

  socket.on('close', emitClose)
  socket.on('error', emitClose)

  return {
    send(text) {
      sendFrame(0x1, Buffer.from(text, 'utf8'))
    },
    close() {
      if (!closed) {
        sendFrame(0x8, Buffer.alloc(0))
        socket.end()
        emitClose()
      }
    },
    on(event, fn) {
      handlers[event]?.push(fn)
    },
    isOpen() {
      return !closed && !socket.destroyed && socket.writable
    },
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => {
      data += chunk
      if (Buffer.byteLength(data) > 1_000_000) {
        req.destroy()
        reject(new Error('Request body too large'))
      }
    })
    req.on('end', () => {
      try {
        const parsed = data ? JSON.parse(data) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Invalid JSON object'))
          return
        }
        resolve(parsed)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

class NativeBrowserHost {
  constructor({ WebContentsView, session, app, getActiveWindow, notifyWindows }) {
    this.WebContentsView = WebContentsView
    this.session = session
    this.app = app
    this.getActiveWindow = getActiveWindow
    this.notifyWindows = notifyWindows
    this.token = crypto.randomBytes(32).toString('hex')
    this.server = null
    this.port = 0
    this.sessions = new Map()
    this.tabsById = new Map()
    this.configuredPartitions = new Set()
    this.windowBindings = new Map()
    this.notifyTimers = new Map()
    this.stopped = false
  }

  async start() {
    if (this.server) return { url: `http://127.0.0.1:${this.port}`, token: this.token }
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    server.on('upgrade', (req, socket) => {
      this.handleUpgrade(req, socket)
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    this.server = server
    this.port = server.address().port
    return { url: `http://127.0.0.1:${this.port}`, token: this.token }
  }

  async stop() {
    this.stopped = true
    for (const timer of this.notifyTimers.values()) clearTimeout(timer)
    this.notifyTimers.clear()
    for (const sessionKey of [...this.sessions.keys()]) {
      await this.closeSession(sessionKey).catch(() => {})
    }
    this.windowBindings.clear()
    if (this.server) {
      const server = this.server
      this.server = null
      await new Promise(resolve => server.close(() => resolve()))
    }
  }

  isAuthorized(req) {
    if (req.headers.origin) return false
    const auth = Buffer.from(req.headers.authorization || '')
    const expected = Buffer.from(`Bearer ${this.token}`)
    return auth.length === expected.length && crypto.timingSafeEqual(auth, expected)
  }

  ensurePartition(sessionKey) {
    const partition = `persist:nexus-browser-${sessionKey}`
    const ses = this.session.fromPartition(partition)
    if (!this.configuredPartitions.has(partition)) {
      this.configuredPartitions.add(partition)
      const allowed = new Set(['fullscreen', 'clipboard-sanitized-write', 'mediaKeySystem', 'pointerLock'])
      ses.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(allowed.has(permission))
      })
      ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission))
      ses.on('will-download', (_event, item) => {
        const downloadsDir = this.app?.getPath?.('downloads')
        if (downloadsDir) {
          item.setSaveDialogOptions({
            title: '保存浏览器下载文件',
            defaultPath: path.join(downloadsDir, path.basename(item.getFilename() || 'download')),
          })
        }
      })
    }
    return { partition, ses }
  }

  getOrCreateSession(sessionKey) {
    let record = this.sessions.get(sessionKey)
    if (!record) {
      if (this.sessions.size >= MAX_SESSIONS) {
        throw new Error('Browser session limit reached')
      }
      record = {
        key: sessionKey,
        tabs: new Map(),
        activeTabId: null,
        lastUsed: Date.now(),
      }
      this.sessions.set(sessionKey, record)
    }
    record.lastUsed = Date.now()
    return record
  }

  scheduleNotify(sessionKey) {
    if (this.stopped || this.notifyTimers.has(sessionKey)) return
    const timer = setTimeout(() => {
      this.notifyTimers.delete(sessionKey)
      if (this.stopped) return
      this.notifyWindows?.({
        sessionKey,
        state: this.sessionState(sessionKey),
      })
    }, 32)
    this.notifyTimers.set(sessionKey, timer)
  }

  attachDebugger(tab) {
    const wc = tab.view.webContents
    if (wc.isDestroyed()) throw new Error('Browser tab is destroyed')
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3')
    }
    if (!tab.debuggerListener) {
      tab.debuggerListener = (_event, method, params, cdpSessionId) => {
        const client = tab.cdpClient
        if (!client || !client.ws.isOpen()) return
        if (method === 'Target.attachedToTarget' && typeof params?.sessionId === 'string') {
          if (params.targetInfo?.type === 'iframe') {
            client.children.add(params.sessionId)
          } else {
            return
          }
        }
        if (method === 'Target.detachedFromTarget') {
          client.children.delete(params?.sessionId)
        }
        if (!cdpSessionId) {
          for (const alias of client.aliases) {
            client.ws.send(JSON.stringify({ method, params, sessionId: alias }))
          }
        } else if (client.children.has(cdpSessionId)) {
          client.ws.send(JSON.stringify({ method, params, sessionId: cdpSessionId }))
        }
      }
      wc.debugger.on('message', tab.debuggerListener)
      wc.debugger.on('detach', () => {
        if (tab.cdpClient) {
          tab.cdpClient.ws.close()
          tab.cdpClient = null
        }
      })
    }
  }

  async createTab(sessionKey, initialUrl, { activate = true } = {}) {
    const record = this.getOrCreateSession(sessionKey)
    if (record.tabs.size >= MAX_TABS) {
      throw new Error(`Tab limit is ${MAX_TABS}; close a tab first`)
    }
    const { partition } = this.ensurePartition(sessionKey)
    const view = new this.WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
        webviewTag: false,
      },
    })
    const wc = view.webContents
    const tabId = crypto.randomUUID()
    const tab = {
      id: tabId,
      sessionKey,
      view,
      targetId: '',
      hostWindow: null,
      debuggerListener: null,
      cdpClient: null,
      createdAt: Date.now(),
    }

    wc.on('will-attach-webview', event => event.preventDefault())
    wc.on('will-navigate', (event, nextUrl) => {
      if (!isAllowedNavigation(nextUrl)) event.preventDefault()
    })
    wc.setWindowOpenHandler(({ url: popupUrl }) => {
      const safeUrl = parseHttpUrl(popupUrl)
      if (!safeUrl) return { action: 'deny' }
      const current = this.sessions.get(sessionKey)
      if (!current) return { action: 'deny' }
      if (current.tabs.size < MAX_TABS) {
        void this.createTab(sessionKey, safeUrl, { activate: true }).catch(() => {})
      } else if (!wc.isDestroyed()) {
        void wc.loadURL(safeUrl).catch(() => {})
      }
      return { action: 'deny' }
    })

    for (const eventName of [
      'did-navigate',
      'did-navigate-in-page',
      'page-title-updated',
      'did-start-loading',
      'did-stop-loading',
      'did-fail-load',
    ]) {
      wc.on(eventName, () => this.scheduleNotify(sessionKey))
    }

    wc.on('destroyed', () => {
      this.cleanupTabRecord(tab)
    })

    // Attach to a visible window immediately (offscreen if panel not open yet)
    // so Chromium's compositor keeps BeginMainFrame active for Playwright actions.
    this.mountTabInitial(sessionKey, tab)

    await wc.loadURL('about:blank')
    this.attachDebugger(tab)
    const info = await wc.debugger.sendCommand('Target.getTargetInfo')
    tab.targetId = info?.targetInfo?.targetId || tabId

    record.tabs.set(tabId, tab)
    this.tabsById.set(tabId, tab)
    if (activate || !record.activeTabId) {
      record.activeTabId = tabId
    }
    this.applyWindowLayoutsForSession(sessionKey)

    if (initialUrl) {
      const safe = parseHttpUrl(initialUrl)
      if (!safe) throw new Error('Only HTTP(S) URLs without credentials are supported')
      void wc.loadURL(safe).catch(() => {})
    }

    this.scheduleNotify(sessionKey)
    return this.tabDescriptor(tab)
  }

  mountTabInitial(sessionKey, tab) {
    for (const [win, binding] of this.windowBindings.entries()) {
      if (!win.isDestroyed() && binding.sessionKey === sessionKey) {
        this.attachViewToWindow(tab, win, binding.visible ? binding.bounds : { x: -3000, y: 0, width: 1280, height: 800 }, binding.visible)
        return
      }
    }
    const fallbackWin = this.getActiveWindow?.()
    if (fallbackWin && !fallbackWin.isDestroyed()) {
      this.attachViewToWindow(tab, fallbackWin, { x: -3000, y: 0, width: 1280, height: 800 }, false)
    }
  }

  attachViewToWindow(tab, win, bounds, visible) {
    if (!tab || tab.view.webContents.isDestroyed() || !win || win.isDestroyed()) return
    if (tab.hostWindow && tab.hostWindow !== win && !tab.hostWindow.isDestroyed()) {
      try { tab.hostWindow.contentView.removeChildView(tab.view) } catch {}
      tab.hostWindow = null
    }
    if (tab.hostWindow !== win) {
      try { win.contentView.addChildView(tab.view) } catch {}
      tab.hostWindow = win
    }
    const safeBounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height)),
    }
    tab.view.setBounds(visible ? safeBounds : { x: -3000, y: 0, width: Math.max(800, safeBounds.width), height: Math.max(600, safeBounds.height) })
    tab.view.setVisible(Boolean(visible))
  }

  applyWindowLayoutsForSession(sessionKey) {
    const record = this.sessions.get(sessionKey)
    const activeTab = record?.activeTabId ? record.tabs.get(record.activeTabId) : null

    // Find windows currently displaying this session.
    let shownInWindow = false
    for (const [win, binding] of this.windowBindings.entries()) {
      if (win.isDestroyed()) {
        this.windowBindings.delete(win)
        continue
      }
      if (binding.sessionKey !== sessionKey) continue
      // Hide any previous view that is no longer the active tab.
      if (binding.attachedView && (!activeTab || binding.attachedView !== activeTab.view || !binding.visible)) {
        try { binding.attachedView.setVisible(false) } catch {}
      }
      if (activeTab && binding.visible) {
        this.attachViewToWindow(activeTab, win, binding.bounds, true)
        binding.attachedView = activeTab.view
        shownInWindow = true
      } else if (activeTab) {
        this.attachViewToWindow(activeTab, win, binding.bounds, false)
        binding.attachedView = activeTab.view
      } else {
        binding.attachedView = null
      }
    }

    // Keep non-active tabs in this session hidden offscreen so background work still ticks.
    if (record) {
      for (const tab of record.tabs.values()) {
        if (tab !== activeTab) {
          if (tab.hostWindow && !tab.hostWindow.isDestroyed()) {
            tab.view.setVisible(false)
            tab.view.setBounds({ x: -3000, y: 0, width: 1280, height: 800 })
          }
        } else if (!shownInWindow) {
          const fallbackWin = this.getActiveWindow?.()
          if (fallbackWin && !fallbackWin.isDestroyed()) {
            this.attachViewToWindow(tab, fallbackWin, { x: -3000, y: 0, width: 1280, height: 800 }, false)
          }
        }
      }
    }
  }

  syncBounds(win, request) {
    if (!win || win.isDestroyed()) return { ok: false }
    if (!this.windowBindings.has(win)) {
      win.once('closed', () => {
        this.detachWindow(win)
      })
    }
    const workspaceId = String(request?.workspaceId || 'default')
    const threadId = typeof request?.threadId === 'string' ? request.threadId : ''
    const prev = this.windowBindings.get(win)
    if (!threadId) {
      this.detachWindow(win)
      return { ok: true, attached: false }
    }
    const sessionKey = sessionKeyFor(workspaceId, threadId)
    const visible = Boolean(request?.visible) && Number(request?.width) >= 20 && Number(request?.height) >= 20
    const bounds = {
      x: Number(request?.x) || 0,
      y: Number(request?.y) || 0,
      width: Math.max(1, Number(request?.width) || 800),
      height: Math.max(1, Number(request?.height) || 600),
    }

    if (prev && prev.sessionKey && prev.sessionKey !== sessionKey && prev.attachedView) {
      try { prev.attachedView.setVisible(false) } catch {}
    }

    this.windowBindings.set(win, {
      sessionKey,
      visible,
      bounds,
      attachedView: prev?.sessionKey === sessionKey ? prev.attachedView : null,
    })
    this.applyWindowLayoutsForSession(sessionKey)
    return {
      ok: true,
      sessionKey,
      state: this.sessionState(sessionKey),
    }
  }

  detachWindow(win) {
    const binding = this.windowBindings.get(win)
    if (!binding) return
    if (binding.attachedView) {
      try { binding.attachedView.setVisible(false) } catch {}
    }
    this.windowBindings.delete(win)
  }

  tabDescriptor(tab) {
    const wc = tab.view.webContents
    const alive = !wc.isDestroyed()
    return {
      tab_id: tab.id,
      target_id: tab.targetId,
      cdp_ws_url: `ws://127.0.0.1:${this.port}/cdp/${tab.id}`,
      url: alive ? (wc.getURL() || 'about:blank').slice(0, 8192) : '',
      title: alive ? (wc.getTitle() || '').slice(0, 300) : '',
      can_go_back: alive ? wc.navigationHistory.canGoBack() : false,
      can_go_forward: alive ? wc.navigationHistory.canGoForward() : false,
      loading: alive ? wc.isLoading() : false,
      created_at: tab.createdAt,
    }
  }

  sessionState(sessionKey) {
    const record = this.sessions.get(sessionKey)
    if (!record || record.tabs.size === 0) {
      return { open: false, native: true, tabs: [] }
    }
    const tabs = []
    for (const tab of record.tabs.values()) {
      if (tab.view.webContents.isDestroyed()) continue
      const desc = this.tabDescriptor(tab)
      tabs.push({
        tab_id: desc.tab_id,
        target_id: desc.target_id,
        cdp_ws_url: desc.cdp_ws_url,
        url: desc.url,
        title: desc.title,
        active: tab.id === record.activeTabId,
        can_go_back: desc.can_go_back,
        can_go_forward: desc.can_go_forward,
        loading: desc.loading,
      })
    }
    const active = tabs.find(t => t.active) || tabs[0]
    if (!active) return { open: false, native: true, tabs: [] }
    const activeTab = record.tabs.get(active.tab_id)
    const bounds = activeTab?.view.getBounds() || { width: 1280, height: 800 }
    return {
      open: true,
      native: true,
      tab_id: active.tab_id,
      target_id: active.target_id,
      cdp_ws_url: active.cdp_ws_url,
      url: active.url,
      title: active.title,
      can_go_back: active.can_go_back,
      can_go_forward: active.can_go_forward,
      loading: active.loading,
      width: Math.max(1, bounds.width),
      height: Math.max(1, bounds.height),
      tabs,
    }
  }

  selectTab(sessionKey, tabId) {
    const record = this.sessions.get(sessionKey)
    if (!record || !record.tabs.has(tabId)) throw new Error('Tab does not belong to this chat')
    record.activeTabId = tabId
    record.lastUsed = Date.now()
    this.applyWindowLayoutsForSession(sessionKey)
    this.scheduleNotify(sessionKey)
    return this.tabDescriptor(record.tabs.get(tabId))
  }

  cleanupTabRecord(tab) {
    if (tab.cdpClient) {
      tab.cdpClient.ws.close()
      tab.cdpClient = null
    }
    this.tabsById.delete(tab.id)
    if (tab.hostWindow && !tab.hostWindow.isDestroyed()) {
      try { tab.hostWindow.contentView.removeChildView(tab.view) } catch {}
    }
    tab.hostWindow = null
    const record = this.sessions.get(tab.sessionKey)
    if (record) {
      record.tabs.delete(tab.id)
      if (record.activeTabId === tab.id) {
        const next = record.tabs.keys().next().value || null
        record.activeTabId = next
      }
      this.applyWindowLayoutsForSession(tab.sessionKey)
      this.scheduleNotify(tab.sessionKey)
    }
  }

  async closeTab(sessionKey, tabId) {
    const record = this.sessions.get(sessionKey)
    const tab = record?.tabs.get(tabId)
    if (!tab) throw new Error('Tab does not belong to this chat')
    this.cleanupTabRecord(tab)
    const wc = tab.view.webContents
    if (!wc.isDestroyed()) {
      try { if (wc.debugger.isAttached()) wc.debugger.detach() } catch {}
      try { wc.close() } catch {}
    }
    return this.sessionState(sessionKey)
  }

  async closeSession(sessionKey) {
    const record = this.sessions.get(sessionKey)
    if (!record) return { open: false }
    const tabs = [...record.tabs.values()]
    this.sessions.delete(sessionKey)
    for (const tab of tabs) {
      if (tab.cdpClient) {
        tab.cdpClient.ws.close()
        tab.cdpClient = null
      }
      this.tabsById.delete(tab.id)
      if (tab.hostWindow && !tab.hostWindow.isDestroyed()) {
        try { tab.hostWindow.contentView.removeChildView(tab.view) } catch {}
      }
      tab.hostWindow = null
      const wc = tab.view.webContents
      if (!wc.isDestroyed()) {
        try { if (wc.debugger.isAttached()) wc.debugger.detach() } catch {}
        try { wc.close() } catch {}
      }
    }
    for (const binding of this.windowBindings.values()) {
      if (binding.sessionKey === sessionKey) binding.attachedView = null
    }
    this.scheduleNotify(sessionKey)
    return { open: false }
  }

  async clearProfile(sessionKey) {
    await this.closeSession(sessionKey)
    const partition = `persist:nexus-browser-${sessionKey}`
    const ses = this.session.fromPartition(partition)
    await ses.clearStorageData().catch(() => {})
    await ses.clearCache().catch(() => {})
    return { open: false, profile_cleared: true }
  }

  async captureTab(sessionKey, tabId) {
    const record = this.sessions.get(sessionKey)
    const tab = (tabId && record?.tabs.get(tabId)) || (record?.activeTabId ? record.tabs.get(record.activeTabId) : null)
    if (!tab || tab.view.webContents.isDestroyed()) throw new Error('No open browser tab')
    const wc = tab.view.webContents
    const image = await wc.capturePage()
    const size = image.getSize()
    const jpeg = image.toJPEG(72)
    return {
      open: true,
      url: (wc.getURL() || '').slice(0, 8192),
      title: (wc.getTitle() || '').slice(0, 300),
      tab_id: tab.id,
      mime_type: 'image/jpeg',
      width: Math.max(1, size.width),
      height: Math.max(1, size.height),
      image: jpeg.toString('base64'),
    }
  }

  async handleIpc(win, request) {
    const action = request?.action
    if (action === 'syncBounds') return this.syncBounds(win, request)
    if (action === 'detach') {
      this.detachWindow(win)
      return { ok: true }
    }
    if (action === 'getState') {
      if (typeof request?.threadId !== 'string' || !request.threadId) return { open: false, native: true, tabs: [] }
      return this.sessionState(sessionKeyFor(request.workspaceId, request.threadId))
    }
    throw new Error('Unsupported native browser IPC action')
  }

  async handleHttp(req, res) {
    if (!this.isAuthorized(req)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST required' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const sessionKey = body.session
      if (!isValidSessionKey(sessionKey)) throw new Error('Invalid session key')

      if (req.url === '/session/ensure') {
        const record = this.sessions.get(sessionKey)
        const active = record?.activeTabId ? record.tabs.get(record.activeTabId) : null
        if (active && !active.view.webContents.isDestroyed()) {
          this.attachDebugger(active)
          sendJson(res, 200, { ok: true, result: { ...this.tabDescriptor(active), state: this.sessionState(sessionKey) } })
          return
        }
        const created = await this.createTab(sessionKey, undefined, { activate: true })
        sendJson(res, 200, { ok: true, result: { ...created, state: this.sessionState(sessionKey) } })
        return
      }
      if (req.url === '/tab/create') {
        const created = await this.createTab(sessionKey, body.url, { activate: body.activate !== false })
        sendJson(res, 200, { ok: true, result: { ...created, state: this.sessionState(sessionKey) } })
        return
      }
      if (req.url === '/tab/select') {
        if (!isValidTabId(body.tab_id)) throw new Error('Invalid tab_id')
        const selected = this.selectTab(sessionKey, body.tab_id)
        sendJson(res, 200, { ok: true, result: { ...selected, state: this.sessionState(sessionKey) } })
        return
      }
      if (req.url === '/tab/close') {
        if (!isValidTabId(body.tab_id)) throw new Error('Invalid tab_id')
        const state = await this.closeTab(sessionKey, body.tab_id)
        sendJson(res, 200, { ok: true, result: state })
        return
      }
      if (req.url === '/session/close') {
        const state = await this.closeSession(sessionKey)
        sendJson(res, 200, { ok: true, result: state })
        return
      }
      if (req.url === '/session/clear') {
        const state = await this.clearProfile(sessionKey)
        sendJson(res, 200, { ok: true, result: state })
        return
      }
      if (req.url === '/session/state') {
        sendJson(res, 200, { ok: true, result: this.sessionState(sessionKey) })
        return
      }
      if (req.url === '/tab/capture') {
        const captured = await this.captureTab(sessionKey, typeof body.tab_id === 'string' ? body.tab_id : undefined)
        sendJson(res, 200, { ok: true, result: captured })
        return
      }
      sendJson(res, 404, { ok: false, error: 'Unknown route' })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  handleUpgrade(req, socket) {
    if (!this.isAuthorized(req)) {
      socket.destroy()
      return
    }
    const match = typeof req.url === 'string' ? req.url.match(/^\/cdp\/([A-Za-z0-9_-]{1,160})$/) : null
    if (!match) {
      socket.destroy()
      return
    }
    const tab = this.tabsById.get(match[1])
    if (!tab || tab.view.webContents.isDestroyed()) {
      socket.destroy()
      return
    }
    try {
      this.attachDebugger(tab)
    } catch {
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || !key) {
      socket.destroy()
      return
    }
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )

    if (tab.cdpClient) {
      tab.cdpClient.ws.close()
      tab.cdpClient = null
    }
    const ws = createMiniWs(socket)
    const client = {
      ws,
      aliases: new Set(['root']),
      children: new Set(),
      browsers: new Set(),
    }
    tab.cdpClient = client
    ws.on('close', () => {
      if (tab.cdpClient === client) tab.cdpClient = null
    })

    const wc = tab.view.webContents
    const targetInfo = () => ({
      targetId: tab.targetId,
      type: 'page',
      title: wc.isDestroyed() ? '' : wc.getTitle() || '',
      url: wc.isDestroyed() ? 'about:blank' : wc.getURL() || 'about:blank',
      attached: true,
      canAccessOpener: false,
      browserContextId: `native-${tab.sessionKey.slice(0, 16)}`,
    })

    ws.on('message', async raw => {
      if (tab.cdpClient !== client || wc.isDestroyed()) return
      let msg
      try {
        msg = JSON.parse(raw)
        if (!Number.isInteger(msg.id) || typeof msg.method !== 'string' || msg.method.length > 120) {
          throw new Error('Invalid CDP message')
        }
      } catch {
        ws.close()
        return
      }
      const { id, method, params = {}, sessionId } = msg
      const reply = result => ws.send(JSON.stringify({ id, result, ...(sessionId ? { sessionId } : {}) }))
      const fail = err =>
        ws.send(
          JSON.stringify({
            id,
            error: { code: -32000, message: String(err?.message || err) },
            ...(sessionId ? { sessionId } : {}),
          }),
        )

      if (!sessionId || client.browsers.has(sessionId)) {
        if (method === 'Target.attachToBrowserTarget') {
          const alias = `browser-${crypto.randomBytes(8).toString('hex')}`
          client.browsers.add(alias)
          return reply({ sessionId: alias })
        }
        if (method === 'Browser.getVersion') {
          return reply({
            protocolVersion: '1.3',
            product: `Chrome/${process.versions.chrome}`,
            revision: 'electron',
            userAgent: wc.getUserAgent(),
            jsVersion: process.versions.v8,
          })
        }
        if (method === 'Target.getBrowserContexts') return reply({ browserContextIds: [] })
        if (method === 'Target.getTargets') return reply({ targetInfos: [targetInfo()] })
        if (method === 'Target.setDiscoverTargets') return reply({})
        if (method === 'Target.setAutoAttach') {
          reply({})
          if (params.autoAttach) {
            ws.send(
              JSON.stringify({
                method: 'Target.attachedToTarget',
                params: { sessionId: 'root', targetInfo: targetInfo(), waitingForDebugger: false },
              }),
            )
          }
          return
        }
        if (method === 'Target.attachToTarget' && params.targetId === tab.targetId) {
          const alias = `cdp-${crypto.randomBytes(8).toString('hex')}`
          client.aliases.add(alias)
          return reply({ sessionId: alias })
        }
        if (method === 'Target.detachFromTarget') {
          client.aliases.delete(params.sessionId)
          client.browsers.delete(params.sessionId)
          return reply({})
        }
        if (method === 'Target.getTargetInfo') return reply({ targetInfo: targetInfo() })
        return fail(`Unsupported browser CDP method: ${method}`)
      }

      if (method === 'Target.getTargetInfo') return reply({ targetInfo: targetInfo() })
      if (method === 'Page.navigate') {
        if (!isAllowedNavigation(String(params.url || ''))) {
          return fail('Only HTTP(S) URLs without credentials are supported')
        }
      }
      if (method === 'Target.detachFromTarget' && !client.children.has(String(params.sessionId))) {
        return reply({})
      }
      try {
        const forwardedParams =
          method === 'Target.setAutoAttach'
            ? { ...params, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }
            : params
        const res = client.aliases.has(sessionId)
          ? await wc.debugger.sendCommand(method, forwardedParams)
          : await wc.debugger.sendCommand(method, forwardedParams, sessionId)
        reply(res || {})
      } catch (error) {
        fail(error)
      }
    })
  }
}

module.exports = { NativeBrowserHost, sessionKeyFor }
