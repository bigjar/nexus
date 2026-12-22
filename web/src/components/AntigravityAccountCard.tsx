import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, LogIn, RefreshCw, Terminal, X } from 'lucide-react'
import { formatError } from '../lib/errors'

export interface AntigravityPendingLogin {
  login_id: string
  status: string
  error?: string | null
}

export interface AntigravityStatusResponse {
  installed: boolean
  binary_path?: string | null
  version?: string | null
  acp_supported: boolean
  signed_in: boolean
  account?: string | null
  install_command: string
  error?: string | null
  pending_login?: AntigravityPendingLogin | null
}

interface AntigravityUsageBucket {
  id?: string
  name?: string
  window?: string
  remaining_fraction?: number
}

interface AntigravityUsageGroup {
  name?: string
  buckets?: AntigravityUsageBucket[]
}

interface AntigravityUsageSnapshot {
  available: boolean
  data?: {
    plan?: string
    remaining_percent?: number
    used_percent?: number
    command?: {
      data?: {
        groups?: AntigravityUsageGroup[]
      }
    }
  } | null
  text?: string | null
  error?: string | null
}

interface AntigravityAccountCardProps {
  disabled?: boolean
  onReadyChange?: (ready: boolean) => void
}

function summarizeUsage(snapshot: AntigravityUsageSnapshot | null): Array<{ label: string; value: string }> {
  if (!snapshot?.available) return []
  if (snapshot.text) {
    return [{ label: '额度信息', value: snapshot.text.split('\n')[0] || snapshot.text }]
  }
  const data = snapshot.data
  if (!data || typeof data !== 'object') return []
  const rows: Array<{ label: string; value: string }> = []
  const groups = data.command?.data?.groups
  if (Array.isArray(groups) && groups.length > 0) {
    for (const group of groups) {
      const groupName = group.name || '模型额度'
      for (const bucket of group.buckets || []) {
        if (typeof bucket.remaining_fraction !== 'number') continue
        const windowLabel =
          bucket.window === '5h'
            ? '5小时剩余'
            : bucket.window === 'weekly'
              ? '周剩余'
              : bucket.name || '剩余'
        rows.push({
          label: `${groupName} · ${windowLabel}`,
          value: `${Math.round(bucket.remaining_fraction * 100)}%`,
        })
      }
    }
    if (rows.length > 0) return rows
  }
  if (typeof data.plan === 'string' && data.plan) {
    rows.push({ label: '当前套餐', value: data.plan.toUpperCase() })
  }
  if (typeof data.remaining_percent === 'number') {
    rows.push({ label: '剩余额度', value: `${Math.round(data.remaining_percent)}%` })
  }
  if (typeof data.used_percent === 'number') {
    rows.push({ label: '已用额度', value: `${Math.round(data.used_percent)}%` })
  }
  return rows
}

export function AntigravityAccountCard({
  disabled = false,
  onReadyChange,
}: AntigravityAccountCardProps) {
  const [status, setStatus] = useState<AntigravityStatusResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [error, setError] = useState('')
  const [copiedCmd, setCopiedCmd] = useState(false)
  const [usage, setUsage] = useState<AntigravityUsageSnapshot | null>(null)

  const refreshStatus = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const response = await fetch('/api/antigravity/status', { cache: 'no-store' })
      if (!response.ok) throw new Error('无法读取 Antigravity CLI 状态')
      const data = (await response.json()) as AntigravityStatusResponse
      setStatus(data)
      setError('')
    } catch (caught) {
      if (!silent) setError(formatError(caught, '读取 Antigravity 状态失败'))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const isReady = Boolean(status?.installed && status?.acp_supported && status?.signed_in)
  useEffect(() => {
    onReadyChange?.(isReady)
  }, [isReady, onReadyChange])

  const isPending = status?.pending_login?.status === 'pending'
  useEffect(() => {
    if (!isPending) return
    const poll = () => {
      if (document.hidden) return
      void refreshStatus(true)
    }
    const timer = window.setInterval(poll, 2000)
    document.addEventListener('visibilitychange', poll)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [isPending, refreshStatus])

  useEffect(() => {
    if (!isReady) {
      setUsage(null)
      return
    }
    const controller = new AbortController()
    fetch('/api/antigravity/usage', { signal: controller.signal, cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted && data) {
          setUsage(data as AntigravityUsageSnapshot)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [isReady])

  const startLogin = async () => {
    if (actionBusy || disabled) return
    setActionBusy(true)
    setError('')
    try {
      const response = await fetch('/api/antigravity/login/start', { method: 'POST' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.detail || '启动 Antigravity 登录失败')
      await refreshStatus()
    } catch (caught) {
      setError(formatError(caught, '启动 Antigravity 登录失败'))
    } finally {
      setActionBusy(false)
    }
  }

  const cancelLogin = async () => {
    if (actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      const response = await fetch('/api/antigravity/login/cancel', { method: 'POST' })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.detail || '取消 Antigravity 登录失败')
      }
      await refreshStatus()
    } catch (caught) {
      setError(formatError(caught, '取消 Antigravity 登录失败'))
    } finally {
      setActionBusy(false)
    }
  }

  const copyInstallCommand = async (cmd: string) => {
    setError('')
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持自动复制，请手动选择复制')
      await navigator.clipboard.writeText(cmd)
      setCopiedCmd(true)
      window.setTimeout(() => setCopiedCmd(false), 1800)
    } catch (caught) {
      setError(formatError(caught, '复制安装命令失败，请手动复制'))
    }
  }

  const usageRows = summarizeUsage(usage)

  return (
    <div className="openai-auth-panel">
      <div className="openai-source-card active">
        <div className="openai-source-head">
          <span className="openai-source-title">
            <Terminal size={14} />
            本机 Antigravity CLI（ACP）
          </span>
          <span className={`model-badge${isReady ? ' model-badge--ok' : ''}`}>
            {!status
              ? '检测中…'
              : !status.installed
                ? '未安装 agy'
                : !status.acp_supported
                  ? '版本过旧'
                  : status.signed_in
                    ? '已就绪'
                    : '未登录'}
          </span>
        </div>
        <p className="openai-source-desc">
          通过 <code>agy acp --process-per-session</code> 复用本机 Antigravity 客户端登录态与订阅额度，无需 Gemini API Key。
        </p>
        {status?.installed ? (
          <div className="openai-source-meta">
            <span>{status.account || status.binary_path || 'agy'}</span>
            {status.version ? <span className="model-badge">v{status.version}</span> : null}
          </div>
        ) : null}
      </div>

      <div className="openai-auth-actions-box">
        {!status?.installed ? (
          <div className="openai-device-code">
            <p className="model-card-hint">
              当前未检测到本机 <code>agy</code> CLI。在终端运行以下安装命令后点击「重新检测」即可复用本机 Antigravity 客户端登录态：
            </p>
            <div>
              <code className="openai-code-pill">
                {status?.install_command || 'curl -fsSL https://antigravity.google/cli/install.sh | bash'}
              </code>
            </div>
            <div className="openai-pending-row">
              <button
                type="button"
                className="model-btn"
                onClick={() =>
                  void copyInstallCommand(
                    status?.install_command ||
                      'curl -fsSL https://antigravity.google/cli/install.sh | bash',
                  )
                }
              >
                {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
                {copiedCmd ? '已复制安装命令' : '复制安装命令'}
              </button>
              <button
                type="button"
                className="model-btn"
                disabled={loading}
                onClick={() => void refreshStatus()}
              >
                <RefreshCw size={12} />
                重新检测
              </button>
            </div>
          </div>
        ) : isPending ? (
          <div className="openai-pending-box" role="status">
            <div className="openai-pending-head">
              <strong>等待浏览器完成 Antigravity 登录…</strong>
              <button
                type="button"
                className="model-btn"
                disabled={actionBusy}
                onClick={() => void cancelLogin()}
              >
                <X size={12} />
                取消登录
              </button>
            </div>
          </div>
        ) : (
          <div className="model-action-bar">
            {!status.signed_in ? (
              <button
                type="button"
                className="model-btn model-btn--primary"
                disabled={disabled || actionBusy}
                onClick={() => void startLogin()}
              >
                <LogIn size={13} />
                在浏览器中登录 Antigravity
              </button>
            ) : null}
            <button
              type="button"
              className="model-btn"
              disabled={loading}
              onClick={() => void refreshStatus()}
            >
              <RefreshCw size={12} />
              重新检测
            </button>
          </div>
        )}
      </div>

      {usageRows.length > 0 ? (
        <div className="openai-rate-limits" aria-label="Antigravity 额度概览">
          {usageRows.map((row) => (
            <div key={row.label} className="openai-rate-row">
              <span>{row.label}</span>
              <strong>{row.value}</strong>
            </div>
          ))}
        </div>
      ) : null}

      {status?.error ? (
        <p className="error-box" role="alert">
          {status.error}
        </p>
      ) : null}

      {error ? (
        <p className="error-box" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
