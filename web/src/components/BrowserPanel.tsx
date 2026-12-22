import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ProjectUploadPicker } from './ProjectUploadPicker'
import { BrowserExtensionConnection } from './BrowserExtensionConnection'
import { ImageSearchPanel } from './ImageSearchPanel'
import { ConfirmDialog } from './InteractionSurface'
import { rememberBrowserSite } from '../lib/browser-launcher'
import { BrowserPaneContext } from '../lib/browser-pane'
import { formatError } from '../lib/errors'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Download as DownloadIcon,
  Ellipsis,
  Globe,
  Hand,
  Image as ImageIcon,
  Link2,
  LoaderCircle,
  Lock,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  TextSelect,
  Trash2,
  Upload,
  X,
} from 'lucide-react'

type Download = { id: string; name: string; status: 'receiving' | 'ready' | 'failed'; size?: number; error?: string }
type View = {
  open: boolean
  native?: boolean
  busy?: boolean
  manual?: boolean
  profile_persistent?: boolean
  external?: { endpoint: string; selected_tab_only: boolean }
  downloads?: Download[]
  url?: string
  title?: string
  can_go_back?: boolean
  can_go_forward?: boolean
  loading?: boolean
  view_id?: string
  width?: number
  height?: number
  image?: string
  frame_seq?: number
  tab_id?: string
  tabs?: { tab_id: string; title: string; url: string; active: boolean }[]
  uploads?: { index: number; label: string; multiple: boolean; accept: string; disabled: boolean }[]
}
type Frame = { src: string; id: string; sequence: number; width: number; height: number }
type BrowserConfirm = { kind: 'close-all' } | { kind: 'delete-download'; item: Download } | { kind: 'clear-profile' } | null

function formatBytes(size?: number): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '未知大小'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(2)} MB`
}

const GLOBAL_OVERLAY_SELECTOR = [
  'dialog[open]',
  '[role="dialog"]',
  '[role="menu"]',
  '.shell-menu',
  '.profile-settings-menu',
  '.command-palette',
  '.modal-backdrop',
  '.settings-modal',
  '.settings-overlay',
  '.popover-menu',
].join(',')

function hasGlobalOverlay(panelEl: HTMLElement | null): boolean {
  const nodes = document.querySelectorAll(GLOBAL_OVERLAY_SELECTOR)
  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue
    if (panelEl && panelEl.contains(node)) continue
    const style = window.getComputedStyle(node)
    if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) return true
    }
  }
  return false
}

export function BrowserPanel({
  threadId,
  workspaceId,
  running,
  onClose,
  onInputBusy,
  supportsImages,
  onReference,
  expanded: controlledExpanded,
  onExpandedChange,
  visible = true,
}: {
  threadId: string | null
  workspaceId: string
  running: boolean
  onClose: () => void
  onInputBusy: (busy: boolean) => void
  supportsImages: boolean
  onReference: (text: string, attachments?: { id: string }[]) => void
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  visible?: boolean
}) {
  const [uploadOpen, setUploadOpen] = useState(false)
  const [view, setView] = useState<View>({ open: false })
  const [frame, setFrame] = useState<Frame>()
  const [paintedViewId, setPaintedViewId] = useState<string>()
  const [address, setAddress] = useState('')
  const [text, setText] = useState('')
  const [manual, setManual] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [downloadsOpen, setDownloadsOpen] = useState(false)
  const [imageSearchOpen, setImageSearchOpen] = useState(false)
  const [externalOpen, setExternalOpen] = useState(false)
  const [endpoint, setEndpoint] = useState('http://127.0.0.1:9222')
  const [externalTabs, setExternalTabs] = useState<{ candidate_id: string; title: string; url: string }[]>([])
  const [localExpanded, setLocalExpanded] = useState(false)
  const [globalOverlayOpen, setGlobalOverlayOpen] = useState(false)
  const expanded = controlledExpanded ?? localExpanded
  const setExpanded = (value: boolean) => {
    if (onExpandedChange) onExpandedChange(value)
    else setLocalExpanded(value)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [connected, setConnected] = useState(true)
  const [confirmAction, setConfirmAction] = useState<BrowserConfirm>(null)

  const setBrowserPane = useContext(BrowserPaneContext)
  const hostedInShell = Boolean(setBrowserPane)
  const alive = useRef(true)
  const inputBusy = useRef(false)
  const painted = useRef<Frame | undefined>(undefined)
  const panelRef = useRef<HTMLElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const screenRef = useRef<HTMLDivElement>(null)
  const errorKind = useRef<'input' | 'connection' | undefined>(undefined)
  const refreshRef = useRef<() => void>(() => {})
  const inputRef = useRef<(action: string, args?: Record<string, unknown>) => Promise<boolean>>(async () => false)
  const nativeSessionKeyRef = useRef<string | undefined>(undefined)

  const nativeBridge = window.workbenchDesktop?.nativeBrowser
  const isNativeActive = Boolean(nativeBridge && view.native && view.open && !view.external)
  const isNativeCapable = Boolean(nativeBridge && (view.native || !view.open) && !view.external)
  const locked = !visible || running || Boolean(view.busy) || busy || !connected
  const canControl = (manual || isNativeCapable) && !locked
  const visibleFrame = frame && frame.id === view.view_id ? frame : undefined
  const hasPaintedFrame = isNativeActive ? Boolean(view.open) : Boolean(visibleFrame && paintedViewId === view.view_id)
  const canAct = isNativeActive ? !locked : manual && !locked && hasPaintedFrame
  const localOverlayOpen = moreOpen || externalOpen || downloadsOpen || uploadOpen || imageSearchOpen || Boolean(confirmAction)
  const nativeOccluded = localOverlayOpen || globalOverlayOpen

  useEffect(() => {
    if ((running || view.busy) && !view.manual) setManual(false)
  }, [running, view.busy, view.manual])

  // Watch global modals / dropdowns so native WebContentsView never covers them.
  useEffect(() => {
    if (!nativeBridge || !visible) {
      setGlobalOverlayOpen(false)
      return
    }
    const check = () => setGlobalOverlayOpen(hasGlobalOverlay(panelRef.current))
    check()
    const observer = new MutationObserver(check)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'class', 'style', 'hidden', 'aria-hidden'],
    })
    return () => observer.disconnect()
  }, [nativeBridge, visible])

  // Instant 0ms updates pushed from Electron main WebContentsView events.
  useEffect(() => {
    const subscribe = window.workbenchDesktop?.onNativeBrowserChanged
    if (!subscribe || !threadId) return
    return subscribe(payload => {
      if (!alive.current) return
      if (nativeSessionKeyRef.current && payload.sessionKey !== nativeSessionKeyRef.current) return
      const ns = payload.state as View | undefined
      if (!ns) return
      setView(current => {
        if (current.external) return current
        return {
          ...current,
          open: ns.open,
          native: true,
          url: ns.url,
          title: ns.title,
          tab_id: ns.tab_id,
          tabs: ns.tabs,
          can_go_back: ns.can_go_back,
          can_go_forward: ns.can_go_forward,
          loading: ns.loading,
          width: ns.width,
          height: ns.height,
          view_id: current.view_id || (ns.tab_id ? `native-${ns.tab_id}` : undefined),
          frame_seq: current.frame_seq || 1,
        }
      })
      if (ns.url) {
        setAddress(current => (document.activeElement?.getAttribute('aria-label') === '浏览器地址' ? current : ns.url!))
      }
      if (ns.open && ns.url) {
        rememberBrowserSite(workspaceId, threadId, ns.url, ns.title)
      }
    })
  }, [threadId, workspaceId])

  // Sync native WebContentsView bounds with the panel viewport rect.
  const syncNativeBounds = useCallback(() => {
    if (!nativeBridge) return
    if (!visible || !threadId || !isNativeActive || nativeOccluded || !screenRef.current) {
      void nativeBridge({ action: 'detach' }).catch(() => {})
      return
    }
    const rect = screenRef.current.getBoundingClientRect()
    if (rect.width < 20 || rect.height < 20) {
      void nativeBridge({ action: 'detach' }).catch(() => {})
      return
    }
    void nativeBridge({
      action: 'syncBounds',
      workspaceId,
      threadId,
      visible: true,
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    })
      .then(result => {
        if (result?.sessionKey) nativeSessionKeyRef.current = result.sessionKey
      })
      .catch(() => {})
  }, [nativeBridge, visible, threadId, isNativeActive, nativeOccluded, workspaceId])

  useLayoutEffect(() => {
    syncNativeBounds()
    const raf = requestAnimationFrame(syncNativeBounds)
    return () => cancelAnimationFrame(raf)
  }, [syncNativeBounds, expanded, view.tab_id, error])

  useEffect(() => {
    if (!nativeBridge) return
    const el = screenRef.current
    const ro = el ? new ResizeObserver(() => syncNativeBounds()) : null
    if (el && ro) ro.observe(el)
    window.addEventListener('resize', syncNativeBounds)
    window.addEventListener('scroll', syncNativeBounds, true)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', syncNativeBounds)
      window.removeEventListener('scroll', syncNativeBounds, true)
      void nativeBridge({ action: 'detach' }).catch(() => {})
    }
  }, [nativeBridge, syncNativeBounds])

  // Poll backend metadata (calm 1200ms in native mode, fast 80ms in fallback image mode).
  useEffect(() => {
    alive.current = true
    let disposed = false
    let timer: number | undefined
    let after: number | undefined
    let request: AbortController | undefined
    let requestVersion = 0
    let tabId: string | undefined
    let lastSite: string | undefined

    const poll = async () => {
      if (disposed || !visible || !threadId || document.visibilityState !== 'visible') return
      const version = ++requestVersion
      const controller = new AbortController()
      request = controller
      let nextDelay = 250
      try {
        const query = new URLSearchParams({
          workspace_id: workspaceId,
          ...(after === undefined ? {} : { after: String(after), ...(tabId ? { tab_id: tabId } : {}) }),
        })
        const response = await fetch(`/api/browser/${encodeURIComponent(threadId)}?${query}`, {
          signal: controller.signal,
          cache: 'no-store',
        })
        const payload = await response.json()
        if (!response.ok || !payload.ok) throw Error(payload.detail ?? payload.error ?? '无法读取浏览器画面')
        if (disposed || version !== requestVersion) return
        const next = payload.result as View
        if (next.open && next.url && !next.external) {
          const site = JSON.stringify([next.url, next.title])
          if (site !== lastSite) {
            rememberBrowserSite(workspaceId, threadId, next.url, next.title)
            lastSite = site
          }
        }
        if (tabId && next.tab_id !== tabId) {
          after = undefined
          setFrame(undefined)
          painted.current = undefined
        }
        setConnected(true)
        setView(next)
        tabId = next.tab_id
        if (next.open && typeof next.manual === 'boolean') setManual(next.manual)
        if (errorKind.current === 'connection') {
          setError('')
          errorKind.current = undefined
        }
        if (!next.open) {
          setFrame(undefined)
          painted.current = undefined
          after = undefined
          if (document.activeElement?.getAttribute('aria-label') !== '浏览器地址') setAddress('')
          nextDelay = next.native ? 900 : 250
        } else if (next.native && !next.external) {
          // Native WebContentsView renders at 60fps directly; metadata poll stays ultra-light.
          nextDelay = next.busy || running ? 500 : 1200
        } else if (next.image && next.view_id && next.width && next.height) {
          setFrame({
            src: `data:image/jpeg;base64,${next.image}`,
            id: next.view_id,
            sequence: next.frame_seq!,
            width: next.width,
            height: next.height,
          })
          after = next.frame_seq
          nextDelay = 80
        } else {
          nextDelay = 160
        }
        if (next.url) {
          setAddress(current => (document.activeElement?.getAttribute('aria-label') === '浏览器地址' ? current : next.url!))
        }
      } catch (caught) {
        if (!disposed && version === requestVersion && !controller.signal.aborted) {
          errorKind.current = 'connection'
          setConnected(false)
          setFrame(undefined)
          painted.current = undefined
          setError(caught instanceof Error ? caught.message : '浏览器连接中断')
          nextDelay = 500
        }
      } finally {
        if (!disposed && version === requestVersion) timer = window.setTimeout(poll, nextDelay)
      }
    }

    const wake = () => {
      after = undefined
      if (timer !== undefined) clearTimeout(timer)
      requestVersion++
      request?.abort()
      void poll()
    }
    refreshRef.current = wake
    const visibility = () => {
      if (document.visibilityState === 'visible') wake()
      else {
        requestVersion++
        if (timer !== undefined) clearTimeout(timer)
        request?.abort()
      }
    }
    document.addEventListener('visibilitychange', visibility)
    void poll()
    return () => {
      disposed = true
      alive.current = false
      if (timer !== undefined) clearTimeout(timer)
      request?.abort()
      document.removeEventListener('visibilitychange', visibility)
      onInputBusy(false)
    }
  }, [threadId, workspaceId, onInputBusy, visible, running])

  async function operation(path: string, args: Record<string, unknown> = {}) {
    if (!visible || !threadId || inputBusy.current) throw Error('浏览器面板未显示或操作正在进行')
    inputBusy.current = true
    setBusy(true)
    onInputBusy(true)
    setError('')
    try {
      const response = await fetch(`/api/browser/${encodeURIComponent(threadId)}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace_id: workspaceId, ...args }),
      })
      const value = await response.json()
      if (!response.ok || value.ok === false) throw Error(value.detail ?? value.error ?? '浏览器操作失败')
      return value
    } finally {
      inputBusy.current = false
      if (alive.current) {
        setBusy(false)
        onInputBusy(false)
        refreshRef.current()
      }
    }
  }

  async function control() {
    if (!isNativeActive) {
      setFrame(undefined)
      painted.current = undefined
      setPaintedViewId(undefined)
    }
    try {
      const value = await operation('control', { action: manual ? 'release' : 'takeover' })
      if (alive.current) setManual(value.result?.manual === true)
    } catch (caught) {
      if (alive.current) setError(String(caught))
    }
  }

  async function capture() {
    const viewId = isNativeActive ? view.view_id || `native-${view.tab_id || 'tab'}` : painted.current?.id
    const seq = isNativeActive ? view.frame_seq || 1 : painted.current?.sequence
    if (!viewId || !seq) return
    if (!isNativeActive && viewId !== view.view_id) return
    try {
      const result = await operation('capture', { view_id: viewId, frame_seq: seq })
      if (alive.current && result.attachment?.id) {
        onReference(`请分析我选择的浏览器截图。页面：${view.title || '网页'}（${view.url}）。`, [{ id: result.attachment.id }])
      } else if (alive.current) {
        throw Error('截图附件保存未确认')
      }
    } catch (caught) {
      if (alive.current) setError(String(caught))
    }
  }

  async function download(item: Download, action: 'read' | 'delete') {
    try {
      const value = await operation('downloads', { action, download_id: item.id })
      if (action === 'read') {
        const bytes = Uint8Array.from(atob(value.result.data), c => c.charCodeAt(0))
        const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
        const link = document.createElement('a')
        link.href = url
        link.download = value.result.download.name
        link.click()
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      } else if (alive.current) {
        setView(current => ({ ...current, downloads: value.result.downloads }))
      }
    } catch (caught) {
      if (alive.current) setError(String(caught))
    }
  }

  async function executeClearProfile() {
    setConfirmAction(null)
    try {
      await operation('profile', { action: 'clear', input_id: crypto.randomUUID() })
      if (alive.current) {
        setManual(false)
        setMoreOpen(false)
        setDownloadsOpen(false)
        setView({ open: false, native: Boolean(nativeBridge) })
        setFrame(undefined)
        painted.current = undefined
      }
    } catch (caught) {
      if (alive.current) setError(formatError(caught))
    }
  }

  function requestClosePage() {
    if (!view.external && (view.tabs?.length || 0) > 1) {
      setConfirmAction({ kind: 'close-all' })
      return
    }
    void input('close')
  }

  async function external(action: 'list' | 'attach' | 'detach', candidate_id?: string) {
    try {
      const value = await operation('external', { action, endpoint, candidate_id, input_id: crypto.randomUUID() })
      if (!alive.current) return
      if (action === 'list') setExternalTabs(value.result.tabs)
      else {
        setExternalTabs([])
        setExternalOpen(false)
        setMoreOpen(false)
        setManual(action === 'attach')
        setFrame(undefined)
        painted.current = undefined
      }
    } catch (caught) {
      if (alive.current) setError(String(caught))
    }
  }

  async function referenceSelection() {
    const viewId = isNativeActive ? view.view_id || `native-${view.tab_id || 'tab'}` : painted.current?.id
    if (!viewId || (!isNativeActive && viewId !== view.view_id)) return
    try {
      const value = await operation('selection', { view_id: viewId })
      if (alive.current && value.attachment?.id) {
        setMoreOpen(false)
        onReference(`请结合我选择的网页文字继续分析。来源：${view.url}`, [{ id: value.attachment.id }])
      } else if (alive.current) {
        throw Error('页面选区快照保存未确认')
      }
    } catch (caught) {
      if (alive.current) setError(String(caught))
    }
  }

  async function input(action: string, args: Record<string, unknown> = {}) {
    if (!threadId || inputBusy.current || locked || (!manual && !isNativeCapable)) return false
    if (!isNativeActive && action !== 'navigate' && action !== 'tab_open' && (!painted.current || painted.current.id !== view.view_id)) {
      setError('页面正在更新，请等待新画面再操作')
      return false
    }
    inputBusy.current = true
    setBusy(true)
    onInputBusy(true)
    setError('')
    try {
      const response = await fetch(`/api/browser/${encodeURIComponent(threadId)}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspace_id: workspaceId,
          input_id: crypto.randomUUID(),
          action,
          view_id: isNativeActive ? view.view_id : painted.current?.id,
          ...args,
        }),
      })
      const payload = await response.json()
      if (!response.ok || !payload.ok) throw Error(payload.detail ?? payload.error ?? '浏览器操作失败')
      if (alive.current) {
        if (!isNativeActive) {
          painted.current = undefined
          if (action === 'close' || action === 'tab_select' || action === 'tab_close') setFrame(undefined)
        } else if (action === 'close') {
          setMoreOpen(false)
        }
        refreshRef.current()
      }
      return true
    } catch (caught) {
      if (alive.current) {
        errorKind.current = 'input'
        setError(`${caught instanceof Error ? caught.message : '浏览器操作失败'}。操作不会自动重试。`)
      }
      return false
    } finally {
      inputBusy.current = false
      if (alive.current) {
        setBusy(false)
        onInputBusy(false)
      }
    }
  }

  inputRef.current = input

  useEffect(() => {
    if (!setBrowserPane) return
    setBrowserPane({
      open: view.open,
      title: view.title || '',
      url: view.url || '',
      loading: Boolean(view.loading),
      tabs: (view.tabs || []).map(tab => ({
        id: tab.tab_id,
        title: tab.title,
        url: tab.url,
        active: tab.active,
      })),
      canAct,
      select: tabId => {
        void inputRef.current('tab_select', { tab_id: tabId })
      },
      close: tabId => {
        void inputRef.current('tab_close', { tab_id: tabId })
      },
    })
  }, [setBrowserPane, view.open, view.title, view.url, view.loading, view.tabs, canAct])

  useEffect(() => () => setBrowserPane?.(null), [setBrowserPane])

  useEffect(() => setUploadOpen(false), [view.tab_id, running])

  function coordinates(event: { clientX: number; clientY: number }) {
    const image = imageRef.current
    const current = painted.current
    if (!image || !current) return undefined
    const bounds = image.getBoundingClientRect()
    const x = Math.floor(((event.clientX - bounds.left) / bounds.width) * current.width)
    const y = Math.floor(((event.clientY - bounds.top) / bounds.height) * current.height)
    if (x < 0 || y < 0 || x >= current.width || y >= current.height) return undefined
    return { x, y }
  }

  function confirmPaintedFrame(candidate: Frame) {
    const image = imageRef.current
    if (candidate.id !== view.view_id || !image?.complete || !image.naturalWidth || image.currentSrc !== candidate.src) return
    painted.current = candidate
    setPaintedViewId(candidate.id)
  }

  useLayoutEffect(() => {
    if (isNativeActive) return
    if (!visibleFrame) {
      painted.current = undefined
      setPaintedViewId(undefined)
      return
    }
    confirmPaintedFrame(visibleFrame)
  }, [visibleFrame, isNativeActive])

  useEffect(() => {
    if (isNativeActive) return
    const screen = screenRef.current
    if (!screen) return
    let timer: number | undefined
    let pending: { x: number; y: number; dx: number; dy: number } | null = null
    const flush = () => {
      timer = undefined
      if (!pending || !canAct) {
        pending = null
        return
      }
      if (inputBusy.current) {
        timer = window.setTimeout(flush, 90)
        return
      }
      const batch = pending
      pending = null
      void input('scroll', {
        x: batch.x,
        y: batch.y,
        dx: Math.max(-2000, Math.min(2000, Math.round(batch.dx))),
        dy: Math.max(-2000, Math.min(2000, Math.round(batch.dy))),
      }).finally(() => {
        if (pending && timer === undefined) {
          timer = window.setTimeout(flush, 90)
        }
      })
    }
    const wheel = (event: WheelEvent) => {
      const point = coordinates(event)
      if (!point) return
      event.preventDefault()
      event.stopPropagation()
      if (!canAct) return
      if (pending) {
        pending.x = point.x
        pending.y = point.y
        pending.dx += event.deltaX
        pending.dy += event.deltaY
      } else {
        pending = { x: point.x, y: point.y, dx: event.deltaX, dy: event.deltaY }
      }
      if (timer === undefined) {
        timer = window.setTimeout(flush, 110)
      }
    }
    screen.addEventListener('wheel', wheel, { passive: false })
    return () => {
      screen.removeEventListener('wheel', wheel)
      if (timer !== undefined) clearTimeout(timer)
      pending = null
    }
  }, [canAct, view.view_id, isNativeActive])

  const normalizedUrl = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  }

  const isHttps = address.startsWith('https://')
  const agentWorking = running || Boolean(view.busy)
  const downloadCount = view.downloads?.length || 0
  const showFallbackInput = !isNativeActive && view.open && manual

  return (
    <aside
      ref={panelRef}
      className={`browser-panel ${expanded ? 'browser-panel--expanded' : ''} ${agentWorking ? 'browser-panel--agent-active' : ''}`}
      aria-label="工作台浏览器"
    >
      <strong className="sr-only">{view.title || '浏览器'}</strong>

      {/* Standalone header only when rendered outside WorkspaceShell */}
      {!hostedInShell ? (
        <header className="browser-chrome-top">
          {view.tabs?.length ? (
            <div className="browser-tabs" aria-label="浏览器标签页">
              {view.tabs.map(tab => (
                <div key={tab.tab_id} className={tab.active ? 'active' : ''}>
                  <button
                    disabled={!canAct}
                    aria-pressed={tab.active}
                    title={tab.url}
                    onClick={() => void input('tab_select', { tab_id: tab.tab_id })}
                  >
                    {tab.title || '新标签页'}
                  </button>
                  <button
                    disabled={!canAct}
                    aria-label={`关闭标签 ${tab.title || '新标签页'}`}
                    onClick={() => void input('tab_close', { tab_id: tab.tab_id })}
                  >
                    ×
                  </button>
                </div>
              ))}
              <button
                className="browser-tab-add"
                aria-label="新建浏览器标签"
                title="新建标签页"
                disabled={!canControl || view.tabs.length >= 8}
                onClick={() => {
                  const target = normalizedUrl(address) || 'https://www.google.com'
                  void input('tab_open', { url: target })
                }}
              >
                <Plus size={14} />
              </button>
            </div>
          ) : (
            <div className="browser-chrome-title">
              <Globe size={14} />
              <strong>{view.title || '浏览器'}</strong>
            </div>
          )}
          <div className="browser-chrome-window-actions">
            <button
              className="browser-icon-btn"
              aria-label={expanded ? '恢复浏览器大小' : '放大浏览器'}
              title={expanded ? '恢复大小' : '全屏展开'}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
            <button
              className="browser-icon-btn"
              aria-label="关闭浏览器面板"
              title="隐藏浏览器面板"
              onClick={onClose}
            >
              <X size={15} />
            </button>
          </div>
        </header>
      ) : null}

      {/* Slim Antigravity-style URL Toolbar */}
      <div className="browser-toolbar">
        <div className="browser-nav-group">
          <button
            className="browser-icon-btn"
            aria-label="浏览器后退"
            title="后退"
            disabled={!canAct || !view.open || (isNativeActive && view.can_go_back === false)}
            onClick={() => void input('back')}
          >
            <ArrowLeft size={14} />
          </button>
          <button
            className="browser-icon-btn"
            aria-label="浏览器前进"
            title="前进"
            disabled={!canAct || !view.open || (isNativeActive && view.can_go_forward === false)}
            onClick={() => void input('forward')}
          >
            <ArrowRight size={14} />
          </button>
          <button
            className="browser-icon-btn"
            aria-label="重新加载网页"
            title="刷新"
            disabled={!canAct || !view.open}
            onClick={() => void input('reload')}
          >
            <RefreshCw size={13} className={view.loading ? 'browser-spin' : ''} />
          </button>
        </div>

        <form
          className="browser-address-form"
          onSubmit={event => {
            event.preventDefault()
            const target = normalizedUrl(address)
            if (target) void input('navigate', { url: target })
          }}
        >
          <span className="browser-address-icon" aria-hidden="true">
            {isHttps ? <Lock size={12} /> : <Globe size={12} />}
          </span>
          <input
            aria-label="浏览器地址"
            placeholder="搜索或输入网址"
            value={address}
            disabled={!canControl}
            onChange={event => setAddress(event.target.value)}
          />
        </form>

        <div className="browser-toolbar-actions">
          <button
            className={`browser-icon-btn ${downloadsOpen ? 'browser-icon-btn--active' : ''}`}
            aria-label="浏览器下载"
            aria-expanded={downloadsOpen}
            title={downloadCount ? `下载（${downloadCount}）` : '下载'}
            disabled={busy}
            onClick={() => {
              setDownloadsOpen(open => {
                if (!open) {
                  setMoreOpen(false)
                  setExternalOpen(false)
                  setImageSearchOpen(false)
                }
                return !open
              })
            }}
          >
            <DownloadIcon size={14} />
            {downloadCount > 0 ? <span className="browser-icon-dot" aria-hidden="true" /> : null}
          </button>

          <button
            className={
              manual || agentWorking
                ? `browser-control-pill ${manual ? 'browser-control-pill--manual' : 'browser-control-pill--busy'}`
                : 'browser-icon-btn'
            }
            aria-label={manual ? '结束接管' : agentWorking ? '暂停并接管' : '人工接管'}
            aria-pressed={manual}
            disabled={busy || !connected || !threadId}
            title={manual ? '交还控制权给助手' : agentWorking ? '暂停助手并接管浏览器' : '人工接管'}
            onClick={() => void control()}
          >
            {agentWorking ? <span className="browser-live-dot browser-live-dot--busy" /> : <Hand size={14} />}
            {manual || agentWorking ? <span>{manual ? '结束接管' : '接管'}</span> : null}
          </button>

          <button
            className="browser-icon-btn"
            aria-label="截图交给助手"
            disabled={!hasPaintedFrame || locked || !supportsImages}
            title={supportsImages ? '截图交给助手分析' : '请先在模型设置中启用支持图片的模型'}
            onClick={() => void capture()}
          >
            <Camera size={14} />
          </button>

          <button
            className={`browser-icon-btn ${moreOpen || externalOpen || imageSearchOpen ? 'browser-icon-btn--active' : ''}`}
            aria-label="更多浏览器操作"
            aria-expanded={moreOpen}
            title="更多操作"
            onClick={() => {
              setMoreOpen(open => {
                if (open) {
                  setExternalOpen(false)
                  setImageSearchOpen(false)
                } else {
                  setDownloadsOpen(false)
                }
                return !open
              })
            }}
          >
            <Ellipsis size={15} />
            {view.uploads?.length ? <span className="browser-icon-dot" aria-hidden="true" /> : null}
          </button>
        </div>
      </div>

      {/* Collapsible Tools Drawer (auto-hides native WebContentsView while open) */}
      {moreOpen ? (
        <section className="browser-drawer" aria-label="浏览器工具菜单">
          <div className="browser-drawer-grid">
            <button
              disabled={!canControl || (view.tabs?.length || 0) >= 8}
              onClick={() => {
                setMoreOpen(false)
                const target = normalizedUrl(address) || 'https://www.google.com'
                void input('tab_open', { url: target })
              }}
            >
              <Plus size={13} />
              新建标签页
            </button>
            <button disabled={!hasPaintedFrame || locked} onClick={() => void referenceSelection()}>
              <TextSelect size={13} />
              引用页面选区
            </button>
            <button
              disabled={!canAct || !view.uploads?.length}
              title={view.uploads?.length ? '选择当前项目内的文件' : '当前页面没有文件上传框'}
              onClick={() => {
                setMoreOpen(false)
                setUploadOpen(true)
              }}
            >
              <Upload size={13} />
              上传项目文件{view.uploads?.length ? ` (${view.uploads.length})` : ''}
            </button>
            <button disabled={locked || !threadId} aria-expanded={externalOpen} onClick={() => setExternalOpen(v => !v)}>
              <Link2 size={13} />
              连接现有浏览器
            </button>
            {view.external ? (
              <button disabled={locked} onClick={() => void external('detach')}>
                断开外部浏览器
              </button>
            ) : null}
            {threadId ? (
              <button disabled={locked} aria-expanded={imageSearchOpen} onClick={() => setImageSearchOpen(v => !v)}>
                <ImageIcon size={13} />
                公开图片检索
              </button>
            ) : null}
            <button disabled={locked || !!view.external} onClick={() => setConfirmAction({ kind: 'clear-profile' })}>
              <Trash2 size={13} />
              清除登录数据
            </button>
            <button className="browser-danger-btn" disabled={!canAct || !view.open} onClick={requestClosePage}>
              <X size={13} />
              {view.external ? '断开标签' : (view.tabs?.length || 0) > 1 ? '关闭全部标签' : '关闭页面'}
            </button>
          </div>
          <div className="browser-drawer-note">
            <span>
              {isNativeActive
                ? '原生 Chromium 渲染 · 此聊天保留独立登录态'
                : `${view.external ? '仅所选外部标签 · ' : view.profile_persistent ? '此聊天保留登录状态 · ' : ''}画面预览模式`}
            </span>
          </div>
        </section>
      ) : null}

      {externalOpen ? (
        <section className="browser-drawer browser-external-setup" aria-label="外部浏览器连接">
          {threadId ? (
            <BrowserExtensionConnection
              threadId={threadId}
              workspaceId={workspaceId}
              disabled={locked}
              onOperation={action => operation('external', { action, input_id: crypto.randomUUID() })}
              onAttached={() => {
                setExternalOpen(false)
                setMoreOpen(false)
                setManual(true)
                setFrame(undefined)
                painted.current = undefined
              }}
            />
          ) : null}
          <form
            onSubmit={event => {
              event.preventDefault()
              void external('list')
            }}
          >
            <label>
              本机 CDP 地址
              <input
                aria-label="本机 CDP 地址"
                value={endpoint}
                onChange={event => {
                  setEndpoint(event.target.value)
                  setExternalTabs([])
                }}
                disabled={locked}
              />
            </label>
            <button disabled={locked || !endpoint}>查找标签</button>
          </form>
          <p>也可选择已启用远程调试的本机 Chromium 标签。只连接所选标签；断开不会关闭原浏览器。</p>
          {externalTabs.map(tab => (
            <article key={tab.candidate_id}>
              <strong>{tab.title || '网页'}</strong>
              <p>{tab.url}</p>
              <button disabled={locked} onClick={() => void external('attach', tab.candidate_id)}>
                连接此标签
              </button>
            </article>
          ))}
        </section>
      ) : null}

      {downloadsOpen ? (
        <section className="browser-drawer" aria-label="浏览器下载">
          {view.external ? <p>外部浏览器的下载由原浏览器管理。</p> : null}
          {view.downloads?.length ? (
            view.downloads.map(item => (
              <div key={item.id}>
                <span>
                  {item.name} ·{' '}
                  {item.status === 'ready' ? formatBytes(item.size) : item.status === 'receiving' ? '正在接收' : item.error || '下载失败'}
                </span>
                <button disabled={busy || item.status !== 'ready'} onClick={() => void download(item, 'read')}>
                  保存到本机
                </button>
                <button disabled={busy || item.status === 'receiving'} onClick={() => setConfirmAction({ kind: 'delete-download', item })}>
                  删除下载
                </button>
              </div>
            ))
          ) : (
            <p>暂无下载。单文件最多 10 MB。</p>
          )}
          <button disabled={locked || !!view.external} onClick={() => setConfirmAction({ kind: 'clear-profile' })}>
            清除此聊天浏览器数据
          </button>
        </section>
      ) : null}

      {imageSearchOpen && threadId ? (
        <div className="browser-drawer">
          <ImageSearchPanel
            threadId={threadId}
            workspaceId={workspaceId}
            disabled={locked}
            supportsImages={supportsImages}
            onReference={onReference}
          />
        </div>
      ) : null}

      {error ? (
        <div className="browser-error" role="alert">
          {error}
        </div>
      ) : null}

      {/* Main Viewport: Native WebContentsView host OR fallback JPEG frame */}
      <div
        ref={screenRef}
        className={`browser-screen ${isNativeActive ? 'browser-screen--native' : canAct ? 'browser-screen--interactive' : ''}`}
        tabIndex={!isNativeActive && canAct ? 0 : -1}
        role="group"
        aria-label="浏览器画面"
        onClick={event => {
          if (isNativeActive || !canAct) return
          const point = coordinates(event)
          if (point) {
            event.currentTarget.focus()
            void input('click', point)
          }
        }}
        onKeyDown={event => {
          if (isNativeActive || !canAct || event.nativeEvent.isComposing || event.key === 'Process' || event.key === 'Dead') return
          const special = [
            'Enter',
            'Tab',
            'Escape',
            'Backspace',
            'Delete',
            'Home',
            'End',
            'ArrowUp',
            'ArrowDown',
            'ArrowLeft',
            'ArrowRight',
          ]
          if (special.includes(event.key) || event.key.length === 1) {
            event.preventDefault()
            if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
              void input('text', { text: event.key })
            } else {
              void input('key', {
                key: `${event.ctrlKey || event.metaKey ? 'ControlOrMeta+' : ''}${event.altKey ? 'Alt+' : ''}${event.shiftKey ? 'Shift+' : ''}${event.key === ' ' ? 'Space' : event.key}`,
              })
            }
          }
        }}
      >
        {isNativeActive ? (
          nativeOccluded ? (
            <div className="browser-native-paused-hint">
              <Globe size={24} />
              <span>弹窗或菜单打开时已暂时收起原生页面，关闭后立即恢复显示</span>
            </div>
          ) : null
        ) : visibleFrame ? (
          <img
            ref={imageRef}
            src={visibleFrame.src}
            alt="当前浏览器页面"
            draggable={false}
            onLoad={() => confirmPaintedFrame(visibleFrame)}
          />
        ) : (
          <div className="browser-placeholder">
            {view.open ? (
              <>
                <LoaderCircle size={22} className="browser-spin" />
                <span>正在获取页面画面…</span>
              </>
            ) : (
              <>
                <Globe size={26} strokeWidth={1.5} className="browser-placeholder-icon" />
                <span>{threadId ? '输入网址访问，或让助手帮你打开网页' : '发送任务后，可在这里查看浏览器'}</span>
              </>
            )}
          </div>
        )}
      </div>

      {/* Fallback-only compact text input (only shown during manual non-native sessions) */}
      {showFallbackInput ? (
        <form
          className="browser-text-input"
          onSubmit={event => {
            event.preventDefault()
            if (text.trim()) {
              void input('text', { text }).then(ok => {
                if (ok && alive.current) setText('')
              })
            }
          }}
        >
          <input
            aria-label="向浏览器输入文字"
            placeholder="点击页面输入框后，在此发送文字"
            disabled={!canAct}
            value={text}
            onChange={event => setText(event.target.value)}
          />
          <button disabled={!canAct || !text}>输入</button>
          <button type="button" disabled={!canAct} onClick={() => void input('key', { key: 'Enter' })}>
            Enter
          </button>
        </form>
      ) : null}

      <ConfirmDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === 'close-all'
            ? '关闭全部浏览器标签？'
            : confirmAction?.kind === 'delete-download'
              ? '删除已下载文件？'
              : '清除此聊天浏览器数据？'
        }
        message={
          confirmAction?.kind === 'close-all'
            ? `将关闭当前浏览器中的全部 ${view.tabs?.length || 0} 个标签页，未提交的网页表单内容可能丢失。`
            : confirmAction?.kind === 'delete-download'
              ? `确认删除下载文件“${confirmAction.item.name}”？此操作不可撤销。`
              : '将清除此聊天浏览器的登录状态、下载记录和已保存下载，无法恢复。'
        }
        confirmLabel={
          confirmAction?.kind === 'close-all'
            ? '关闭全部标签'
            : confirmAction?.kind === 'delete-download'
              ? '删除'
              : '清除数据'
        }
        danger
        busy={busy}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) return
          if (confirmAction.kind === 'close-all') {
            setConfirmAction(null)
            void input('close')
          } else if (confirmAction.kind === 'delete-download') {
            const target = confirmAction.item
            setConfirmAction(null)
            void download(target, 'delete')
          } else {
            void executeClearProfile()
          }
        }}
      />

      {uploadOpen && threadId ? (
        <ProjectUploadPicker
          projectId={workspaceId}
          threadId={threadId}
          inputs={view.uploads || []}
          uploadError={error}
          busy={busy}
          onUpload={(input_index, paths) => input('upload', { input_index, paths })}
          onClose={() => setUploadOpen(false)}
        />
      ) : null}
    </aside>
  )
}
