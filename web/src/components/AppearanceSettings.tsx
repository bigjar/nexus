import {Check, ChevronDown, RotateCcw} from 'lucide-react'
import {useEffect, useState, type KeyboardEvent as ReactKeyboardEvent} from 'react'
import {formatError} from '../lib/errors'
import {SettingsRow} from './LocalMemory'
import '../appearance.css'

type Appearance = {
  theme: 'dark' | 'light' | 'system'
  skin: 'none' | 'winter-snow'
  accent: string
  background: string
  foreground: string
  uiFont: string
  codeFont: string
  displayName: string
  companion: 'off' | 'mini' | 'cat'
}

const KEY = 'nexus:appearance:v1'
const EVENT = 'nexus:appearance-changed'
const defaults: Appearance = {
  theme: 'dark',
  skin: 'none',
  accent: '#339cff',
  background: '',
  foreground: '',
  uiFont: 'system-ui',
  codeFont: 'ui-monospace',
  displayName: '本地用户',
  companion: 'off',
}
const fonts = ['system-ui', 'ui-monospace', 'Arial', 'Helvetica', 'Menlo', 'Monaco', 'PingFang SC', 'Microsoft YaHei', 'Georgia']
const accentPresets = [
  {color: '#339cff', label: '星辰蓝'},
  {color: '#8b5cf6', label: '极光紫'},
  {color: '#10b981', label: '翡翠绿'},
  {color: '#f59e0b', label: '琥珀橙'},
  {color: '#ec4899', label: '珊瑚粉'},
  {color: '#06b6d4', label: '冰川青'},
]

function parse(value: unknown): Appearance {
  const v = value as Partial<Appearance>
  const skin = v?.skin ?? 'none'
  if (
    !v ||
    !['dark', 'light', 'system'].includes(v.theme || '') ||
    !['none', 'winter-snow'].includes(skin) ||
    !['off', 'mini', 'cat'].includes(v.companion || 'off') ||
    !fonts.includes(v.uiFont || '') ||
    !fonts.includes(v.codeFont || '') ||
    ![v.accent, v.background ?? '', v.foreground ?? ''].every(
      c => c === '' || (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)),
    ) ||
    (v.displayName !== undefined && (typeof v.displayName !== 'string' || v.displayName.length > 80))
  ) {
    throw Error('外观配置无效')
  }
  return {
    ...defaults,
    ...(v as Appearance),
    skin,
    background: v.background ?? '',
    foreground: v.foreground ?? '',
    companion: v.companion ?? 'off',
    displayName: v.displayName ?? defaults.displayName,
  }
}

function read() {
  try {
    return parse(JSON.parse(localStorage.getItem(KEY) || JSON.stringify(defaults)))
  } catch {
    return {...defaults}
  }
}

function save(v: Appearance) {
  localStorage.setItem(KEY, JSON.stringify(parse(v)))
  window.dispatchEvent(new Event(EVENT))
}

export function useAppearance() {
  const [value, setValue] = useState(read)
  useEffect(() => {
    const refresh = () => setValue(read())
    window.addEventListener(EVENT, refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener(EVENT, refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])
  useEffect(() => {
    const q = matchMedia('(prefers-color-scheme: light)')
    const apply = () => {
      const theme = value.theme === 'system' ? (q.matches ? 'light' : 'dark') : value.theme
      document.documentElement.dataset.theme = theme
      document.documentElement.dataset.skin = value.skin
      const defaultBg =
        value.skin === 'winter-snow'
          ? theme === 'light'
            ? '#f1f6fc'
            : '#07080b'
          : theme === 'light'
            ? '#ffffff'
            : '#181818'
      const vars = {
        '--accent': value.accent,
        '--bg': value.background || defaultBg,
        '--text': value.foreground || (theme === 'light' ? '#1a1c1f' : '#dfdfdf'),
        '--ui-font': value.uiFont,
        '--code-font': value.codeFont,
      }
      for (const [key, v] of Object.entries(vars)) document.documentElement.style.setProperty(key, v)
    }
    apply()
    q.addEventListener('change', apply)
    return () => q.removeEventListener('change', apply)
  }, [value])
  return value
}

export function AppearanceSettings() {
  const [value, setValue] = useState(read)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const refresh = () => setValue(read())
    window.addEventListener(EVENT, refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener(EVENT, refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  function update(patch: Partial<Appearance>) {
    try {
      const next = {...value, ...patch}
      save(next)
      setValue(next)
      setError('')
      setNotice('')
    } catch (e) {
      setError(formatError(e, '无法保存外观设置'))
    }
  }

  function handleRadioKeyDown<T extends string>(
    event: ReactKeyboardEvent<HTMLDivElement>,
    options: readonly {id: T}[],
    current: T,
    onSelect: (next: T) => void,
  ) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const index = options.findIndex(opt => opt.id === current)
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : (index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + options.length) %
            options.length
    onSelect(options[nextIndex].id)
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    radios[nextIndex]?.focus()
  }

  const themeOptions: {id: Appearance['theme']; label: string}[] = [
    {id: 'dark', label: '深色'},
    {id: 'light', label: '浅色'},
    {id: 'system', label: '跟随系统'},
  ]

  const skinOptions = [
    {id: 'none', label: '默认简洁', desc: '纯净无粒子动效', preview: 'none'},
    {id: 'winter-snow', label: '凛冬飞雪', desc: '输入框上方飘雪 · 积雪弹跳 · 冰霜结晶', preview: 'winter'},
  ] as const

  const isCustomized =
    value.theme !== defaults.theme ||
    value.skin !== defaults.skin ||
    value.accent.toLowerCase() !== defaults.accent ||
    value.background !== '' ||
    value.foreground !== '' ||
    value.uiFont !== defaults.uiFont ||
    value.codeFont !== defaults.codeFont

  return (
    <div className="settings-sections">
      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>主题与强调色</h2>
            <p>切换界面明暗风格与高亮强调色</p>
          </div>
          {isCustomized ? (
            <button
              type="button"
              className="settings-button settings-button--ghost settings-button--toolbar"
              onClick={() => {
                save(defaults)
                setValue({...defaults})
                setNotice('已恢复默认外观')
                setError('')
              }}
            >
              <RotateCcw size={13} />
              恢复默认
            </button>
          ) : null}
        </header>
        <div className="settings-row-group">
          <div
            className="settings-theme-grid"
            role="radiogroup"
            aria-label="界面主题"
            onKeyDown={event => handleRadioKeyDown(event, themeOptions, value.theme, theme => update({theme}))}
          >
            {themeOptions.map(opt => {
              const selected = value.theme === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  className={`settings-theme-card${selected ? ' selected' : ''}`}
                  onClick={() => update({theme: opt.id})}
                >
                  <div className={`settings-theme-preview settings-theme-preview--${opt.id}`}>
                    <span />
                    <span />
                  </div>
                  <div className="settings-theme-card-foot">
                    <span>{opt.label}</span>
                    {selected ? <Check size={14} color="var(--accent)" /> : null}
                  </div>
                </button>
              )
            })}
          </div>
          <SettingsRow label="强调色" description="用于按钮、高亮边框与选中状态">
            <div className="settings-swatch-row">
              {accentPresets.map(preset => {
                const selected = value.accent.toLowerCase() === preset.color.toLowerCase()
                return (
                  <button
                    key={preset.color}
                    type="button"
                    title={preset.label}
                    aria-label={`强调色 ${preset.label}`}
                    aria-pressed={selected}
                    className={`settings-swatch${selected ? ' selected' : ''}`}
                    style={{background: preset.color}}
                    onClick={() => update({accent: preset.color})}
                  >
                    {selected ? <Check size={12} strokeWidth={3} /> : null}
                  </button>
                )
              })}
              <input
                type="color"
                className="settings-color-input"
                aria-label="强调色"
                title="自定义强调色"
                value={value.accent}
                onChange={e => update({accent: e.target.value})}
              />
            </div>
          </SettingsRow>
        </div>
      </section>

      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>动效皮肤</h2>
            <p>为界面与输入框开启氛围动效，切后台自动暂停</p>
          </div>
        </header>
        <div className="settings-row-group">
          <div
            className="settings-skin-grid"
            role="radiogroup"
            aria-label="动效皮肤"
            onKeyDown={event => handleRadioKeyDown(event, skinOptions, value.skin, skin => update({skin}))}
          >
            {skinOptions.map(opt => {
              const selected = value.skin === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  className={`settings-theme-card${selected ? ' selected' : ''}`}
                  onClick={() => update({skin: opt.id})}
                >
                  <div className={`settings-skin-preview settings-skin-preview--${opt.preview}`} />
                  <div className="settings-theme-card-foot">
                    <div style={{display: 'flex', flexDirection: 'column', gap: 1}}>
                      <span>{opt.label}</span>
                      <span style={{fontSize: 11, fontWeight: 400, color: 'var(--muted)'}}>{opt.desc}</span>
                    </div>
                    {selected ? <Check size={14} color="var(--accent)" /> : null}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      </section>

      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>字体</h2>
            <p>调整界面正文与代码块使用的字体</p>
          </div>
        </header>
        <div className="settings-row-group">
          <SettingsRow label="界面字体" description="应用正文与按钮使用的字体">
            <select
              className="settings-select"
              aria-label="界面字体"
              value={value.uiFont}
              onChange={e => update({uiFont: e.target.value})}
            >
              {fonts.map(font => (
                <option key={font} value={font}>{font}</option>
              ))}
            </select>
          </SettingsRow>
          <SettingsRow label="代码字体" description="代码块、终端与差异视图使用的等宽字体">
            <select
              className="settings-select"
              aria-label="代码字体"
              value={value.codeFont}
              onChange={e => update({codeFont: e.target.value})}
            >
              {fonts.map(font => (
                <option key={font} value={font}>{font}</option>
              ))}
            </select>
          </SettingsRow>
        </div>
      </section>

      {notice ? <p className="settings-feedback" role="status">{notice}</p> : null}
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
    </div>
  )
}

export function LocalActivity({visible = true}: {visible?: boolean}) {
  const [stats, setStats] = useState<{
    runs: number
    tokens: number
    peak_tokens: number
    longest_ms: number
    days: {day: string; tokens: number; runs: number}[]
  }>()
  const [error, setError] = useState('')

  useEffect(() => {
    if (!visible) return
    const c = new AbortController()
    void fetch('/api/runtime/activity', {signal: c.signal})
      .then(async r => {
        const v = await r.json()
        if (!r.ok) throw Error(v.detail)
        setStats(v)
      })
      .catch(e => {
        if (!c.signal.aborted) setError(formatError(e, '无法读取本地活动统计'))
      })
    return () => c.abort()
  }, [visible])

  return (
    <section className="settings-section">
      <header className="settings-section-header">
        <div>
          <h2>本地用量概览</h2>
          <p>来自本机已记录用量（包含估算，日期按 UTC），不代表服务商账单</p>
        </div>
      </header>
      {stats ? (
        <div style={{display: 'flex', flexDirection: 'column', gap: 14}}>
          <div className="settings-stat-grid">
            <div className="settings-stat-card">
              <span>总运行次数</span>
              <strong>{stats.runs.toLocaleString()}</strong>
            </div>
            <div className="settings-stat-card">
              <span>累计 Tokens</span>
              <strong>{stats.tokens >= 1_000_000 ? `${(stats.tokens / 1_000_000).toFixed(2)}M` : stats.tokens.toLocaleString()}</strong>
            </div>
            <div className="settings-stat-card">
              <span>单次峰值</span>
              <strong>{stats.peak_tokens.toLocaleString()}</strong>
            </div>
            <div className="settings-stat-card">
              <span>最长耗时</span>
              <strong>{(stats.longest_ms / 60000).toFixed(1)} 分钟</strong>
            </div>
          </div>
          {stats.days.length > 0 ? (
            <details className="settings-disclosure">
              <summary>
                <div className="settings-disclosure-title">
                  <span>最近 {stats.days.length} 个活跃日明细</span>
                  <small>按日期查看每日运行次数与 Token 消耗</small>
                </div>
                <ChevronDown size={15} className="settings-disclosure-chevron" />
              </summary>
              <div className="settings-disclosure-body" style={{padding: '4px 12px 10px'}}>
                <table className="settings-table">
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>运行次数</th>
                      <th>Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.days.map(day => (
                      <tr key={day.day}>
                        <td>{day.day}</td>
                        <td>{day.runs}</td>
                        <td>{day.tokens.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          ) : null}
        </div>
      ) : (
        <p className="settings-feedback">{error || '正在读取本地记录…'}</p>
      )}
    </section>
  )
}

export function LocalCompanion(_props: {
  running: boolean
  waiting: boolean
  onVoice: () => void
  onNew: () => void
  onShow: () => void
}) {
  return null
}
