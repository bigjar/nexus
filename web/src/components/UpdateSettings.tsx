import {useEffect, useRef, useState} from 'react'
import {formatError} from '../lib/errors'
import {SettingsRow} from './LocalMemory'

type State = {phase: string; available: boolean; feed?: string; name?: string; message?: string}

export function UpdateSettings({visible = true}: {visible?: boolean}) {
  const api = window.workbenchDesktop?.updates
  const [state, setState] = useState<State>()
  const [feed, setFeed] = useState('')
  const feedDirtyRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (!api || !visible) return
    let live = true
    const poll = () => {
      if (document.hidden) return
      void api()
        .then(v => {
          if (!live) return
          setState(v)
          if (!feedDirtyRef.current) setFeed(v.feed || '')
        })
        .catch(e => {
          if (live) setError(formatError(e, '无法读取应用更新状态'))
        })
    }
    poll()
    const t = setInterval(poll, 3000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      live = false
      clearInterval(t)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [api, visible])

  if (!api) return null

  async function act(action: string) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await api!({action, ...(action === 'configure' ? {feed} : {})})
      setState(next)
      if (action === 'configure') {
        feedDirtyRef.current = false
        setFeed(next.feed || '')
        setNotice('更新源已保存')
      }
    } catch (e) {
      setError(formatError(e, '更新操作失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="settings-section">
      <header className="settings-section-header">
        <div>
          <h2>应用更新</h2>
          <p>
            {state?.available
              ? '自动下载并校验已签名安装包'
              : '当前为本地构建版本；正式 Developer ID 签名版本支持自动检查更新'}
          </p>
        </div>
        {state?.phase ? <span className="settings-badge">{state.message || state.phase}</span> : null}
      </header>

      <div className="settings-row-group">
        <SettingsRow label="HTTPS 更新源" description="指向 releases.json 的 HTTPS 地址">
          <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
            <input
              className="settings-input settings-input--mono"
              aria-label="应用更新源"
              disabled={busy}
              value={feed}
              onChange={e => {
                feedDirtyRef.current = true
                setFeed(e.target.value)
                setNotice('')
              }}
              placeholder="https://updates.example/releases.json"
            />
            <button
              type="button"
              className="settings-button settings-button--toolbar"
              disabled={busy}
              onClick={() => void act('configure')}
            >
              保存
            </button>
          </div>
        </SettingsRow>
        <SettingsRow label="检查更新" description="检查并下载可用的已签名版本">
          <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
            <button
              type="button"
              className="settings-button settings-button--toolbar"
              disabled={busy || !state?.available || !state.feed || ['checking', 'downloading'].includes(state.phase)}
              onClick={() => void act('check')}
            >
              检查更新
            </button>
            {state?.phase === 'ready' ? (
              <button
                type="button"
                className="settings-button settings-button--primary settings-button--toolbar"
                disabled={busy}
                onClick={() => void act('install')}
              >
                重启安装 {state.name}
              </button>
            ) : null}
          </div>
        </SettingsRow>
      </div>
      {notice ? <p className="settings-feedback" role="status">{notice}</p> : null}
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
    </section>
  )
}
