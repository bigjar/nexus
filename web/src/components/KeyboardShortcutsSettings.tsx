import {Keyboard, RotateCcw, Search} from 'lucide-react'
import {useEffect, useState} from 'react'
import {formatShortcutEvent, type CommandId, type ShortcutConfiguration} from '../lib/desktop-commands'
import {formatError} from '../lib/errors'
import {ConfirmDialog} from './InteractionSurface'
import {MemorySwitch, SettingsRow} from './LocalMemory'

export function KeyboardShortcutsSettings() {
  const [value, setValue] = useState<ShortcutConfiguration>()
  const [query, setQuery] = useState('')
  const [byKey, setByKey] = useState(false)
  const [recordingId, setRecordingId] = useState<CommandId | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (!window.workbenchDesktop?.shortcuts) return
    let live = true
    setLoading(true)
    setError('')
    void window.workbenchDesktop
      .shortcuts()
      .then(v => {
        if (live) setValue(v)
      })
      .catch(err => {
        if (live) setError(formatError(err, '无法读取快捷键配置'))
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [revision])

  if (!window.workbenchDesktop?.shortcuts) {
    return (
      <section className="settings-section">
        <div className="settings-row-group">
          <SettingsRow label="桌面端快捷键" description="仅在桌面客户端中可用" />
        </div>
      </section>
    )
  }

  function binding(id: CommandId, nextBinding: string) {
    setValue(v =>
      v ? {...v, preferences: {...v.preferences, bindings: {...v.preferences.bindings, [id]: nextBinding}}} : v,
    )
    setNotice('')
  }

  async function save(reset = false) {
    if (!value) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await window.workbenchDesktop!.shortcuts!(
        reset ? {bindings: {}, appshotDestination: value.preferences.appshotDestination} : value.preferences,
      )
      setValue(next)
      setRecordingId(null)
      setNotice(reset ? '已恢复默认快捷键' : '快捷键已保存')
    } catch (err) {
      setError(formatError(err, '保存快捷键失败'))
    } finally {
      setBusy(false)
    }
  }

  const filtered =
    value?.commands.filter(command =>
      !query
        ? true
        : byKey
          ? (value.preferences.bindings[command.id] || '')
              .replace('CommandOrControl', /Mac|iPhone|iPad/.test(navigator.platform) ? 'Command' : 'Control')
              .replace('Super', 'Command')
              .toLowerCase() === query.toLowerCase()
          : `${command.label} ${value.preferences.bindings[command.id]}`.toLowerCase().includes(query.toLowerCase()),
    ) || []

  return (
    <div className="settings-sections" aria-label="键盘快捷键">
      {value ? (
        <>
          <section className="settings-section">
            <header className="settings-section-header">
              <div>
                <h2>命令快捷键</h2>
                <p>标有「全局」的命令在其他应用中也能触发；点击「录制」按下组合键或留空停用</p>
              </div>
            </header>

            <div className="settings-row-group">
              <div className="settings-row">
                <div className="settings-search" style={{margin: 0, flex: 1}}>
                  <Search size={14} />
                  <input
                    aria-label="搜索快捷键"
                    data-shortcut-capture={byKey ? 'true' : undefined}
                    placeholder={byKey ? '直接按下组合键筛选（Esc/退格清空）…' : '按名称或按键搜索…'}
                    value={query}
                    onChange={event => {
                      if (!byKey) setQuery(event.target.value)
                    }}
                    onKeyDown={event => {
                      if (!byKey) return
                      event.preventDefault()
                      event.stopPropagation()
                      if (event.key === 'Escape' || event.key === 'Backspace' || event.key === 'Delete') {
                        setQuery('')
                        return
                      }
                      const formatted = formatShortcutEvent(event, false)
                      if (formatted) setQuery(formatted)
                    }}
                  />
                </div>
                <div style={{display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0}}>
                  <span style={{fontSize: 12.5, color: 'var(--muted)'}}>按键筛选</span>
                  <MemorySwitch
                    label="按键搜索"
                    checked={byKey}
                    onChange={next => {
                      setByKey(next)
                      setQuery('')
                    }}
                  />
                </div>
              </div>

              {filtered.map(command => {
                const isRecording = recordingId === command.id
                return (
                  <SettingsRow
                    key={command.id}
                    label={
                      <>
                        <span>{command.label}</span>
                        {command.global ? <span className="settings-badge settings-badge--accent">全局</span> : null}
                      </>
                    }
                  >
                    <div style={{display: 'flex', alignItems: 'center', gap: 6}}>
                      <input
                        className="settings-input settings-input--mono"
                        style={{width: 176}}
                        aria-label={`${command.label}快捷键`}
                        data-shortcut-capture={isRecording ? 'true' : undefined}
                        disabled={busy}
                        readOnly={isRecording}
                        value={isRecording ? '请按下组合键…' : value.preferences.bindings[command.id] || ''}
                        placeholder="未分配"
                        onBlur={() => {
                          if (isRecording) setRecordingId(null)
                        }}
                        onKeyDown={event => {
                          if (!isRecording) return
                          event.preventDefault()
                          event.stopPropagation()
                          if (event.key === 'Escape') {
                            setRecordingId(null)
                            return
                          }
                          if (event.key === 'Backspace' || event.key === 'Delete') {
                            binding(command.id, '')
                            setRecordingId(null)
                            return
                          }
                          const combo = formatShortcutEvent(event, true)
                          if (combo) {
                            binding(command.id, combo)
                            setRecordingId(null)
                          }
                        }}
                        onChange={event => {
                          if (!isRecording) binding(command.id, event.target.value)
                        }}
                      />
                      <button
                        type="button"
                        className={`settings-button settings-button--toolbar${isRecording ? ' settings-button--primary' : ''}`}
                        disabled={busy}
                        data-shortcut-capture={isRecording ? 'true' : undefined}
                        aria-label={isRecording ? `取消录制${command.label}快捷键` : `录制${command.label}快捷键`}
                        onKeyDown={event => {
                          if (!isRecording) return
                          event.preventDefault()
                          event.stopPropagation()
                          if (event.key === 'Escape') {
                            setRecordingId(null)
                            return
                          }
                          if (event.key === 'Backspace' || event.key === 'Delete') {
                            binding(command.id, '')
                            setRecordingId(null)
                            return
                          }
                          const combo = formatShortcutEvent(event, true)
                          if (combo) {
                            binding(command.id, combo)
                            setRecordingId(null)
                          }
                        }}
                        onClick={() => setRecordingId(isRecording ? null : command.id)}
                      >
                        <Keyboard size={13} />
                        {isRecording ? '取消' : '录制'}
                      </button>
                    </div>
                  </SettingsRow>
                )
              })}
              {filtered.length === 0 ? (
                <div className="settings-row">
                  <span style={{fontSize: 13, color: 'var(--muted)'}}>没有匹配的快捷键</span>
                </div>
              ) : null}
            </div>
          </section>

          <section className="settings-section">
            <header className="settings-section-header">
              <div>
                <h2>截图行为</h2>
              </div>
            </header>
            <div className="settings-row-group">
              <SettingsRow label="前台截图目的地" description="触发全局截图后将图片发送到的位置">
                <select
                  className="settings-select"
                  aria-label="前台截图目的地"
                  disabled={busy}
                  value={value.preferences.appshotDestination}
                  onChange={event => {
                    setNotice('')
                    setValue({
                      ...value,
                      preferences: {
                        ...value.preferences,
                        appshotDestination: event.target.value as 'current' | 'new' | 'quick',
                      },
                    })
                  }}
                >
                  <option value="current">当前聊天</option>
                  <option value="new">新聊天</option>
                  <option value="quick">快捷聊天</option>
                </select>
              </SettingsRow>
            </div>

            <div className="settings-actions">
              <button
                type="button"
                className="settings-button settings-button--primary"
                disabled={busy}
                onClick={() => void save()}
              >
                {busy ? '正在保存…' : '保存快捷键'}
              </button>
              <button
                type="button"
                className="settings-button settings-button--ghost"
                disabled={busy}
                onClick={() => setConfirmReset(true)}
              >
                <RotateCcw size={13} />
                恢复默认快捷键
              </button>
            </div>
          </section>

          {value.error ? <p className="settings-error" role="alert">{value.error}</p> : null}

          <ConfirmDialog
            open={confirmReset}
            title="恢复默认快捷键"
            message="确定要将所有命令快捷键重置为默认值吗？当前的前台截图目的地设置会保留。"
            confirmLabel="恢复默认"
            danger
            busy={busy}
            onCancel={() => setConfirmReset(false)}
            onConfirm={() => {
              setConfirmReset(false)
              void save(true)
            }}
          />
        </>
      ) : error ? (
        <div className="settings-load-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            disabled={loading}
            onClick={() => setRevision(v => v + 1)}
          >
            重试
          </button>
        </div>
      ) : (
        <div className="memory-loading" role="status" aria-label="正在读取快捷键">
          <span />
          <span />
        </div>
      )}
      {value && error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-feedback" role="status">{notice}</p> : null}
    </div>
  )
}

export function ChatWindowControls({threadId}: {threadId: string | null}) {
  const [pinned, setPinned] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void window.workbenchDesktop?.windowState?.()
      .then(value => setPinned(value.alwaysOnTop))
      .catch(() => {})
  }, [])
  if (!window.workbenchDesktop?.openChatWindow) return null
  return (
    <div className="settings-row-group" style={{marginBottom: 14}}>
      <SettingsRow label="窗口操作" description="将当前聊天弹出为独立窗口或置顶显示">
        <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            title="在独立窗口打开当前聊天"
            disabled={!threadId}
            onClick={() =>
              void window.workbenchDesktop!.openChatWindow!({threadId: threadId!, mode: 'chat'}).catch(err =>
                setError(formatError(err, '无法打开独立聊天窗口')),
              )
            }
          >
            独立窗口
          </button>
          <button
            type="button"
            className={`settings-button settings-button--toolbar${pinned ? ' settings-button--primary' : ''}`}
            aria-pressed={pinned}
            onClick={() =>
              void window.workbenchDesktop!.windowState!({alwaysOnTop: !pinned})
                .then(value => setPinned(value.alwaysOnTop))
                .catch(err => setError(formatError(err, '无法切换窗口置顶状态')))
            }
          >
            {pinned ? '取消置顶' : '窗口置顶'}
          </button>
        </div>
      </SettingsRow>
      {error ? (
        <p className="settings-error" role="alert" style={{padding: '0 16px 12px', margin: 0}}>
          {error}
        </p>
      ) : null}
    </div>
  )
}
