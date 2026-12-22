import {
  Component,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  File as FileOutline,
  GitCompare,
  Globe,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelRight,
  Plus,
  TerminalSquare,
  X,
} from 'lucide-react'
import { FilePaneContext, type FilePaneController, type FilePaneTab } from '../lib/file-pane'
import { BrowserPaneContext, type BrowserPaneController, type BrowserPaneTab } from '../lib/browser-pane'
import { ActionMenu, ConfirmDialog } from './InteractionSurface'
import { FileIcon } from './FileTree'
import { WorkspaceNewTab } from './WorkspaceNewTab'
import { TerminalPanel, useTerminalSessions, requestTerminalFocus } from './TerminalPanel'
import { readGeneralPreferences } from '../lib/general-preferences'
import {
  activateRoute,
  collapseContentArea,
  contentAreas,
  contentFocus,
  CONTENT_AREA_LIMIT,
  mergeContent,
  openContentArea,
  openFromNewTab,
  openRoute,
  registry,
  removeRoute,
  reorderRoute,
  restoreShell,
  shellKey,
  SHELL_ROUTE_LIMIT,
  splitContent,
  type Destination,
  type Route,
  type ToolKind,
} from '../lib/shell'

export type ShellHandle = {
  open: (kind: ToolKind) => void
  openChooser: (anchor: HTMLElement) => void
  toggleContent: () => void
  toggleTerminal: () => void
  hideBrowser: () => void
}

type Props = {
  projectId: string
  threadId: string | null
  disabled: boolean
  terminalDisabled: boolean
  editorDirty: boolean
  children: ReactNode
  apps?: ReactNode | ((visible: boolean) => ReactNode)
  editor: (visible: boolean) => ReactNode
  review: ReactNode
  browser: (
    expanded: boolean,
    onExpand: (expanded: boolean) => void,
    visible: boolean,
  ) => ReactNode
  browserRequest?: { threadId: string | null; nonce: number; newTabId?: string }
  onNavigateNewTab: (url: string, newTabId: string) => Promise<void>
  onBrowserRequestHandled: (nonce: number) => void
  onBrowserClose: () => void
  onBrowserVisibility: (open: boolean) => void
  onContentOpen?: (open: boolean) => void
  onContentChrome?: (width: number) => void
  onTerminalOpen: (open: boolean) => void
  onReference: (text: string) => void
}

type ShellMenuState = {
  kind: 'context' | 'chooser' | 'tabs'
  id: string | null
  x: number
  y: number
  domain: 'content' | 'bottom'
  area?: boolean
  fileId?: string
  trigger?: HTMLElement | null
}

type PendingClose = {
  route: Route
  reason: 'dirty-editor' | 'running-terminal'
  title: string
  message: string
  detail?: string
  after?: () => void
}

const icons = {
  terminal: TerminalSquare,
  editor: FileOutline,
  review: GitCompare,
  browser: Globe,
  apps: Globe,
  'new-tab': Globe,
}

function browserTabLabel(title?: string, url?: string): string {
  const cleanTitle = title?.trim()
  if (cleanTitle) return cleanTitle
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./i, '')
      if (host) return host
    } catch {
      // ignore invalid URL
    }
  }
  return '浏览器'
}

type LayoutBoundaryProps = {
  stamp: string
  beforeMutation: () => void
  children: ReactNode
}

// React may delete a keyed slot before a parent's layout effect runs. Move the
// manually hosted portals while their old ancestors are still connected.
class PortalLayoutBoundary extends Component<LayoutBoundaryProps> {
  getSnapshotBeforeUpdate(previous: Readonly<LayoutBoundaryProps>) {
    if (previous.stamp !== this.props.stamp) this.props.beforeMutation()
    return null
  }
  componentDidUpdate() {}
  render() {
    return this.props.children
  }
}

export const WorkspaceShell = forwardRef<ShellHandle, Props>(function WorkspaceShell(props, ref) {
  const key = shellKey(props.projectId, props.threadId)
  const [state, setState] = useState(() => restoreShell(localStorage.getItem(key)))
  const [filePane, setFilePane] = useState<FilePaneController | null>(null)
  const [browserPane, setBrowserPane] = useState<BrowserPaneController | null>(null)
  const [bottomMaximized, setBottomMaximized] = useState(false)
  const terminalFull = bottomMaximized && state.bottom.open && !!state.bottom.active
  const current = useRef(state)
  current.current = state
  const [requested, setRequested] = useState(false)
  const [provisioning, setProvisioning] = useState(false)
  const pending = useRef(false)
  const terminals = useTerminalSessions({
    projectId: props.projectId,
    threadId: props.threadId,
    disabled: props.disabled || props.terminalDisabled,
    enabled: requested || state.routes.some((r) => r.kind === 'terminal'),
  })

  const [menu, setMenu] = useState<ShellMenuState | null>(null)
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number }>({
    left: 8,
    top: 8,
  })
  const [pendingClose, setPendingClose] = useState<PendingClose | null>(null)
  const menuElement = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLElement | null>(null)
  const layoutMenuWrap = useRef<HTMLSpanElement>(null)

  const closeMenu = (restoreFocus = false) => {
    setMenu(null)
    if (restoreFocus && menuTrigger.current?.isConnected) {
      menuTrigger.current.focus({ preventScroll: true })
    }
  }

  useLayoutEffect(() => {
    if (!menu) return
    menuTrigger.current =
      menu.trigger && menu.trigger.isConnected
        ? menu.trigger
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null

    const place = () => {
      const box = menuElement.current?.getBoundingClientRect()
      const w = box?.width || 220
      const h = box?.height || 240
      setMenuPosition({
        left: Math.max(8, Math.min(menu.x, window.innerWidth - w - 8)),
        top: Math.max(8, Math.min(menu.y, window.innerHeight - h - 8)),
      })
    }
    place()
    menuElement.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus({ preventScroll: true })
    window.dispatchEvent(new CustomEvent('nexus:surface-opened', { detail: 'content-launcher' }))

    const other = (event: Event) => {
      if ((event as CustomEvent).detail !== 'content-launcher') closeMenu(false)
    }
    const onResize = () => closeMenu(true)
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuElement.current?.contains(event.target)) return
      closeMenu(false)
    }
    window.addEventListener('nexus:surface-opened', other)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('nexus:surface-opened', other)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu])

  const revealGeneration = useRef(0)
  const focusEpoch = useRef(0)
  const pendingFocusEpoch = useRef(0)
  const container = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const areaSlots = useRef(new Map<string, HTMLDivElement>())
  const bottomSlot = useRef<HTMLDivElement>(null)
  const parking = useRef<HTMLDivElement>(null)
  const transit = useRef<HTMLDivElement>(null)
  const stagedFocus = useRef<HTMLElement | null>(null)
  const hosts = useRef(new Map<string, HTMLDivElement>())
  const splitDrag = useRef<{
    kind: 'ratio' | 'lowerRatio' | 'rowRatio'
    pointer: number
    start: number
    ratio: number
  } | null>(null)
  const pendingArea = useRef(false)
  const hostKey = (route: Route) =>
    route.kind === 'terminal' || route.kind === 'new-tab' ? route.id : route.kind
  const host = (id: string) => {
    let node = hosts.current.get(id)
    if (!node) {
      node = document.createElement('div')
      node.className = 'shell-adapter shell-route-adapter'
      node.dataset.routeOwner = id
      hosts.current.set(id, node)
    }
    return node
  }

  const [height, setHeight] = useState(() => {
    const n = Number(localStorage.getItem('app-shell:bottom-panel-height') || 280)
    return Number.isFinite(n) ? n : 280
  })
  const [size, setSize] = useState({ width: 1000, height: 700 })
  const [widthRatio, setWidthRatio] = useState<number | null>(() => {
    const raw = localStorage.getItem('app-shell:right-panel-width:v3')
    if (raw === null) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  })
  const drag = useRef<{
    edge: 'top' | 'left' | 'right'
    pointer: number
    start: number
    value: number
    latest: number
  } | null>(null)

  const maxHeight = Math.max(160, size.height * 0.5)
  const panelHeight = Math.max(160, Math.min(height, maxHeight))
  const maxWidth = Math.max(320, size.width - 320)
  const initialWidth = Math.max(
    320,
    Math.min(size.height * 1.6, size.width - 500),
    Math.min(640, size.width - 352),
  )
  const width = Math.max(
    320,
    Math.min(
      widthRatio === null
        ? initialWidth
        : widthRatio <= 1
          ? 320 + widthRatio * (maxWidth - 320)
          : widthRatio,
      maxWidth,
    ),
  )
  const narrow = size.width < 640 && state.content.open
  const leftJoinedSafe = state.side !== 'left' || (size.width >= 860 && width >= 420)
  const chromeWidth =
    state.content.open &&
    state.content.active &&
    !state.full &&
    !terminalFull &&
    size.width >= 760 &&
    leftJoinedSafe
      ? state.side === 'left'
        ? -width
        : width
      : 0

  useLayoutEffect(() => {
    props.onContentChrome?.(chromeWidth)
  }, [props.onContentChrome, chromeWidth])
  useLayoutEffect(() => () => props.onContentChrome?.(0), [props.onContentChrome])

  const contentWidth = state.full || narrow ? size.width : Math.min(width, size.width)
  const contentHeight = size.height - (state.bottom.open ? panelHeight : 0) - 40
  const areas = contentAreas(state)
  const splitVisible =
    !!state.split && contentWidth >= 640 && (areas.length < 3 || contentHeight >= 360)
  const focusedContent = contentFocus(state)

  useLayoutEffect(() => {
    const list = container.current?.querySelector<HTMLElement>('.shell-pane--content .shell-tabs')
    const selected = list?.querySelector<HTMLElement>('[role=tab][aria-selected=true]')
    if (!list || !selected) return
    const viewport = list.getBoundingClientRect()
    const tab = selected.getBoundingClientRect()
    if (tab.left < viewport.left) list.scrollLeft += tab.left - viewport.left
    else if (tab.right > viewport.right) list.scrollLeft += tab.right - viewport.right
  }, [state.content.open, focusedContent, filePane?.active, browserPane?.tabs])

  const hasBrowserRoute = state.routes.some((route) => route.kind === 'browser')
  useEffect(() => {
    if (!hasBrowserRoute) setBrowserPane(null)
  }, [hasBrowserRoute])

  const visibleContentIds =
    state.content.open && !terminalFull
      ? splitVisible
        ? areas
        : [focusedContent].filter((id): id is string => !!id)
      : []
  const visibleIds = new Set([
    ...visibleContentIds,
    ...(state.bottom.open && state.bottom.active ? [state.bottom.active] : []),
  ])
  const layoutStamp = [
    state.routes.map((route) => route.id).join(','),
    visibleContentIds.join(','),
    splitVisible,
    state.content.open,
    state.bottom.open,
    state.bottom.active,
  ].join('|')

  function stageHosts() {
    const destination = transit.current
    if (!destination) return
    const focused = document.activeElement
    stagedFocus.current =
      focused instanceof HTMLElement &&
      [...hosts.current.values()].some((node) => node.contains(focused))
        ? focused
        : null
    for (const node of hosts.current.values()) {
      if (node.isConnected && node.parentElement !== destination) {
        const target = destination as HTMLElement & {
          moveBefore?: (node: Node, child: Node | null) => void
        }
        if (target.moveBefore) target.moveBefore(node, null)
        else destination.appendChild(node)
      }
    }
  }

  useLayoutEffect(() => {
    const focused = stagedFocus.current || document.activeElement
    stagedFocus.current = null
    const restore =
      focused instanceof HTMLElement &&
      [...hosts.current.values()].some((node) => node.contains(focused))
    let moved = false
    for (const [id, node] of hosts.current) {
      const route = state.routes.find((r) => hostKey(r) === id)
      const destination =
        route && visibleContentIds.includes(route.id)
          ? areaSlots.current.get(route.id)
          : route && state.bottom.open && route.id === state.bottom.active
            ? bottomSlot.current
            : parking.current
      if (destination && node.parentElement !== destination) {
        const target = destination as HTMLElement & {
          moveBefore?: (node: Node, child: Node | null) => void
        }
        if (node.isConnected && destination.isConnected && target.moveBefore) {
          target.moveBefore(node, null)
        } else {
          destination.appendChild(node)
        }
        moved = true
      }
    }
    if (
      restore &&
      focused instanceof HTMLElement &&
      focused.isConnected &&
      !parking.current?.contains(focused) &&
      document.activeElement !== focused
    ) {
      focused.focus({ preventScroll: true })
    }
    if (moved) requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
    for (const [id, node] of hosts.current) {
      if (id !== 'editor' && !state.routes.some((r) => hostKey(r) === id)) {
        node.remove()
        hosts.current.delete(id)
      }
    }
  }, [
    state.routes,
    visibleContentIds.join(','),
    splitVisible,
    state.content.open,
    state.bottom.open,
    state.bottom.active,
  ])

  useEffect(() => {
    localStorage.setItem(key, JSON.stringify(state))
  }, [key, state])

  useEffect(() => {
    const node = container.current
    if (!node) return
    // Portal events follow the React tree, so use DOM focusin to identify the
    // physical slot without remounting the editor/terminal into a second tree.
    const focusElement = (target: HTMLElement) => {
      const pane = target.closest('.shell-pane')
      if (!pane) return
      const domain = pane.classList.contains('shell-pane--bottom') ? 'bottom' : 'content'
      const slot = target.closest<HTMLElement>('[data-content-route]')?.dataset.contentRoute
      setState((s) => {
        if (domain === 'content' && slot && contentAreas(s).includes(slot)) {
          return s.focus === 'content' && contentFocus(s) === slot ? s : activateRoute(s, slot)
        }
        return s.focus === domain ? s : { ...s, focus: domain }
      })
    }
    const focus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) focusElement(event.target)
    }
    let frame = 0
    // Opaque iframe input focus does not bubble into this document. After the
    // window loses focus to a child frame, its owner is our activeElement.
    const frameFocus = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const active = document.activeElement
        if (active instanceof HTMLIFrameElement && node.contains(active)) focusElement(active)
      })
    }
    node.addEventListener('focusin', focus)
    window.addEventListener('blur', frameFocus)
    return () => {
      cancelAnimationFrame(frame)
      node.removeEventListener('focusin', focus)
      window.removeEventListener('blur', frameFocus)
    }
  }, [])

  useEffect(() => {
    const node = container.current
    if (!node) return
    const observer = new ResizeObserver(() =>
      setSize({ width: node.clientWidth, height: node.clientHeight }),
    )
    observer.observe(node)
    setSize({ width: node.clientWidth, height: node.clientHeight })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!state.bottom.open) setBottomMaximized(false)
  }, [state.bottom.open])
  useEffect(() => {
    props.onContentOpen?.(state.content.open && !terminalFull)
  }, [state.content.open, terminalFull])
  useEffect(() => {
    props.onTerminalOpen(
      state.routes.some((r) => r.kind === 'terminal' && visibleIds.has(r.id)),
    )
  }, [state, splitVisible, terminalFull])
  useEffect(() => {
    if (!terminals.loaded) return
    const live = new Set(terminals.sessions.map((s) => s.id))
    setState((s) =>
      s.routes.reduce(
        (next, r) => (r.kind === 'terminal' && !live.has(r.sessionId!) ? removeRoute(next, r.id) : next),
        s,
      ),
    )
  }, [terminals.loaded, terminals.sessions])
  useEffect(() => {
    const request = props.browserRequest
    if (request && request.threadId === props.threadId) {
      setBottomMaximized(false)
      setState((s) => openFromNewTab(s, 'browser', request.newTabId))
      props.onBrowserRequestHandled(request.nonce)
    }
  }, [props.browserRequest])
  useEffect(() => {
    props.onBrowserVisibility(
      state.routes.some((r) => r.kind === 'browser' && visibleIds.has(r.id)),
    )
  }, [state, splitVisible, terminalFull])
  useEffect(() => {
    if (!terminals.loaded || document.activeElement !== document.body) return
    const s = current.current
    const domain = s.focus === 'bottom' ? 'bottom' : s.focus === 'content' ? 'content' : null
    const route =
      domain && s[domain].open
        ? s.routes.find(
            (r) => r.id === (domain === 'content' ? contentFocus(s) : s[domain].active),
          )
        : null
    if (route?.sessionId) {
      const epoch = focusEpoch.current
      requestAnimationFrame(() => {
        if (focusEpoch.current === epoch) requestTerminalFocus(route.sessionId!)
      })
    }
  }, [terminals.loaded])

  function rememberFocus() {
    const element = document.activeElement
    if (element instanceof HTMLElement && !container.current?.querySelector('.shell-pane:focus-within')) {
      previousFocus.current = element
    }
  }

  function focusMain() {
    const node = previousFocus.current
    if (node?.isConnected) node.focus()
    else container.current?.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
  }

  function hide(domain: 'content' | 'bottom') {
    revealGeneration.current++
    if (domain === 'bottom') {
      pending.current = false
      setProvisioning(false)
    }
    const owned = container.current?.querySelector(`.shell-pane--${domain}:focus-within`)
    setState((s) => ({
      ...s,
      [domain]: { ...s[domain], open: false },
      focus: owned ? 'main' : s.focus,
    }))
    if (owned) queueMicrotask(focusMain)
    if (
      domain === 'content' &&
      visibleContentIds.some((id) =>
        state.routes.some((route) => route.id === id && route.kind === 'browser'),
      )
    ) {
      props.onBrowserClose()
    }
  }

  function select(id: string) {
    revealGeneration.current++
    setState((s) => activateRoute(s, id))
    const route = current.current.routes.find((r) => r.id === id)
    if (route?.sessionId) requestAnimationFrame(() => requestTerminalFocus(route.sessionId!))
  }

  function openTerminal() {
    if (props.terminalDisabled || pending.current) return
    rememberFocus()
    setRequested(true)
    setProvisioning(true)
    pendingFocusEpoch.current = focusEpoch.current
    pending.current = true
  }

  // Loading actual backend sessions must precede restoration/open. A descriptor
  // alone never starts a replacement shell after a backend restart.
  useEffect(() => {
    if (!pending.current || !terminals.ready || terminals.busy) return
    pending.current = false
    void revealTerminal(pendingFocusEpoch.current)
  }, [terminals.ready, terminals.busy, requested])

  const forceNew = useRef(false)

  async function revealTerminal(epoch = focusEpoch.current) {
    const generation = ++revealGeneration.current
    const area = pendingArea.current
    pendingArea.current = false
    const s = current.current
    const active = s.routes.find(
      (r) => r.id === (s.bottom.open ? s.bottom.active : contentFocus(s)) && r.kind === 'terminal',
    )
    const saved = sessionStorage.getItem(
      `terminal-selection:${props.projectId}:${props.threadId || ''}`,
    )
    const session =
      (!forceNew.current &&
        (terminals.sessions.find((t) => t.id === active?.sessionId) ||
          terminals.sessions.find((t) => t.id === saved) ||
          terminals.sessions[0])) ||
      (await terminals.create())
    forceNew.current = false
    if (!session) return
    setProvisioning(false)
    if (revealGeneration.current !== generation) {
      setState((value) => {
        const route = { id: `terminal:${session.id}`, kind: 'terminal' as const, sessionId: session.id }
        if (value.routes.some((r) => r.id === route.id)) return value
        const next = openRoute(
          value,
          route,
          value.routes.some((r) => r.id === route.id)
            ? undefined
            : readGeneralPreferences().terminalPosition,
        )
        return {
          ...next,
          bottom: {
            ...next.bottom,
            active: value.bottom.active || (next.bottom.ids.includes(route.id) ? route.id : null),
            open: value.bottom.open,
          },
          content: {
            ...next.content,
            active:
              value.content.active || (next.content.ids.includes(route.id) ? route.id : null),
            open: value.content.open,
          },
          focus: value.focus,
          side: value.side,
          full: value.full,
          ...(value.split ? { split: value.split } : {}),
        }
      })
      return
    }
    sessionStorage.setItem(
      `terminal-selection:${props.projectId}:${props.threadId || ''}`,
      session.id,
    )
    setState((value) => {
      const route: Route = {
        id: `terminal:${session.id}`,
        kind: 'terminal',
        sessionId: session.id,
      }
      if (area) {
        const added = openContentArea(value, route)
        return added === value ? openRoute(value, route, 'bottom') : added
      }
      return openRoute(
        value,
        route,
        value.routes.some((r) => r.id === route.id)
          ? undefined
          : readGeneralPreferences().terminalPosition,
      )
    })
    requestAnimationFrame(() => {
      if (focusEpoch.current === epoch) requestTerminalFocus(session.id)
    })
  }

  function newTerminal() {
    if (props.disabled || props.terminalDisabled || terminals.busy) return
    forceNew.current = true
    if (terminals.ready && !terminals.busy) {
      rememberFocus()
      void revealTerminal()
    } else {
      openTerminal()
    }
  }

  function open(kind: ToolKind, newTabId?: string) {
    if (kind === 'terminal') {
      if (terminals.ready && !terminals.busy) {
        rememberFocus()
        void revealTerminal()
      } else {
        openTerminal()
      }
      return
    }
    setBottomMaximized(false)
    revealGeneration.current++
    rememberFocus()
    setState((s) => openFromNewTab(s, kind, newTabId))
    closeMenu(false)
  }

  function openNewTab() {
    const route = { id: `new-tab:${crypto.randomUUID()}`, kind: 'new-tab' as const }
    setBottomMaximized(false)
    revealGeneration.current++
    rememberFocus()
    closeMenu(false)
    setState((s) => (s.routes.length >= SHELL_ROUTE_LIMIT ? s : openRoute(s, route, s.side)))
  }

  function openChooser(anchor: HTMLElement) {
    setBottomMaximized(false)
    rememberFocus()
    const r = anchor.getBoundingClientRect()
    setMenu((value) =>
      value?.kind === 'chooser' && !value.area && value.domain === 'content'
        ? null
        : {
            kind: 'chooser',
            id: null,
            x: r.left,
            y: r.bottom + 4,
            domain: 'content',
            trigger: anchor,
          },
    )
  }

  useImperativeHandle(ref, () => ({
    open,
    openChooser,
    toggleContent() {
      const s = current.current
      if (s.content.open && !terminalFull) {
        hide('content')
        return
      }
      if (!s.content.active) {
        openNewTab()
        return
      }
      setBottomMaximized(false)
      rememberFocus()
      setState((value) => ({ ...value, content: { ...value.content, open: true }, focus: 'content' }))
    },
    toggleTerminal() {
      const s = current.current
      const domain =
        s.bottom.open &&
        s.routes.some((r) => r.id === s.bottom.active && r.kind === 'terminal')
          ? 'bottom'
          : visibleContentIds.some((id) =>
                s.routes.some((r) => r.id === id && r.kind === 'terminal'),
              )
            ? 'content'
            : null
      if (domain) hide(domain)
      else open('terminal')
    },
    hideBrowser() {
      setState((s) => {
        const browser = s.routes.find((route) => route.kind === 'browser')
        if (!browser || !contentAreas(s).includes(browser.id)) return s
        return s.split
          ? collapseContentArea(s, browser.id)
          : { ...s, content: { ...s.content, open: false } }
      })
    },
  }))

  async function performClose(route: Route): Promise<boolean> {
    revealGeneration.current++
    closeMenu(false)
    if (route.kind === 'terminal' && !(await terminals.close(route.sessionId!))) return false
    const owned = container.current?.querySelector('.shell-pane:focus-within')
    setState((s) => removeRoute(s, route.id))
    if (route.kind === 'browser') props.onBrowserClose()
    if (owned) {
      requestAnimationFrame(() => {
        const s = current.current
        if (!s.content.open && !s.bottom.open) {
          focusMain()
        } else {
          const r = s.routes.find(
            (item) => item.id === (s.bottom.open ? s.bottom.active : contentFocus(s)),
          )
          if (r?.sessionId) requestTerminalFocus(r.sessionId)
        }
      })
    }
    return true
  }

  async function close(route: Route, after?: () => void): Promise<boolean> {
    closeMenu(false)
    if (route.kind === 'editor' && props.editorDirty) {
      setPendingClose({
        route,
        reason: 'dirty-editor',
        title: '关闭文件面板',
        message: '文件草稿尚未保存，关闭面板后草稿会保留。确定关闭文件面板吗？',
        after,
      })
      return false
    }
    if (route.kind === 'terminal') {
      const session = terminals.sessions.find((s) => s.id === route.sessionId)
      if (session?.running) {
        setPendingClose({
          route,
          reason: 'running-terminal',
          title: '结束运行中的终端',
          message: '该终端仍在运行命令，关闭标签页将立即终止当前进程。确定结束吗？',
          detail: session.title ? `${session.title} · ${session.root}` : session.root,
          after,
        })
        return false
      }
    }
    const ok = await performClose(route)
    if (ok) after?.()
    return ok
  }

  function closeQueue(routeIds: string[]) {
    const step = async (remaining: string[]) => {
      for (let i = 0; i < remaining.length; i++) {
        const route = current.current.routes.find((r) => r.id === remaining[i])
        if (!route) continue
        const rest = remaining.slice(i + 1)
        const ok = await close(route, rest.length ? () => void step(rest) : undefined)
        if (!ok) return
      }
    }
    void step(routeIds)
  }

  function move(route: Route, destination: Destination) {
    if (destination !== 'bottom') setBottomMaximized(false)
    revealGeneration.current++
    setState((s) => openRoute(s, route, destination))
    closeMenu(false)
    if (route.sessionId) requestAnimationFrame(() => requestTerminalFocus(route.sessionId!))
  }

  function split(id?: string) {
    revealGeneration.current++
    closeMenu(false)
    const before = current.current
    const target =
      id ||
      (before.split
        ? contentFocus(before)
        : [...before.content.ids].reverse().find((item) => item !== before.content.active))
    setState((s) =>
      id ? splitContent(s, id) : s.split ? mergeContent(s) : splitContent(s, target || ''),
    )
    const route = before.routes.find((r) => r.id === target)
    if (route?.sessionId) requestAnimationFrame(() => requestTerminalFocus(route.sessionId!))
  }

  function openArea(kind: ToolKind) {
    if (
      contentAreas(current.current).length >= CONTENT_AREA_LIMIT ||
      (kind === 'terminal' && (props.disabled || props.terminalDisabled || terminals.busy))
    ) {
      return
    }
    closeMenu(false)
    rememberFocus()
    if (kind === 'terminal') {
      pendingArea.current = true
      newTerminal()
    } else {
      setState((s) => openContentArea(s, { id: kind, kind }))
    }
  }

  function divider(kind: 'ratio' | 'lowerRatio' | 'rowRatio' = 'ratio') {
    const rows = kind === 'rowRatio'
    const value = state.split?.[kind] ?? 0.5
    const apply = (ratio: number) =>
      setState((s) =>
        s.split ? { ...s, split: { ...s.split, [kind]: Math.max(0.25, Math.min(0.75, ratio)) } } : s,
      )
    return (
      <div
        className={`shell-content-divider ${rows ? 'shell-content-divider--rows' : ''}`}
        role="separator"
        aria-label={
          kind === 'ratio'
            ? '调整内容分屏比例'
            : rows
              ? '调整内容分屏上下比例'
              : '调整内容分屏下排比例'
        }
        aria-orientation={rows ? 'horizontal' : 'vertical'}
        aria-valuemin={25}
        aria-valuemax={75}
        aria-valuenow={Math.round(value * 100)}
        tabIndex={0}
        onDoubleClick={() => apply(0.5)}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.focus()
          e.currentTarget.setPointerCapture(e.pointerId)
          splitDrag.current = {
            kind,
            pointer: e.pointerId,
            start: rows ? e.clientY : e.clientX,
            ratio: value,
          }
        }}
        onPointerMove={(e) => {
          const d = splitDrag.current
          if (d?.pointer === e.pointerId && d.kind === kind) {
            apply(d.ratio + ((rows ? e.clientY : e.clientX) - d.start) / (rows ? contentHeight : contentWidth))
          }
        }}
        onPointerUp={() => {
          splitDrag.current = null
        }}
        onLostPointerCapture={() => {
          splitDrag.current = null
        }}
        onKeyDown={(e) => {
          const ratio =
            e.key === 'Home'
              ? 0.25
              : e.key === 'End'
                ? 0.75
                : ['ArrowLeft', 'ArrowUp'].includes(e.key)
                  ? value - 0.05
                  : ['ArrowRight', 'ArrowDown'].includes(e.key)
                    ? value + 0.05
                    : null
          if (ratio === null) return
          e.preventDefault()
          apply(ratio)
        }}
      />
    )
  }

  function area(id: string, index: number, basis?: number) {
    const route = state.routes.find((r) => r.id === id)
    return (
      <div
        key={id}
        className="shell-content-slot"
        ref={(node) => {
          if (node) areaSlots.current.set(id, node)
          else areaSlots.current.delete(id)
        }}
        role="region"
        aria-label={index === 0 ? '主内容区' : index === 1 ? '副内容区' : `内容区 ${index + 1}`}
        data-content-route={id}
        data-focused={focusedContent === id}
        style={basis !== undefined ? { flexBasis: `${basis * 100}%`, flexGrow: 0, flexShrink: 0 } : undefined}
      >
        {areas.length > 2 ? (
          <div className="shell-area-heading">
            <span>{route ? registry[route.kind].title : ''}</span>
            <button
              type="button"
              aria-label={`收起内容区 ${index + 1}`}
              title={`收起内容区 ${index + 1}`}
              onClick={() => setState((s) => collapseContentArea(s, id))}
            >
              <X size={12} />
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  function contentSlots() {
    if (!splitVisible) {
      return (
        <>
          {state.split ? (
            <div className="shell-split-notice" role="status">
              可用空间较小，显示焦点内容；放大后恢复已保存区域。
            </div>
          ) : null}
          {focusedContent ? area(focusedContent, Math.max(0, areas.indexOf(focusedContent))) : null}
        </>
      )
    }
    return (
      <>
        <div
          className="shell-content-row"
          style={
            areas.length > 2
              ? { flexBasis: `${(state.split?.rowRatio ?? 0.5) * 100}%`, flexGrow: 0, flexShrink: 0 }
              : undefined
          }
        >
          {area(areas[0], 0, state.split?.ratio ?? 0.5)}
          {divider()}
          {area(areas[1], 1)}
        </div>
        {areas.length > 2 ? (
          <>
            {divider('rowRatio')}
            <div className="shell-content-row">
              {area(areas[2], 2, areas.length > 3 ? (state.split?.lowerRatio ?? 0.5) : undefined)}
              {areas.length > 3 ? (
                <>
                  {divider('lowerRatio')}
                  {area(areas[3], 3)}
                </>
              ) : null}
            </div>
          </>
        ) : null}
      </>
    )
  }

  function persistDrag(activeDrag: { edge: 'top' | 'left' | 'right'; latest: number }) {
    if (activeDrag.edge === 'top') {
      localStorage.setItem('app-shell:bottom-panel-height', String(activeDrag.latest))
    } else {
      localStorage.setItem('app-shell:right-panel-width:v3', String(activeDrag.latest))
    }
  }

  function resize(edge: 'top' | 'left' | 'right') {
    const vertical = edge === 'top'
    return (
      <div
        className={vertical ? 'terminal-resize-handle' : 'shell-width-handle'}
        role="separator"
        aria-label={vertical ? '调整终端高度' : '调整内容宽度'}
        aria-orientation={vertical ? 'horizontal' : 'vertical'}
        aria-valuemin={vertical ? 160 : 320}
        aria-valuemax={Math.round(vertical ? maxHeight : maxWidth)}
        aria-valuenow={Math.round(vertical ? panelHeight : width)}
        tabIndex={0}
        onDoubleClick={() => {
          if (vertical) {
            setHeight(280)
            localStorage.setItem('app-shell:bottom-panel-height', '280')
          } else {
            setWidthRatio(null)
            localStorage.removeItem('app-shell:right-panel-width:v3')
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          e.preventDefault()
          e.currentTarget.focus()
          e.currentTarget.setPointerCapture(e.pointerId)
          const initialRatio = Math.max(0, Math.min(1, (width - 320) / (maxWidth - 320 || 1)))
          drag.current = {
            edge,
            pointer: e.pointerId,
            start: vertical ? e.clientY : e.clientX,
            value: vertical ? panelHeight : width,
            latest: vertical ? panelHeight : initialRatio,
          }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d || d.pointer !== e.pointerId) return
          const next = d.value + (d.start - (vertical ? e.clientY : e.clientX)) * (edge === 'right' ? -1 : 1)
          if (vertical) {
            if (next < 80) {
              drag.current = null
              hide('bottom')
            } else {
              const clamped = Math.max(160, Math.min(next, maxHeight))
              d.latest = clamped
              setHeight(clamped)
            }
          } else {
            const ratio = Math.max(0, Math.min(1, (next - 320) / (maxWidth - 320 || 1)))
            d.latest = ratio
            setWidthRatio(ratio)
          }
        }}
        onPointerUp={() => {
          const activeDrag = drag.current
          if (!activeDrag) return
          drag.current = null
          persistDrag(activeDrag)
        }}
        onLostPointerCapture={() => {
          const activeDrag = drag.current
          if (!activeDrag) return
          drag.current = null
          persistDrag(activeDrag)
        }}
        onKeyDown={(e) => {
          const value = vertical ? panelHeight : width
          const max = vertical ? maxHeight : maxWidth
          const delta = vertical
            ? e.key === 'ArrowUp'
              ? 20
              : e.key === 'ArrowDown'
                ? -20
                : 0
            : edge === 'right'
              ? e.key === 'ArrowRight'
                ? 20
                : e.key === 'ArrowLeft'
                  ? -20
                  : 0
              : e.key === 'ArrowLeft'
                ? 20
                : e.key === 'ArrowRight'
                  ? -20
                  : 0
          const next =
            e.key === 'Home'
              ? vertical
                ? 160
                : 320
              : e.key === 'End'
                ? max
                : delta !== 0
                  ? value + delta
                  : null
          if (next === null) return
          e.preventDefault()
          if (vertical) {
            const v = Math.max(160, Math.min(next, max))
            setHeight(v)
            localStorage.setItem('app-shell:bottom-panel-height', String(v))
          } else {
            const ratio = Math.max(0, Math.min(1, (next - 320) / (maxWidth - 320 || 1)))
            setWidthRatio(ratio)
            localStorage.setItem('app-shell:right-panel-width:v3', String(ratio))
          }
        }}
      />
    )
  }

  function buildTabEntries(domain: 'content' | 'bottom') {
    const pane = state[domain]
    return pane.ids.flatMap((id) => {
      const route = state.routes.find((r) => r.id === id)
      if (!route) return []
      const items =
        route.kind === 'editor' && filePane?.tabs.length
          ? filePane.tabs.map((file) => ({
              route,
              file: file as FilePaneTab | null,
              browserTab: null as BrowserPaneTab | null,
            }))
          : route.kind === 'browser' && browserPane?.tabs.length
            ? browserPane.tabs.map((browserTab) => ({
                route,
                file: null as FilePaneTab | null,
                browserTab: browserTab as BrowserPaneTab | null,
              }))
            : [{ route, file: null as FilePaneTab | null, browserTab: null as BrowserPaneTab | null }]
      return items.map(({ route: r, file, browserTab }) => {
        const selected =
          r.id === (domain === 'content' ? focusedContent : pane.active) &&
          (!file || file.id === filePane?.active) &&
          (!browserTab || browserTab.active)
        const session =
          r.kind === 'terminal'
            ? terminals.sessions.find((s) => s.id === r.sessionId)
            : undefined
        const label = file
          ? file.title + (file.dirty ? ' ●' : '')
          : browserTab
            ? browserTabLabel(browserTab.title, browserTab.url)
            : r.kind === 'browser' && browserPane?.open
              ? browserTabLabel(browserPane.title, browserPane.url)
              : r.kind === 'editor'
                ? '打开文件'
                : r.kind === 'terminal'
                  ? session?.title ||
                    'Shell ' + (terminals.sessions.findIndex((s) => s.id === r.sessionId) + 1)
                  : registry[r.kind].title
        return {
          key: r.id + (file ? ':' + file.id : browserTab ? ':btab:' + browserTab.id : ''),
          route: r,
          file,
          browserTab,
          session,
          label,
          selected,
        }
      })
    })
  }

  function renderPane(domain: 'content' | 'bottom') {
    const pane = state[domain]
    const active = state.routes.find((r) => r.id === pane.active)
    const visible = pane.open && !!active
    if (domain === 'bottom' && !visible && !provisioning) return null
    const tabEntries = buildTabEntries(domain)

    return (
      <section
        className={`shell-pane shell-pane--${domain} ${domain === 'bottom' ? 'terminal-panel' : ''} ${state.full && domain === 'content' ? 'shell-pane--full' : ''}`}
        style={
          domain === 'bottom'
            ? { height: panelHeight }
            : { display: visible ? 'flex' : 'none', width: state.full ? '100%' : width }
        }
        aria-label={domain === 'bottom' ? '交互终端' : '内容面板'}
        data-side={state.side}
        onFocusCapture={() => setState((s) => (s.focus === domain ? s : { ...s, focus: domain }))}
      >
        {domain === 'bottom'
          ? !terminalFull
            ? resize('top')
            : null
          : !state.full && !narrow
            ? resize(state.side === 'right' ? 'left' : 'right')
            : null}
        <div className="shell-tab-strip">
          <div
            className="shell-tabs"
            role="tablist"
            aria-label={domain === 'bottom' ? '底部面板标签' : '内容标签'}
            onKeyDown={(e) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
              e.preventDefault()
              const tabs = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')]
              const index = tabs.indexOf(document.activeElement as HTMLButtonElement)
              const target =
                tabs[
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? tabs.length - 1
                      : (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
                ]
              target?.click()
              target?.focus()
            }}
          >
            {tabEntries.map(({ key: entryKey, route, file, browserTab, session, label, selected }) => {
              const id = route.id
              const Icon = icons[route.kind]
              const multiBrowserTab = Boolean(browserTab && (browserPane?.tabs.length || 0) > 1)
              return (
                <div
                  key={entryKey}
                  data-route-kind={route.kind}
                  className={
                    'shell-tab ' +
                    (file || route.kind === 'new-tab' ? 'shell-tab--file ' : '') +
                    (file?.preview ? 'shell-tab--file-preview ' : '') +
                    (route.kind === 'terminal' ? 'shell-tab--terminal ' : '') +
                    (selected ? 'shell-tab--active ' : '') +
                    (domain === 'content' &&
                    visibleContentIds.includes(id) &&
                    (!file || file.id === filePane?.active) &&
                    (!browserTab || browserTab.active)
                      ? 'shell-tab--visible'
                      : '')
                  }
                  draggable
                  onDragStart={(e) =>
                    e.dataTransfer.setData(
                      file ? 'application/x-nexus-file-tab' : 'application/x-nexus-tab',
                      file?.id || id,
                    )
                  }
                  onDragOver={(e) => {
                    if (
                      e.dataTransfer.types.includes('application/x-nexus-tab') ||
                      (file && e.dataTransfer.types.includes('application/x-nexus-file-tab'))
                    ) {
                      e.preventDefault()
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    const draggedFile = e.dataTransfer.getData('application/x-nexus-file-tab')
                    if (draggedFile && file) {
                      filePane?.reorder(draggedFile, file.id)
                      return
                    }
                    const dragged = e.dataTransfer.getData('application/x-nexus-tab')
                    if (dragged) setState((s) => reorderRoute(s, dragged, id))
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    const triggerEl =
                      e.currentTarget.querySelector<HTMLElement>('[role="tab"]') || e.currentTarget
                    setMenu({
                      kind: 'context',
                      id,
                      x: e.clientX,
                      y: e.clientY,
                      domain,
                      fileId: file?.id,
                      trigger: triggerEl,
                    })
                  }}
                >
                  <button
                    id={'shell-tab-' + entryKey}
                    role="tab"
                    title={
                      file?.id ||
                      browserTab?.url ||
                      (route.kind === 'browser' && browserPane?.url ? browserPane.url : '') ||
                      (session ? label + '\n' + session.root : label)
                    }
                    aria-selected={selected}
                    aria-controls={'shell-content-' + domain}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => {
                      select(id)
                      if (file) filePane?.select(file.id)
                      if (browserTab && !browserTab.active) browserPane?.select(browserTab.id)
                    }}
                    onDoubleClick={() => {
                      if (file) filePane?.pin(file.id)
                    }}
                  >
                    {file ? <FileIcon path={file.id} /> : <Icon size={17} />}
                    <span>{label}</span>
                  </button>
                  <button
                    className="shell-tab-close"
                    aria-label={
                      file
                        ? '关闭文件 ' + file.id
                        : multiBrowserTab
                          ? '关闭标签 ' + label
                          : route.kind === 'terminal'
                            ? '结束终端 ' + label
                            : '关闭' + (route.kind === 'editor' ? '文件' : label)
                    }
                    disabled={
                      file
                        ? filePane?.busy
                        : multiBrowserTab
                          ? !browserPane?.canAct
                          : terminals.busy && route.kind === 'terminal'
                    }
                    onClick={() =>
                      file
                        ? filePane?.close(file.id)
                        : multiBrowserTab && browserTab
                          ? browserPane?.close(browserTab.id)
                          : void close(route)
                    }
                  >
                    <X size={14} />
                  </button>
                </div>
              )
            })}
          </div>
          {tabEntries.length > 1 ? (
            <button
              type="button"
              className="shell-action shell-tabs-overflow"
              aria-label="所有已打开标签"
              title={`所有已打开标签 (${tabEntries.length})`}
              aria-haspopup="menu"
              aria-expanded={menu?.kind === 'tabs' && menu.domain === domain}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect()
                setMenu((value) =>
                  value?.kind === 'tabs' && value.domain === domain
                    ? null
                    : {
                        kind: 'tabs',
                        id: null,
                        x: r.left,
                        y: r.bottom + 4,
                        domain,
                        trigger: e.currentTarget,
                      },
                )
              }}
            >
              <ChevronDown size={14} />
              <span>{tabEntries.length}</span>
            </button>
          ) : null}
          <button
            className="shell-action"
            aria-label={domain === 'bottom' ? '新建终端' : '新建标签页'}
            title={domain === 'bottom' ? '新建终端' : '新建标签页'}
            disabled={
              domain === 'bottom'
                ? terminals.busy || props.disabled || props.terminalDisabled
                : state.routes.length >= SHELL_ROUTE_LIMIT
            }
            onClick={domain === 'bottom' ? newTerminal : openNewTab}
          >
            <Plus size={16} />
          </button>
          <span className="shell-tab-spacer" />
          {domain === 'bottom' ? (
            <button
              className="shell-action"
              aria-label={terminalFull ? '恢复终端面板' : '最大化终端面板'}
              title={terminalFull ? '恢复终端面板' : '最大化终端面板'}
              aria-pressed={terminalFull}
              onClick={() => setBottomMaximized((value) => !value)}
            >
              {terminalFull ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
          ) : null}
          {domain === 'content' ? (
            <span ref={layoutMenuWrap} style={{ display: 'contents' }}>
              <ActionMenu
                label="内容面板布局"
                className="shell-action"
                actions={[
                  {
                    id: 'split',
                    label: state.split ? '合并内容分屏' : '分屏内容面板',
                    disabled: !state.split && state.content.ids.length < 2,
                    onSelect: () => split(),
                  },
                  {
                    id: 'area',
                    label: '新增内容区域',
                    disabled: areas.length >= CONTENT_AREA_LIMIT || provisioning,
                    onSelect: () => {
                      const triggerBtn =
                        layoutMenuWrap.current?.querySelector<HTMLButtonElement>('button') ||
                        container.current?.querySelector<HTMLButtonElement>(
                          '.shell-pane--content button[aria-label="内容面板布局"]',
                        )
                      const rect = triggerBtn?.getBoundingClientRect()
                      setMenu({
                        kind: 'chooser',
                        id: null,
                        x: rect ? rect.left : Math.max(8, window.innerWidth - 240),
                        y: rect ? rect.bottom + 4 : 52,
                        domain: 'content',
                        area: true,
                        trigger: triggerBtn,
                      })
                    },
                  },
                  {
                    id: 'closefiles',
                    label: '关闭文件面板',
                    disabled: !state.routes.some((route) => route.kind === 'editor'),
                    separator: true,
                    onSelect: () => {
                      const route = state.routes.find((r) => r.kind === 'editor')
                      if (route) void close(route)
                    },
                  },
                ]}
              >
                <MoreHorizontal size={17} />
              </ActionMenu>
            </span>
          ) : null}
          {domain === 'content' ? (
            <button
              className="shell-action"
              aria-label={state.full ? '恢复分栏' : '最大化内容面板'}
              title={state.full ? '恢复分栏' : '最大化内容面板'}
              aria-pressed={state.full}
              onClick={() => setState((s) => ({ ...s, full: !s.full }))}
            >
              {state.full ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          ) : null}
          <button
            className="shell-action"
            aria-label={domain === 'bottom' ? '隐藏终端' : '隐藏内容面板'}
            title={domain === 'bottom' ? '隐藏终端' : '隐藏内容面板'}
            onClick={() => hide(domain)}
          >
            {domain === 'bottom' ? <ChevronDown size={16} /> : <PanelRight size={17} />}
          </button>
        </div>
        <div
          className={`shell-pane-content ${domain === 'content' ? 'shell-content-deck' : ''} ${domain === 'content' && splitVisible ? 'shell-content-deck--split' : ''}`}
          id={`shell-content-${domain}`}
          role="tabpanel"
        >
          {domain === 'content' ? (
            contentSlots()
          ) : (
            <div className="shell-content-slot" ref={bottomSlot} />
          )}
          {provisioning && !active && !terminals.error ? (
            <div className="dev-empty">
              {!terminals.ready
                ? '正在读取终端…'
                : props.disabled
                  ? '模型运行期间暂停新建终端。'
                  : '点击加号新建终端。'}
            </div>
          ) : null}
          {terminals.error ? (
            <div className="dev-error" role="alert">
              {terminals.error}
              {!terminals.loaded ? (
                <button onClick={terminals.retryList}>重试读取终端</button>
              ) : !props.disabled && !props.terminalDisabled ? (
                <button onClick={newTerminal} disabled={terminals.busy}>
                  重试新建终端
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
    )
  }

  const menuRoute = state.routes.find((r) => r.id === menu?.id)
  const menuFile = filePane?.tabs.find((file) => file.id === menu?.fileId)
  const overflowTabEntries = menu?.kind === 'tabs' ? buildTabEntries(menu.domain) : []

  return (
    <div
      ref={container}
      className={`workspace-main ${state.bottom.open ? 'workspace-main--terminal' : ''} ${terminalFull ? 'workspace-main--terminal-full' : ''}`}
      data-shell-scope={key}
      onFocusCapture={(event) => {
        focusEpoch.current++
        if (!(event.target as HTMLElement).closest('.shell-pane')) {
          setState((s) => (s.focus === 'main' ? s : { ...s, focus: 'main' }))
        }
      }}
    >
      <PortalLayoutBoundary stamp={layoutStamp} beforeMutation={stageHosts}>
        <div
          className={`workspace-panels shell-workspace ${state.side === 'left' ? 'shell-workspace--left' : ''} ${state.full && state.content.open ? 'shell-workspace--full' : ''} ${narrow ? 'shell-workspace--narrow' : ''}`}
        >
          <div className="shell-main-surface">{props.children}</div>
          {renderPane('content')}
        </div>
        {renderPane('bottom')}
      </PortalLayoutBoundary>
      <div ref={transit} className="shell-route-transit" />
      <div ref={parking} className="shell-route-parking" aria-hidden="true" inert />
      {createPortal(
        <FilePaneContext.Provider value={setFilePane}>
          {props.editor(state.routes.some((route) => route.kind === 'editor' && visibleIds.has(route.id)))}
        </FilePaneContext.Provider>,
        host('editor'),
        'editor',
      )}
      {state.routes
        .filter((route) => route.kind !== 'editor' && (route.kind !== 'terminal' || visibleIds.has(route.id)))
        .map((route) =>
          createPortal(
            route.kind === 'review' ? (
              props.review
            ) : route.kind === 'apps' ? (
              typeof props.apps === 'function' ? (
                props.apps(visibleIds.has(route.id))
              ) : (
                props.apps
              )
            ) : route.kind === 'browser' ? (
              <BrowserPaneContext.Provider value={setBrowserPane}>
                {props.browser(
                  state.full,
                  (full) => setState((s) => ({ ...s, full })),
                  visibleIds.has(route.id),
                )}
              </BrowserPaneContext.Provider>
            ) : route.kind === 'new-tab' ? (
              <WorkspaceNewTab
                projectId={props.projectId}
                threadId={props.threadId}
                disabled={props.disabled}
                terminalDisabled={props.terminalDisabled}
                onTool={(kind) => open(kind, route.id)}
                onMore={openChooser}
                onNavigate={(url) => props.onNavigateNewTab(url, route.id)}
              />
            ) : terminals.sessions.find((session) => session.id === route.sessionId) ? (
              <TerminalPanel
                key={route.sessionId}
                session={terminals.sessions.find((session) => session.id === route.sessionId)!}
                projectId={props.projectId}
                threadId={props.threadId}
                disabled={props.disabled || terminals.busy}
                focusOnMount={false}
                onSessionChange={terminals.updateSession}
              />
            ) : (
              <div className="dev-empty">正在确认终端会话…</div>
            ),
            host(hostKey(route)),
            hostKey(route),
          ),
        )}
      {menu
        ? createPortal(
            <>
              <div className="shell-menu-dismiss" onPointerDown={() => closeMenu(true)} />
              <div
                ref={menuElement}
                className="shell-menu"
                role="menu"
                aria-label={menu.kind === 'tabs' ? '所有已打开标签' : '内容标签'}
                style={menuPosition}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    closeMenu(true)
                    return
                  }
                  if (e.key === 'Tab') {
                    e.preventDefault()
                    closeMenu(true)
                    return
                  }
                  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
                  e.preventDefault()
                  const items = [
                    ...e.currentTarget.querySelectorAll<HTMLButtonElement>(
                      '[role="menuitem"]:not(:disabled)',
                    ),
                  ]
                  const index = items.indexOf(document.activeElement as HTMLButtonElement)
                  items[
                    e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? items.length - 1
                        : (index + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
                  ]?.focus()
                }}
              >
                {menu.kind === 'tabs' ? (
                  overflowTabEntries.map(({ key: entryKey, route, file, browserTab, label, selected }) => {
                    const Icon = icons[route.kind]
                    return (
                      <div
                        key={entryKey}
                        className={`shell-menu-row${selected ? ' shell-menu-row--active' : ''}`}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            select(route.id)
                            if (file) filePane?.select(file.id)
                            if (browserTab && !browserTab.active) browserPane?.select(browserTab.id)
                            closeMenu(false)
                          }}
                        >
                          {file ? <FileIcon path={file.id} /> : <Icon size={15} />}
                          <span>{label}</span>
                        </button>
                        <button
                          type="button"
                          className="shell-menu-row-close"
                          aria-label={file ? `关闭文件 ${file.id}` : `关闭 ${label}`}
                          title="关闭"
                          disabled={
                            file ? filePane?.busy : terminals.busy && route.kind === 'terminal'
                          }
                          onClick={() => {
                            if (file) {
                              filePane?.close(file.id)
                            } else {
                              void close(route)
                            }
                          }}
                        >
                          <X size={13} />
                        </button>
                      </div>
                    )
                  })
                ) : menuFile ? (
                  <>
                    <button
                      role="menuitem"
                      disabled={!menuFile.preview}
                      onClick={() => {
                        filePane?.pin(menuFile.id)
                        closeMenu(true)
                      }}
                    >
                      固定标签
                    </button>
                    <button
                      role="menuitem"
                      disabled={filePane?.busy}
                      onClick={() => {
                        filePane?.close(menuFile.id)
                        closeMenu(false)
                      }}
                    >
                      关闭文件
                    </button>
                    <button
                      role="menuitem"
                      disabled={filePane?.busy || filePane?.tabs.length === 1}
                      onClick={() => {
                        filePane?.closeMany(
                          filePane.tabs.filter((f) => f.id !== menuFile.id).map((f) => f.id),
                        )
                        closeMenu(false)
                      }}
                    >
                      关闭其他文件
                    </button>
                    <button
                      role="menuitem"
                      disabled={filePane?.busy || filePane?.tabs.at(-1)?.id === menuFile.id}
                      onClick={() => {
                        filePane?.closeMany(
                          filePane.tabs
                            .slice(filePane.tabs.findIndex((f) => f.id === menuFile.id) + 1)
                            .map((f) => f.id),
                        )
                        closeMenu(false)
                      }}
                    >
                      关闭右侧文件
                    </button>
                  </>
                ) : menuRoute ? (
                  <>
                    {registry[menuRoute.kind].destinations
                      .filter(
                        (d) =>
                          d !== (state.bottom.ids.includes(menuRoute.id) ? 'bottom' : state.side),
                      )
                      .map((d) => (
                        <button role="menuitem" key={d} onClick={() => move(menuRoute, d)}>
                          移到{d === 'left' ? '左侧' : d === 'right' ? '右侧' : '底部'}面板
                        </button>
                      ))}
                    {!areas.includes(menuRoute.id) &&
                    areas.length < CONTENT_AREA_LIMIT &&
                    state.content.active ? (
                      <button role="menuitem" onClick={() => split(menuRoute.id)}>
                        {areas.length === 1 ? '在第二内容区打开' : '在新内容区打开'}
                      </button>
                    ) : null}
                    {menuRoute.kind === 'terminal' ? (
                      <button
                        role="menuitem"
                        onClick={() => {
                          void terminals.reference(menuRoute.sessionId!, props.onReference)
                          closeMenu(false)
                        }}
                      >
                        引用终端输出
                      </button>
                    ) : null}
                    <button role="menuitem" onClick={() => void close(menuRoute)}>
                      关闭
                    </button>
                    <button
                      role="menuitem"
                      disabled={state[menu.domain].ids.length < 2}
                      onClick={() => {
                        closeQueue(
                          state[menu.domain].ids.filter((id) => id !== menuRoute.id),
                        )
                      }}
                    >
                      关闭其他标签
                    </button>
                    <button
                      role="menuitem"
                      disabled={
                        state[menu.domain].ids.indexOf(menuRoute.id) ===
                        state[menu.domain].ids.length - 1
                      }
                      onClick={() => {
                        closeQueue(
                          state[menu.domain].ids.slice(
                            state[menu.domain].ids.indexOf(menuRoute.id) + 1,
                          ),
                        )
                      }}
                    >
                      关闭右侧标签
                    </button>
                  </>
                ) : (
                  Object.entries(registry)
                    .filter(([kind]) => kind !== 'new-tab')
                    .map(([kind, value]) => (
                      <button
                        role="menuitem"
                        key={kind}
                        disabled={
                          menu.area &&
                          (kind === 'terminal'
                            ? props.disabled || props.terminalDisabled || terminals.busy
                            : areas.some((id) =>
                                state.routes.some((route) => route.id === id && route.kind === kind),
                              ))
                        }
                        onClick={() =>
                          menu.area ? openArea(kind as ToolKind) : open(kind as ToolKind)
                        }
                      >
                        {value.title}
                        {menu.area ? '（新内容区）' : ''}
                      </button>
                    ))
                )}
              </div>
            </>,
            document.body,
          )
        : null}
      <ConfirmDialog
        open={Boolean(pendingClose)}
        title={pendingClose?.title || ''}
        message={pendingClose?.message || ''}
        detail={pendingClose?.detail}
        danger={pendingClose?.reason === 'running-terminal'}
        confirmLabel={pendingClose?.reason === 'running-terminal' ? '结束终端' : '关闭面板'}
        onCancel={() => setPendingClose(null)}
        onConfirm={() => {
          const item = pendingClose
          setPendingClose(null)
          if (!item) return
          void performClose(item.route).then((ok) => {
            if (ok) item.after?.()
          })
        }}
      />
    </div>
  )
})
