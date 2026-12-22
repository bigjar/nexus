import {
  Activity,
  ArrowLeft,
  Brain,
  Check,
  ChevronDown,
  Cpu,
  Mic,
  Palette,
  Search,
  Settings,
  Smartphone,
  X,
} from 'lucide-react'
import {useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent} from 'react'
import {createPortal} from 'react-dom'
import {formatError} from '../lib/errors'
import {
  announceMemoryChanged,
  fetchMemoryView,
  memoryApi,
  type LocalMemorySettings,
  type LocalMemoryView,
} from '../lib/local-memory'
import {useGeneralPreferences, type GeneralPreferences} from '../lib/general-preferences'
import {MemoryModal, MemorySwitch, SettingsRow} from './LocalMemory'
import '../settings.css'
import {DesktopSettings} from './DesktopSettings'
import {ExternalEditorSettings} from './ExternalEditor'
import {MediaSettings} from './MediaSettings'
import {RemoteHosts} from './RemoteHosts'
import {ComposerPredictionRow} from './ComposerPredictions'
import {AppearanceSettings, LocalActivity} from './AppearanceSettings'
import {ModelProvidersManager} from './ModelSettings'
import type {DevScope} from '../lib/developer'
import type {ModelInfo} from '../types'
import {SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH} from './Sidebar'

export type SettingsSection =
  | 'general-settings'
  | 'appearance'
  | 'models'
  | 'personalization'
  | 'remote-hosts'
  | 'media'
  | 'activity'

type SectionGroup = '常用' | '更多'

export const settingsSections: {
  id: SettingsSection
  group: SectionGroup
  label: string
  subtitle: string
  terms: string[]
  Icon: typeof Settings
}[] = [
  {
    id: 'general-settings',
    group: '常用',
    label: '常规',
    subtitle: '输入交互、预览、桌面通知与默认编辑器',
    terms: ['发送快捷键', '跟进处理方式', '运行中发消息', '自动预览', '输入预测', 'Tab', '终端位置', '桌面通知', '编辑器', 'VS Code', 'Cursor'],
    Icon: Settings,
  },
  {
    id: 'appearance',
    group: '常用',
    label: '外观',
    subtitle: '明暗主题、动效皮肤、强调色与字体',
    terms: ['主题', '字体', '明亮', '深色', '浅色', '强调色', '动效皮肤', '凛冬飞雪', '皮肤', '飞雪'],
    Icon: Palette,
  },
  {
    id: 'models',
    group: '常用',
    label: '模型',
    subtitle: '管理模型提供商、默认模型与推理强度',
    terms: ['提供商', 'API', '模型目录', '推理强度', 'OpenAI', 'Codex', 'Antigravity'],
    Icon: Cpu,
  },
  {
    id: 'personalization',
    group: '常用',
    label: '记忆',
    subtitle: '控制 NEXUS 在本机记住你的偏好与上下文',
    terms: ['个性化', '记忆', 'memories', '删除记忆'],
    Icon: Brain,
  },
  {
    id: 'remote-hosts',
    group: '更多',
    label: '远控与连接',
    subtitle: '配对 iPhone 手机远控或连接个人微信 Bot',
    terms: ['远控', '手机远控', 'iPhone', '微信', 'WeChat', 'Bot', '跨电脑任务', '配对'],
    Icon: Smartphone,
  },
  {
    id: 'media',
    group: '更多',
    label: '语音与图片',
    subtitle: '按需开启语音输入、朗读与图像能力',
    terms: ['麦克风', '转写', 'STT', 'TTS', 'Realtime', '图像生成', '图片编辑'],
    Icon: Mic,
  },
  {
    id: 'activity',
    group: '更多',
    label: '用量',
    subtitle: '本机运行次数与 Token 消耗概览',
    terms: ['本地用量', '活动', 'token', '统计'],
    Icon: Activity,
  },
]

const GROUP_ORDER: SectionGroup[] = ['常用', '更多']

const LEGACY_SECTION_MAP: Record<string, SettingsSection> = {
  desktop: 'general-settings',
  prediction: 'general-settings',
  editors: 'general-settings',
  keyboard: 'general-settings',
  'computer-history': 'general-settings',
  updates: 'general-settings',
  advanced: 'general-settings',
}

export function settingsRoute(): SettingsSection | null {
  if (!window.location.pathname.startsWith('/settings')) return null
  if (window.location.pathname.endsWith('/personalization')) return 'personalization'
  const requested = new URLSearchParams(window.location.search).get('section')
  if (requested && LEGACY_SECTION_MAP[requested]) return LEGACY_SECTION_MAP[requested]
  return settingsSections.find(section => section.id === requested)?.id || 'general-settings'
}

export function settingsLocation(section: SettingsSection) {
  return section === 'personalization'
    ? '/settings/personalization'
    : section === 'general-settings'
      ? '/settings/general-settings'
      : '/settings/general-settings?section=' + encodeURIComponent(section)
}

function moveMenuFocus(event: ReactKeyboardEvent<HTMLElement>) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')]
  if (!items.length) return
  event.preventDefault()
  const index = items.indexOf(document.activeElement as HTMLButtonElement)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
  items[next].focus()
}

function sidebarWidth() {
  let requested = SIDEBAR_DEFAULT_WIDTH
  try {
    requested = Number(window.localStorage.getItem('sidebar-width') || SIDEBAR_DEFAULT_WIDTH)
  } catch {
    /* Match the shell's default width without requiring browser storage. */
  }
  return Math.max(
    SIDEBAR_MIN_WIDTH,
    Math.min(Number.isFinite(requested) ? requested : SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MAX_WIDTH, window.innerWidth - 240),
  )
}

export function SettingsSidebar({
  section,
  onSection,
  onBack,
}: {
  section: SettingsSection
  onSection: (section: SettingsSection) => void
  onBack?: () => void
}) {
  const [query, setQuery] = useState('')
  const [width, setWidth] = useState(sidebarWidth)
  const input = useRef<HTMLInputElement>(null)
  const drag = useRef<{pointer: number; start: number; width: number} | null>(null)

  useEffect(() => {
    const refresh = () => setWidth(sidebarWidth())
    window.addEventListener('resize', refresh)
    window.addEventListener('storage', refresh)
    window.addEventListener('nexus:sidebar-width-changed', refresh)
    return () => {
      window.removeEventListener('resize', refresh)
      window.removeEventListener('storage', refresh)
      window.removeEventListener('nexus:sidebar-width-changed', refresh)
    }
  }, [])

  const trimmed = query.trim().toLowerCase()
  const found = settingsSections.filter(
    item => !trimmed || [item.label, item.subtitle, item.id, ...item.terms].some(term => term.toLowerCase().includes(trimmed)),
  )

  const saveWidth = (value: number) => {
    const next = Math.max(SIDEBAR_MIN_WIDTH, Math.min(value, SIDEBAR_MAX_WIDTH, window.innerWidth - 240))
    try {
      window.localStorage.setItem('sidebar-width', String(next))
      setWidth(next)
      window.dispatchEvent(new Event('nexus:sidebar-width-changed'))
    } catch {
      /* Keep the measured current width when persistence is unavailable. */
    }
  }

  return (
    <aside className="settings-sidebar" id="settings-sidebar" style={{width, flexBasis: width}}>
      <div className="settings-sidebar-header">
        {onBack ? (
          <button type="button" className="settings-back" onClick={onBack}>
            <ArrowLeft size={14} />
            返回聊天
          </button>
        ) : null}
        <h1>设置</h1>
      </div>
      <div className="settings-search">
        <Search size={14} />
        <input
          ref={input}
          type="search"
          aria-label="搜索设置"
          placeholder="搜索设置…"
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.preventDefault()
              setQuery('')
            }
            if (event.key === 'Enter' && found.length === 1 && !event.nativeEvent.isComposing) {
              event.preventDefault()
              onSection(found[0].id)
            }
          }}
        />
        {query ? (
          <button
            type="button"
            aria-label="清除设置搜索"
            onClick={() => {
              setQuery('')
              input.current?.focus()
            }}
          >
            <X size={12} />
          </button>
        ) : null}
      </div>
      <nav
        aria-label="设置"
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          const active = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-settings-panel-slug]') : null
          if (!active) return
          const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-settings-panel-slug]')]
          const next = buttons[buttons.indexOf(active) + (event.key === 'ArrowDown' ? 1 : -1)]
          if (next) {
            event.preventDefault()
            next.focus()
            next.click()
          }
        }}
      >
        {trimmed ? (
          found.map(({id, label, Icon}) => (
            <button
              type="button"
              key={id}
              className={section === id ? 'selected' : ''}
              data-settings-panel-slug={id}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => onSection(id)}
            >
              <Icon size={15} />
              <span>{label}</span>
            </button>
          ))
        ) : (
          GROUP_ORDER.map(group => {
            const items = found.filter(item => item.group === group)
            if (!items.length) return null
            return (
              <div key={group} className="settings-nav-group">
                <h2>{group}</h2>
                {items.map(({id, label, Icon}) => (
                  <button
                    type="button"
                    key={id}
                    className={section === id ? 'selected' : ''}
                    data-settings-panel-slug={id}
                    aria-current={section === id ? 'page' : undefined}
                    onClick={() => onSection(id)}
                  >
                    <Icon size={15} />
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            )
          })
        )}
        {!found.length ? <p className="settings-no-results">未找到匹配的设置项</p> : null}
      </nav>
      <div
        className="settings-sidebar-resizer"
        role="separator"
        aria-label="调整侧边栏宽度"
        aria-orientation="vertical"
        aria-valuemin={SIDEBAR_MIN_WIDTH}
        aria-valuemax={Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - 240))}
        aria-valuenow={width}
        tabIndex={0}
        onDoubleClick={() => saveWidth(SIDEBAR_DEFAULT_WIDTH)}
        onKeyDown={event => {
          const next =
            event.key === 'Home'
              ? SIDEBAR_MIN_WIDTH
              : event.key === 'End'
                ? Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - 240)
                : event.key === 'ArrowLeft'
                  ? width - 10
                  : event.key === 'ArrowRight'
                    ? width + 10
                    : null
          if (next !== null) {
            event.preventDefault()
            saveWidth(next)
          }
        }}
        onPointerDown={event => {
          if (event.button !== 0) return
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = {pointer: event.pointerId, start: event.clientX, width}
        }}
        onPointerMove={event => {
          const current = drag.current
          if (current?.pointer === event.pointerId) saveWidth(current.width + event.clientX - current.start)
        }}
        onPointerUp={() => {
          drag.current = null
        }}
        onPointerCancel={() => {
          drag.current = null
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
      />
    </aside>
  )
}

function MemorySettings({visible}: {visible: boolean}) {
  const [view, setView] = useState<LocalMemoryView | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(false)
  const [loading, setLoading] = useState(true)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetError, setResetError] = useState('')
  const [resetPending, setResetPending] = useState(false)
  const [revision, setRevision] = useState(0)
  const scope = useRef(0)
  const saving = useRef(false)
  const deleting = useRef(false)

  useEffect(() => {
    scope.current++
    return () => {
      scope.current++
    }
  }, [])

  useEffect(() => {
    if (!visible || pending || resetPending) return
    const token = scope.current
    const controller = new AbortController()
    setLoading(true)
    void fetchMemoryView('/runtime/local-memory', {signal: controller.signal})
      .then(value => {
        if (scope.current === token && !controller.signal.aborted) {
          setView(value)
          setError('')
        }
      })
      .catch(err => {
        if (scope.current === token && !controller.signal.aborted) {
          setError(err instanceof Error ? err.message : '无法加载 NEXUS 记忆设置')
        }
      })
      .finally(() => {
        if (scope.current === token) setLoading(false)
      })
    return () => {
      controller.abort()
    }
  }, [revision, visible])

  const save = async (patch: Partial<LocalMemorySettings>, failureLabel = '无法保存 NEXUS 记忆设置') => {
    if (!view || saving.current || deleting.current) return
    const token = scope.current
    saving.current = true
    setPending(true)
    setError('')
    setNotice('')
    try {
      const next = await fetchMemoryView('/runtime/local-memory', {
        method: 'PUT',
        body: JSON.stringify({...view.settings, ...patch}),
      })
      announceMemoryChanged()
      if (scope.current === token) setView(next)
    } catch (err) {
      if (scope.current === token) setError(`${failureLabel}${err instanceof Error ? `：${err.message}` : ''}`)
    } finally {
      if (scope.current === token) {
        saving.current = false
        setPending(false)
      }
    }
  }

  const reset = async () => {
    if (deleting.current) return
    const token = scope.current
    deleting.current = true
    setResetPending(true)
    setResetError('')
    setNotice('')
    try {
      const result = await memoryApi<{deleted: boolean}>('/runtime/local-memory/reset', {
        method: 'POST',
        body: JSON.stringify({confirmed: true}),
      })
      if (result.deleted !== true) throw new Error('无法删除 NEXUS 记忆')
      announceMemoryChanged()
      if (scope.current === token) {
        setResetOpen(false)
        setNotice('NEXUS 记忆已删除')
      }
    } catch (err) {
      console.error('Unable to delete NEXUS memories', err)
      if (scope.current === token) setResetError('无法删除 NEXUS 记忆')
    } finally {
      if (scope.current === token) {
        deleting.current = false
        setResetPending(false)
      }
    }
  }

  return (
    <section className="settings-section">
      <header className="settings-section-header">
        <div>
          <h2>NEXUS 本地记忆</h2>
          <p>仅保存在当前电脑本地，用于跨对话记住你的偏好与工作上下文。</p>
        </div>
      </header>
      {!view && !error ? (
        <div className="memory-loading" role="status" aria-label="正在加载 NEXUS 记忆设置">
          <span />
          <span />
        </div>
      ) : null}
      {!view && error ? (
        <div className="settings-load-error" role="alert">
          <span title={error}>无法加载 NEXUS 记忆设置</span>
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            disabled={loading}
            onClick={() => setRevision(value => value + 1)}
          >
            重试
          </button>
        </div>
      ) : null}
      {view ? (
        <div className="settings-row-group">
          <SettingsRow
            label="启用 NEXUS 记忆功能"
            description="自动从本机对话提炼长期记忆，并在后续聊天中提供个性化体验"
          >
            <MemorySwitch
              label="启用 NEXUS 记忆"
              checked={view.effective.enabled && view.settings.use_memories && view.settings.generate_memories}
              disabled={pending || resetPending}
              onChange={enabled => void save({enabled, use_memories: enabled, generate_memories: enabled})}
            />
          </SettingsRow>
          <SettingsRow
            label="允许从使用工具的聊天中生成记忆"
            description="包含 MCP 工具调用或网页搜索结果的聊天也可以参与生成记忆"
          >
            <MemorySwitch
              label="允许从使用工具的聊天中生成记忆"
              checked={!view.settings.disable_on_external_context}
              disabled={!view.effective.enabled || pending || resetPending}
              onChange={enabled =>
                void save({disable_on_external_context: !enabled}, '无法保存从使用工具的聊天中创建记忆的偏好设置')
              }
            />
          </SettingsRow>
          <SettingsRow label="删除 NEXUS 记忆" description="清空本机保存的全部记忆条目，无法撤销">
            <button
              type="button"
              className="settings-button settings-button--danger settings-button--toolbar"
              disabled={resetPending}
              onClick={() => {
                setResetError('')
                setResetOpen(true)
              }}
            >
              删除全部记忆
            </button>
          </SettingsRow>
        </div>
      ) : null}
      {view && error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-feedback" role="status">{notice}</p> : null}
      {resetOpen ? (
        <MemoryModal
          compact
          busy={resetPending}
          title="要删除全部 NEXUS 记忆吗？"
          subtitle="此操作将删除本地主机的所有 NEXUS 记忆"
          onClose={() => setResetOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="settings-button settings-button--ghost"
                disabled={resetPending}
                onClick={() => setResetOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="settings-button settings-button--danger"
                disabled={resetPending}
                onClick={() => void reset()}
              >
                {resetPending ? <span className="settings-spinner" aria-label="正在删除" /> : null}
                删除
              </button>
            </>
          }
        >
          {resetError ? <p className="settings-error" role="alert">{resetError}</p> : null}
        </MemoryModal>
      ) : null}
    </section>
  )
}

function Segmented<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T
  options: {value: T; label: string}[]
  label: string
  onChange: (value: T) => void
}) {
  return (
    <div className="settings-segmented" role="group" aria-label={label}>
      {options.map(option => (
        <button
          type="button"
          key={option.value}
          aria-pressed={value === option.value}
          className={value === option.value ? 'selected' : ''}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function GeneralSettings() {
  const {preferences, save, error: storageError} = useGeneralPreferences()
  const [error, setError] = useState('')
  const [shortcutOpen, setShortcutOpen] = useState(false)
  const [shortcutPos, setShortcutPos] = useState({top: 0, left: 0})
  const shortcut = useRef<HTMLDivElement>(null)
  const shortcutMenu = useRef<HTMLDivElement>(null)
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  const labels: Record<GeneralPreferences['sendShortcut'], string> = {
    enter: '按 Enter 键',
    cmdIfMultiline: `${modifier} + Enter 用于多行提示`,
    cmdAlways: `总是使用 ${modifier} + Enter`,
  }

  const update = (patch: Partial<GeneralPreferences>, failureLabel = '无法保存偏好设置') => {
    try {
      save(patch)
      setError('')
    } catch (err) {
      setError(`${failureLabel}：${formatError(err)}`)
    }
  }

  useLayoutEffect(() => {
    if (!shortcutOpen) return
    const place = () => {
      const trigger = shortcut.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')
      const popup = shortcutMenu.current
      if (!trigger || !popup) return
      const anchor = trigger.getBoundingClientRect()
      const bounds = popup.getBoundingClientRect()
      const below = anchor.bottom + 6
      const top =
        below + bounds.height <= window.innerHeight - 12
          ? below
          : Math.max(12, anchor.top - bounds.height - 6)
      const left = Math.max(12, Math.min(anchor.right - bounds.width, window.innerWidth - bounds.width - 12))
      setShortcutPos({top, left})
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [shortcutOpen])

  useEffect(() => {
    if (!shortcutOpen) return
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!shortcut.current?.contains(target) && !shortcutMenu.current?.contains(target)) {
        setShortcutOpen(false)
      }
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setShortcutOpen(false)
        shortcut.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', key)
    shortcutMenu.current?.querySelector<HTMLButtonElement>('[role="menuitem"][data-selected="true"]')?.focus()
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', key)
    }
  }, [shortcutOpen])

  return (
    <div className="settings-sections">
      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>对话与输入</h2>
            <p>控制消息发送快捷键、运行中插话或排队，以及输入补全</p>
          </div>
        </header>
        <div className="settings-row-group">
          <SettingsRow label="发送快捷键" description="选择按 Enter 时是发送提示还是插入换行">
            <div className="settings-shortcut" ref={shortcut}>
              <button
                type="button"
                className="settings-select-trigger"
                aria-label="发送快捷键"
                aria-haspopup="menu"
                aria-expanded={shortcutOpen}
                onClick={() => setShortcutOpen(value => !value)}
              >
                {labels[preferences.sendShortcut]}
                <ChevronDown size={13} />
              </button>
              {shortcutOpen
                ? createPortal(
                    <div
                      ref={shortcutMenu}
                      className="settings-shortcut-menu"
                      role="menu"
                      aria-label="发送快捷键"
                      style={shortcutPos}
                      onKeyDown={event => {
                        moveMenuFocus(event)
                        if (event.key === 'Tab') setShortcutOpen(false)
                      }}
                    >
                      {(['enter', 'cmdIfMultiline', 'cmdAlways'] as const).map(sendShortcut => (
                        <button
                          type="button"
                          key={sendShortcut}
                          role="menuitem"
                          data-selected={preferences.sendShortcut === sendShortcut}
                          onClick={() => {
                            update({sendShortcut})
                            setShortcutOpen(false)
                            shortcut.current?.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus()
                          }}
                        >
                          <span>{labels[sendShortcut]}</span>
                          {preferences.sendShortcut === sendShortcut ? <Check size={14} color="var(--accent)" /> : null}
                        </button>
                      ))}
                    </div>,
                    document.body,
                  )
                : null}
            </div>
          </SettingsRow>
          <SettingsRow
            label="运行中发消息"
            description={`AI 执行中发送新消息的默认行为（${modifier} + ${preferences.sendShortcut === 'enter' ? '' : 'Shift + '}Enter 可切换）`}
          >
            <Segmented
              label="跟进处理方式"
              value={preferences.followUp}
              options={[
                {value: 'queue', label: '排队'},
                {value: 'steer', label: '插话'},
              ]}
              onChange={followUp => update({followUp})}
            />
          </SettingsRow>
          <ComposerPredictionRow />
        </div>
      </section>

      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>工作区与预览</h2>
          </div>
        </header>
        <div className="settings-row-group">
          <SettingsRow label="自动预览生成文件" description="生成或编辑支持的产物后自动打开右侧预览面板">
            <MemorySwitch
              label="自动预览生成文件"
              checked={preferences.autoPreview}
              onChange={autoPreview => update({autoPreview})}
            />
          </SettingsRow>
          <SettingsRow label="默认终端位置" description="终端面板默认停靠在底部或右侧">
            <Segmented
              label="默认终端位置"
              value={preferences.terminalPosition}
              options={[
                {value: 'bottom', label: '底部'},
                {value: 'right', label: '右侧'},
              ]}
              onChange={terminalPosition => update({terminalPosition}, '无法保存终端位置偏好设置')}
            />
          </SettingsRow>
        </div>
      </section>

      <DesktopSettings />
      <ExternalEditorSettings />

      {error || storageError ? <p className="settings-error" role="alert">{error || storageError}</p> : null}
    </div>
  )
}

export function SettingsPage({
  section,
  onModelSaved,
  running = false,
  visible = true,
}: {
  section: SettingsSection
  scope?: DevScope
  onHistoryReferenced?: (scope: DevScope) => void
  onModelSaved?: (model: ModelInfo) => void
  running?: boolean
  visible?: boolean
}) {
  const [visited, setVisited] = useState<SettingsSection[]>([section])
  useEffect(() => {
    setVisited(previous => (previous.includes(section) ? previous : [...previous, section]))
  }, [section])

  const activeMeta = settingsSections.find(item => item.id === section)

  const content = (id: SettingsSection) => {
    switch (id) {
      case 'general-settings':
        return <GeneralSettings />
      case 'appearance':
        return <AppearanceSettings />
      case 'models':
        return (
          <section className="settings-section" aria-label="模型">
            <ModelProvidersManager
              mode="embedded"
              visible={visible && section === id}
              running={running}
              onSaved={model => onModelSaved?.(model)}
            />
          </section>
        )
      case 'remote-hosts':
        return <RemoteHosts />
      case 'personalization':
        return <MemorySettings visible={visible && section === id} />
      case 'media':
        return <MediaSettings />
      case 'activity':
        return (
          <div className="settings-sections">
            <LocalActivity visible={visible && section === id} />
          </div>
        )
    }
  }

  return (
    <main className="nexus-settings-page">
      <div className={`settings-page-content${section === 'models' ? ' settings-page-content--wide' : ''}`}>
        <header className="settings-page-header">
          <h1>{activeMeta?.label}</h1>
          {activeMeta?.subtitle ? <p>{activeMeta.subtitle}</p> : null}
        </header>
        <div>
          {visited.map(id => (
            <div hidden={section !== id} key={id}>
              {content(id)}
            </div>
          ))}
        </div>
      </div>
    </main>
  )
}
