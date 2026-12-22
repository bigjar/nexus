import {useEffect, useState} from 'react'
import {formatError} from '../lib/errors'
import {MemorySwitch, SettingsRow} from './LocalMemory'

type Preferences = {mode: 'never' | 'background' | 'always'; approvals: boolean; questions: boolean}

export function DesktopSettings() {
  const api = window.workbenchDesktop?.notifications
  const [value, setValue] = useState<Preferences | null>(null)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!api) return
    let live = true
    setLoading(true)
    setError('')
    void api()
      .then(v => {
        if (live) setValue(v)
      })
      .catch(e => {
        if (live) setError(formatError(e, '无法读取桌面通知设置'))
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [api, revision])

  if (!api) return null

  const save = async (patch: Partial<Preferences>) => {
    if (!value) return
    setBusy(true)
    setError('')
    try {
      setValue(await api({...value, ...patch}))
    } catch (e) {
      setError(formatError(e, '保存桌面通知设置失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="settings-section">
      <header className="settings-section-header">
        <div>
          <h2>桌面通知</h2>
          <p>仅展示聊天标题与状态，点击可直接回到对应对话</p>
        </div>
      </header>
      {value ? (
        <div className="settings-row-group">
          <SettingsRow label="提醒时机" description="决定何时发送系统桌面通知">
            <div className="settings-segmented" role="group" aria-label="桌面提醒时机">
              {(
                [
                  {value: 'never', label: '从不'},
                  {value: 'background', label: '后台时'},
                  {value: 'always', label: '始终'},
                ] as const
              ).map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={busy}
                  aria-pressed={value.mode === opt.value}
                  className={value.mode === opt.value ? 'selected' : ''}
                  onClick={() => void save({mode: opt.value})}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </SettingsRow>
          <SettingsRow label="工具审批提醒" description="当任务需要你批准文件写入或命令执行时提醒">
            <MemorySwitch
              label="工具审批提醒"
              checked={value.approvals}
              disabled={busy || value.mode === 'never'}
              onChange={approvals => void save({approvals})}
            />
          </SettingsRow>
          <SettingsRow label="用户提问提醒" description="当 AI 向你提出问题并等待回复时提醒">
            <MemorySwitch
              label="用户提问提醒"
              checked={value.questions}
              disabled={busy || value.mode === 'never'}
              onChange={questions => void save({questions})}
            />
          </SettingsRow>
        </div>
      ) : error ? (
        <div className="settings-load-error" role="alert">
          <span>无法读取桌面通知设置：{error}</span>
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
        <p className="settings-feedback">正在读取桌面通知设置…</p>
      )}
      {value && error ? <p className="settings-error" role="alert">{error}</p> : null}
    </section>
  )
}
