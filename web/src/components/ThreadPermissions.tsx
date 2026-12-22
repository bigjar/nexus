import { useEffect, useState } from 'react'
import { formatError } from '../lib/errors'
import {
  isGlobalEventsConnected,
  subscribeSharedGlobalEvents,
} from '../lib/global-events'
import { SettingsRow } from './LocalMemory'

type Grant = {
  scope: 'turn' | 'session'
  paths: { path: string; access: 'read' | 'write' }[]
  network: boolean
}

export function ThreadPermissions({ threadId }: { threadId: string | null }) {
  const [grants, setGrants] = useState<Grant[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    setGrants([])
    setError('')
    if (!threadId) return
    const refresh = async () => {
      try {
        const response = await fetch(`/api/threads/${encodeURIComponent(threadId)}/permissions`)
        const value = await response.json()
        if (!response.ok) throw Error(value.detail || '无法读取权限')
        if (active) {
          setGrants(value.grants || [])
          setError('')
        }
      } catch (e) {
        if (active) setError(formatError(e, '无法读取额外权限'))
      }
    }
    void refresh()
    const unsubscribe = subscribeSharedGlobalEvents({
      onEvent(event) {
        if (
          event.kind === 'attention_changed' ||
          event.kind === 'runs_changed' ||
          event.kind === 'resync_required'
        ) {
          void refresh()
        }
      },
    })
    const timer = window.setInterval(() => {
      if (!isGlobalEventsConnected()) void refresh()
    }, 10_000)
    return () => {
      active = false
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [threadId])

  if (!threadId || (!grants.length && !error)) return null

  return (
    <div className="thread-permissions settings-row-group" style={{ marginBottom: 14 }}>
      {grants.map((grant, index) => (
        <SettingsRow
          key={index}
          label={grant.scope === 'session' ? '临时授权（本聊天有效）' : '临时授权（本轮有效）'}
          description={[
            ...grant.paths.map((item) => `${item.access === 'write' ? '读写' : '只读'} ${item.path}`),
            ...(grant.network ? ['允许网络访问'] : []),
          ].join(' · ')}
        />
      ))}
      {grants.length > 0 ? (
        <SettingsRow label="撤销临时授权" description="重启应用后自动失效，也可在此立即撤销">
          <button
            type="button"
            className="settings-button settings-button--danger settings-button--toolbar"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              setError('')
              try {
                const response = await fetch(
                  `/api/threads/${encodeURIComponent(threadId)}/permissions`,
                  { method: 'DELETE' },
                )
                const value = await response.json()
                if (!response.ok) throw Error(value.detail || '撤销失败')
                setGrants(value.grants || [])
              } catch (e) {
                setError(formatError(e, '撤销失败'))
              } finally {
                setBusy(false)
              }
            }}
          >
            撤销权限
          </button>
        </SettingsRow>
      ) : null}
      {error ? (
        <p className="settings-error" role="alert" style={{ padding: '0 16px 12px', margin: 0 }}>
          {error}
        </p>
      ) : null}
    </div>
  )
}
