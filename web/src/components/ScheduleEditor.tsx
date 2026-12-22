import { ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { formatError } from '../lib/errors'
import type { ScheduledTask, Thread } from '../types'
import { DialogSurface } from './InteractionSurface'
import { MemorySwitch, SettingsRow } from './LocalMemory'

type Props = {
  task?: ScheduledTask
  threadId: string | null
  projectId: string
  threads: Thread[]
  busy: boolean
  onClose: () => void
  onSave: (body: Record<string, unknown>) => Promise<void>
}

function isoToLocalInput(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function localInputToIso(localValue: string): string {
  const date = new Date(localValue)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

export function ScheduleEditor({ task, threadId, projectId, threads, busy, onClose, onSave }: Props) {
  const key = `schedule-draft:${task?.id || projectId + ':' + (threadId || 'new')}`
  const initial = {
    ...(task ? {} : { request_id: crypto.randomUUID() }),
    name: task?.name || '',
    prompt: task?.prompt || '',
    kind: task?.kind || (threadId && !task ? 'heartbeat' : 'cron'),
    target_thread_id: task?.target_thread_id || threadId || '',
    workspace_id: task?.workspace_binding?.workspace_id || projectId,
    schedule_type: task?.schedule_type || 'cron',
    run_at: task?.run_at || new Date(Date.now() + 3600000).toISOString(),
    cron: task?.cron || '0 9 * * *',
    timezone: task?.timezone || 'Asia/Shanghai',
    permission_mode: task?.permission_mode || 'read-only',
    budget_seconds: task?.budget_seconds || 300,
    budget_tokens: task?.budget_tokens || 64000,
    notification_policy: task?.notification_policy || (task?.kind === 'cron' ? 'all' : 'changes'),
    stop_on_success: task?.stop_on_success || false,
    monitor_state_enabled: task?.monitor_state_enabled || false,
    enabled: task?.enabled ?? true,
    ...(task ? { revision: task.revision ?? 0 } : {}),
  }
  const [form, setForm] = useState(() => {
    try {
      return { ...initial, ...JSON.parse(localStorage.getItem(key) || '{}') }
    } catch {
      return initial
    }
  })
  const [error, setError] = useState('')
  const set = (field: string, value: unknown) =>
    setForm((prior: typeof initial) => {
      const next = { ...prior, [field]: value }
      localStorage.setItem(key, JSON.stringify(next))
      return next
    })
  const localRunAt = isoToLocalInput(form.run_at)

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    setError('')
    const name = String(form.name || '').trim()
    const prompt = String(form.prompt || '').trim()
    const cron = String(form.cron || '').trim()
    const timezone = String(form.timezone || '').trim()
    const runAt = String(form.run_at || '').trim()
    if (!name) {
      setError('请输入任务名称。')
      return
    }
    if (!prompt) {
      setError('请输入任务内容。')
      return
    }
    if (form.kind === 'heartbeat' && !form.target_thread_id) {
      setError('请选择目标聊天。')
      return
    }
    if (form.schedule_type === 'once') {
      if (!runAt || Number.isNaN(Date.parse(runAt))) {
        setError('请选择有效的执行时间。')
        return
      }
    } else if (!cron) {
      setError('请输入有效的 Cron 表达式。')
      return
    }
    if (!timezone) {
      setError('请输入有效的时区，例如 Asia/Shanghai。')
      return
    }
    const body = {
      ...form,
      name,
      prompt,
      cron,
      timezone,
      run_at: runAt,
      target_thread_id: form.kind === 'heartbeat' ? form.target_thread_id : null,
      permission_mode: form.kind === 'heartbeat' ? form.permission_mode : 'read-only',
    }
    void onSave(body)
      .then(() => {
        localStorage.removeItem(key)
        onClose()
      })
      .catch((e) => setError(formatError(e)))
  }

  return (
    <DialogSurface
      open
      title={task ? '编辑定时任务' : '创建定时任务'}
      busy={busy}
      onClose={onClose}
      className="schedule-editor-dialog"
    >
      <form
        className="schedule-editor-form"
        onSubmit={handleSubmit}
        style={{
          padding: '18px 22px 22px',
          overflowY: 'auto',
          flex: '1 1 auto',
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        <label className="settings-field">
          <span>任务名称</span>
          <input
            className="settings-input"
            aria-label="计划名称"
            placeholder="例如：每日代码变更摘要"
            value={form.name}
            required
            maxLength={200}
            onChange={(e) => set('name', e.target.value)}
          />
        </label>

        <label className="settings-field">
          <span>任务内容</span>
          <textarea
            className="settings-textarea"
            style={{ minHeight: 96 }}
            aria-label="计划内容"
            placeholder="描述希望定时自动执行的任务…"
            value={form.prompt}
            required
            rows={4}
            maxLength={24000}
            onChange={(e) => set('prompt', e.target.value)}
          />
        </label>

        <div className="settings-form-grid">
          <label className="settings-field">
            <span>频率</span>
            <select
              className="settings-select"
              aria-label="计划频率"
              value={form.schedule_type}
              onChange={(e) => set('schedule_type', e.target.value)}
            >
              <option value="cron">周期执行</option>
              <option value="once">执行一次</option>
            </select>
          </label>

          {form.schedule_type === 'once' ? (
            <label className="settings-field">
              <span>执行时间</span>
              <input
                className="settings-input"
                aria-label="选择本机日期时间"
                type="datetime-local"
                required
                value={localRunAt}
                onChange={(e) => {
                  const iso = localInputToIso(e.target.value)
                  if (iso) set('run_at', iso)
                }}
              />
            </label>
          ) : (
            <label className="settings-field">
              <span>Cron（分 时 日 月 周）</span>
              <input
                className="settings-input settings-input--mono"
                aria-label="计划 Cron"
                value={form.cron}
                required
                onChange={(e) => set('cron', e.target.value)}
              />
            </label>
          )}
        </div>

        <div className="settings-form-grid">
          <label className="settings-field">
            <span>执行位置</span>
            <select
              className="settings-select"
              aria-label="计划执行位置"
              value={form.kind}
              onChange={(e) => set('kind', e.target.value)}
            >
              <option value="cron">新建独立只读聊天</option>
              <option value="heartbeat">在指定聊天中续办</option>
            </select>
          </label>

          {form.kind === 'heartbeat' ? (
            <label className="settings-field">
              <span>目标聊天</span>
              <select
                className="settings-select"
                aria-label="计划目标聊天"
                required
                value={form.target_thread_id}
                onChange={(e) => {
                  set('target_thread_id', e.target.value)
                  const t = threads.find((item) => item.id === e.target.value)
                  if (t) set('workspace_id', t.workspace_id)
                }}
              >
                <option value="">选择聊天</option>
                {threads
                  .filter((t) => !t.archived)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
              </select>
            </label>
          ) : null}
        </div>

        <div className="settings-row-group">
          <SettingsRow label="启用定时任务" description="工作台运行时将按计划自动触发">
            <MemorySwitch
              label="启用计划"
              checked={Boolean(form.enabled)}
              onChange={(enabled) => set('enabled', enabled)}
            />
          </SettingsRow>
        </div>

        <details className="settings-disclosure">
          <summary>
            <div className="settings-disclosure-title">
              <span>高级选项</span>
              <small>时区、预算限制、通知策略与状态监控</small>
            </div>
            <ChevronDown size={15} className="settings-disclosure-chevron" />
          </summary>
          <div className="settings-disclosure-body">
            <div className="settings-form-grid">
              <label className="settings-field">
                <span>时区</span>
                <input
                  className="settings-input settings-input--mono"
                  aria-label="计划时区"
                  value={form.timezone}
                  required
                  onChange={(e) => set('timezone', e.target.value)}
                />
              </label>
              <label className="settings-field">
                <span>通知策略</span>
                <select
                  className="settings-select"
                  aria-label="计划通知策略"
                  value={form.notification_policy}
                  onChange={(e) => set('notification_policy', e.target.value)}
                >
                  <option value="changes">结果变化或异常时</option>
                  <option value="failed_runs_only">仅失败或需处理时</option>
                  <option value="all">每次执行结果</option>
                </select>
              </label>
              <label className="settings-field">
                <span>单次时长上限（秒）</span>
                <input
                  className="settings-input"
                  aria-label="计划时间预算"
                  type="number"
                  min={1}
                  max={86400}
                  value={form.budget_seconds}
                  onChange={(e) => set('budget_seconds', Number(e.target.value))}
                />
              </label>
              <label className="settings-field">
                <span>单次 Token 上限</span>
                <input
                  className="settings-input"
                  aria-label="计划 Token 预算"
                  type="number"
                  min={1000}
                  max={1000000}
                  value={form.budget_tokens}
                  onChange={(e) => set('budget_tokens', Number(e.target.value))}
                />
              </label>
              {form.kind === 'heartbeat' ? (
                <label className="settings-field settings-field--full">
                  <span>执行权限</span>
                  <select
                    className="settings-select"
                    aria-label="计划权限"
                    value={form.permission_mode}
                    onChange={(e) => set('permission_mode', e.target.value)}
                  >
                    <option value="read-only">只读</option>
                    <option value="workspace-write">工作区写入（写入仍需审批）</option>
                  </select>
                </label>
              ) : null}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--secondary)' }}>
              <input
                aria-label="结构化业务状态监控"
                type="checkbox"
                checked={form.monitor_state_enabled}
                onChange={(e) => set('monitor_state_enabled', e.target.checked)}
              />
              按结构化业务状态监控（目标达成后自动停止）
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--secondary)' }}>
              <input
                type="checkbox"
                checked={form.stop_on_success}
                disabled={form.monitor_state_enabled}
                onChange={(e) => set('stop_on_success', e.target.checked)}
              />
              成功执行一次后自动停止
            </label>
          </div>
        </details>

        {error ? (
          <p role="alert" className="settings-error" style={{ margin: 0 }}>
            {error}
          </p>
        ) : null}

        <footer className="surface-confirm-footer" style={{ paddingTop: 4 }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              localStorage.removeItem(key)
              onClose()
            }}
          >
            取消
          </button>
          <button className="surface-btn--primary" type="submit" disabled={busy}>
            {busy ? '保存中…' : '保存任务'}
          </button>
        </footer>
      </form>
    </DialogSurface>
  )
}
