import { useEffect, useState } from 'react'
import { formatError } from '../lib/errors'
import {
  isGlobalEventsConnected,
  subscribeSharedGlobalEvents,
} from '../lib/global-events'

type Run = { id: string; status: string; result: string | null; usage: string }

function parseUsage(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, number>)
      : {}
  } catch {
    return {}
  }
}

const labels: Record<string, string> = {
  running: '进行中',
  waiting: '等待输入',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消',
  paused: '已暂停',
  needs_attention: '待处理',
}

export function RunHistory({
  threadId,
  running,
  onFollow,
  onInspect,
  embedded = false,
  visible = true,
}: {
  threadId: string | null
  running: boolean
  onFollow: (id: string, resume: boolean) => void
  onInspect: (id: string) => void
  embedded?: boolean
  visible?: boolean
}) {
  const [runs, setRuns] = useState<Run[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    if (!threadId) {
      setRuns([])
      return
    }
    if (!visible) return
    const controller = new AbortController()
    const load = async () => {
      try {
        const response = await fetch(`/api/runs?thread_id=${encodeURIComponent(threadId)}`, {
          signal: controller.signal,
        })
        if (!response.ok) throw new Error('无法读取运行状态')
        const data = await response.json()
        setRuns(data.runs)
        setError('')
      } catch (e) {
        if (!controller.signal.aborted) setError(formatError(e, '无法读取运行状态'))
      }
    }
    void load()
    const unsubscribe = subscribeSharedGlobalEvents({
      onEvent(event) {
        if (
          event.kind === 'runs_changed' ||
          event.kind === 'threads_changed' ||
          event.kind === 'resync_required'
        ) {
          void load()
        }
      },
    })
    const timer = window.setInterval(() => {
      if (!isGlobalEventsConnected()) void load()
    }, 10_000)
    return () => {
      controller.abort()
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [threadId, visible])

  if (!threadId || (!runs.length && !error)) {
    return embedded ? (
      <p className="surface-empty">暂无运行记录。发送任务后可在这里查看历史记录。</p>
    ) : null
  }

  return (
    <div className="run-history settings-sections" style={{ gap: 12 }}>
      {error ? (
        <p className="settings-error" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      ) : null}
      <div className="settings-row-group">
        {runs.map((run) => {
          const active = ['running', 'waiting'].includes(run.status)
          const usage = parseUsage(run.usage)
          const badgeClass =
            run.status === 'completed'
              ? 'settings-badge settings-badge--ok'
              : active
                ? 'settings-badge settings-badge--accent'
                : 'settings-badge'
          return (
            <div key={run.id} className="settings-row run-history-row">
              <div className="settings-row-label">
                <div>
                  <span className={badgeClass}>{labels[run.status] ?? run.status}</span>
                  <span style={{ fontFamily: 'var(--code-font, ui-monospace)', fontSize: 12 }}>
                    #{run.id.slice(-8)}
                  </span>
                </div>
                <small>{usage.model_calls ?? 0} 次模型调用</small>
              </div>
              <div className="settings-row-control" style={{ minWidth: 'auto' }}>
                <button
                  type="button"
                  className="settings-button settings-button--toolbar"
                  disabled={running}
                  onClick={() => onInspect(run.id)}
                >
                  查看记录
                </button>
                {run.status !== 'completed' ? (
                  <button
                    type="button"
                    className="settings-button settings-button--primary settings-button--toolbar"
                    disabled={running}
                    onClick={() => onFollow(run.id, !active)}
                  >
                    {active ? '接入运行' : '继续任务'}
                  </button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
