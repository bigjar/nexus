import { useEffect, useState } from 'react'
import { formatError } from '../lib/errors'
import { SettingsRow } from './LocalMemory'
import './SessionWorkflows.css'

type Action = 'fork' | 'revert'
type Isolation = 'shared' | 'worktree'
type State = {
  checkpoints: { run_id: string; prompt: string; created_at: string }[]
  lock: { status: string } | null
}
type Preview = { digest: string }
type Props = {
  threadId: string
  isolation: Isolation
  disabled: boolean
  onBusy: (value: boolean) => void
  onChanged: (id: string) => Promise<void>
  onCompact: () => Promise<void>
  embedded?: boolean
}

async function api<T>(id: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(
    `/api/threads/${encodeURIComponent(id)}/workflow${path}`,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
  )
  const value = await response.json()
  if (!response.ok) throw Error(value.detail || '会话操作失败')
  return value
}

export function SessionWorkflows({
  threadId,
  isolation,
  disabled,
  onBusy,
  onChanged,
  onCompact,
}: Props) {
  const [state, setState] = useState<State | null>(null)
  const [action, setAction] = useState<Action>('fork')
  const [target, setTarget] = useState<Isolation>(isolation)
  const [before, setBefore] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    void api<State>(threadId, '')
      .then((next) => {
        if (live) setState(next)
      })
      .catch((e) => {
        if (live) setError(formatError(e, '无法加载会话状态'))
      })
    return () => {
      live = false
    }
  }, [threadId])

  const locked = !!state?.lock && state.lock.status !== 'completed'

  const execute = async () => {
    if (busy || disabled || locked) return
    if (action === 'revert' && !before) return
    setBusy(true)
    onBusy(true)
    setError('')
    try {
      const request = {
        action,
        isolation: action === 'revert' ? isolation : target,
        before_run_id: before || null,
      }
      const preview = await api<Preview>(threadId, '/preview', { request })
      const result = await api<{ thread_id: string }>(threadId, '', {
        request,
        operation_id: crypto.randomUUID(),
        digest: preview.digest,
        reviewed: true,
      })
      await onChanged(result.thread_id)
    } catch (e) {
      setError(formatError(e, '会话操作失败'))
    } finally {
      setBusy(false)
      onBusy(false)
    }
  }

  return (
    <div className="session-workflows settings-sections" style={{ gap: 16 }}>
      <div className="settings-row-group">
        <SettingsRow
          label="压缩上下文"
          description="总结当前长对话以节省上下文空间，保留原始记录"
        >
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            disabled={busy || disabled || locked}
            onClick={() => void onCompact()}
          >
            压缩上下文
          </button>
        </SettingsRow>
      </div>

      <div className="settings-row-group">
        <SettingsRow label="操作类型" description="创建分支保留原对话，或回退当前上下文">
          <select
            className="settings-select"
            style={{ width: 170 }}
            aria-label="会话开发操作"
            value={action}
            disabled={busy || disabled || locked}
            onChange={(event) => {
              setAction(event.target.value as Action)
              setBefore('')
              setError('')
            }}
          >
            <option value="fork">分叉为新聊天</option>
            <option value="revert">回退对话上下文</option>
          </select>
        </SettingsRow>

        <SettingsRow
          label="时间节点"
          description={action === 'revert' ? '回退到指定提问之前（不回退已修改的文件）' : '可选从哪一轮之前开始分支'}
        >
          <select
            className="settings-select"
            style={{ width: 210 }}
            aria-label="会话历史边界"
            value={before}
            disabled={busy || disabled || locked}
            onChange={(event) => {
              setBefore(event.target.value)
              setError('')
            }}
          >
            <option value="">{action === 'revert' ? '请选择回退节点' : '保留全部上下文'}</option>
            {state?.checkpoints.map((item) => (
              <option key={item.run_id} value={item.run_id}>
                「{item.prompt.slice(0, 24)}」之前
              </option>
            ))}
          </select>
        </SettingsRow>

        {action === 'fork' ? (
          <SettingsRow label="目标目录" description="选择分支在当前目录或独立 Git Worktree 运行">
            <select
              className="settings-select"
              style={{ width: 170 }}
              aria-label="会话目标目录"
              value={target}
              disabled={busy || disabled || locked}
              onChange={(event) => setTarget(event.target.value as Isolation)}
            >
              <option value="shared">当前项目目录</option>
              <option value="worktree">独立 Git 工作目录</option>
            </select>
          </SettingsRow>
        ) : null}

        <SettingsRow
          label={action === 'fork' ? '执行分叉' : '执行回退'}
          description="不影响项目已有文件"
        >
          <button
            type="button"
            className="settings-button settings-button--primary settings-button--toolbar"
            disabled={busy || disabled || locked || (action === 'revert' && !before)}
            onClick={() => void execute()}
          >
            {busy ? '处理中…' : action === 'fork' ? '创建分支' : '确认回退'}
          </button>
        </SettingsRow>
      </div>

      {error ? (
        <p className="settings-error" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      ) : null}
    </div>
  )
}
