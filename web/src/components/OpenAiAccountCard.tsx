import { useCallback, useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Check, ExternalLink, KeyRound, LogIn, LogOut, RefreshCw, Terminal, X } from 'lucide-react'
import { formatError } from '../lib/errors'
import type { OpenAiAuthSource } from '../types'
import { ConfirmDialog } from './InteractionSurface'

export interface OpenAiSourceStatus {
  available?: boolean
  signed_in: boolean
  auth_mode?: string | null
  email?: string | null
  plan_type?: string | null
  account_id_hint?: string | null
  home?: string | null
  error?: string | null
}

export interface PendingLoginState {
  login_id: string
  mode: 'browser' | 'device_code'
  status: 'pending' | 'failed'
  auth_url?: string | null
  verification_url?: string | null
  user_code?: string | null
  error?: string | null
}

export interface OpenAiAuthStatusResponse {
  workbench_isolated: OpenAiSourceStatus
  codex_cli_shared: OpenAiSourceStatus
  pending_login: PendingLoginState | null
}

interface RateLimitWindow {
  used_percent?: number
  limit_window_seconds?: number
  reset_at?: number
}

interface RateLimitSnapshot {
  available: boolean
  plan_type?: string | null
  rate_limit?: {
    primary_window?: RateLimitWindow | null
    secondary_window?: RateLimitWindow | null
  } | null
}

interface OpenAiAccountCardProps {
  source: OpenAiAuthSource
  disabled?: boolean
  onSourceChange: (source: OpenAiAuthSource) => void
  onSignedInChange?: (signedIn: boolean) => void
}

function formatPlan(plan?: string | null): string {
  if (!plan) return ''
  return plan.toUpperCase()
}

export function OpenAiAccountCard({
  source,
  disabled = false,
  onSourceChange,
  onSignedInChange,
}: OpenAiAccountCardProps) {
  const [status, setStatus] = useState<OpenAiAuthStatusResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [error, setError] = useState('')
  const [copiedCode, setCopiedCode] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [rateLimits, setRateLimits] = useState<RateLimitSnapshot | null>(null)

  const refreshStatus = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const response = await fetch('/api/openai-auth/status', { cache: 'no-store' })
      if (!response.ok) throw new Error('无法读取 OpenAI 登录状态')
      const data = (await response.json()) as OpenAiAuthStatusResponse
      setStatus(data)
      setError('')
    } catch (caught) {
      if (!silent) setError(formatError(caught, '读取 OpenAI 登录状态失败'))
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const activeInfo =
    source === 'codex_cli_shared' ? status?.codex_cli_shared : status?.workbench_isolated
  const isSignedIn = activeInfo?.signed_in === true

  useEffect(() => {
    onSignedInChange?.(isSignedIn)
  }, [isSignedIn, onSignedInChange])

  // Poll while a browser/device-code login is pending so completion reflects immediately.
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

  // Load rate limits when signed in via ChatGPT OAuth.
  useEffect(() => {
    if (!isSignedIn || activeInfo?.auth_mode !== 'chatgpt') {
      setRateLimits(null)
      return
    }
    const controller = new AbortController()
    fetch(`/api/openai-auth/rate-limits?source=${encodeURIComponent(source)}`, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!controller.signal.aborted && data?.available) {
          setRateLimits(data as RateLimitSnapshot)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [isSignedIn, activeInfo?.auth_mode, source])

  const startLogin = async (mode: 'browser' | 'device_code') => {
    if (actionBusy || disabled) return
    setActionBusy(true)
    setError('')
    try {
      const response = await fetch('/api/openai-auth/login/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.detail || '启动 OpenAI 登录失败')
      if (mode === 'browser' && typeof data.auth_url === 'string' && data.auth_url) {
        window.open(data.auth_url, '_blank', 'noopener,noreferrer')
      }
      await refreshStatus()
    } catch (caught) {
      setError(formatError(caught, '启动 OpenAI 登录失败'))
    } finally {
      setActionBusy(false)
    }
  }

  const cancelLogin = async () => {
    if (actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      const response = await fetch('/api/openai-auth/login/cancel', { method: 'POST' })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.detail || '取消 OpenAI 登录失败')
      }
      await refreshStatus()
    } catch (caught) {
      setError(formatError(caught, '取消 OpenAI 登录失败'))
    } finally {
      setActionBusy(false)
    }
  }

  const logoutIsolated = async () => {
    if (actionBusy || disabled) return
    setActionBusy(true)
    setError('')
    try {
      const response = await fetch('/api/openai-auth/logout', { method: 'POST' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.detail || '退出登录失败')
      if (data.status) setStatus(data.status as OpenAiAuthStatusResponse)
      else await refreshStatus()
    } catch (caught) {
      setError(formatError(caught, '退出登录失败'))
    } finally {
      setActionBusy(false)
    }
  }

  const copyCode = async (code: string) => {
    setError('')
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持自动复制，请手动选择复制')
      await navigator.clipboard.writeText(code)
      setCopiedCode(true)
      window.setTimeout(() => setCopiedCode(false), 1800)
    } catch (caught) {
      setError(formatError(caught, '复制设备码失败，请手动复制'))
    }
  }

  const handleSourceKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const options: OpenAiAuthSource[] = ['workbench_isolated', 'codex_cli_shared']
    const index = options.indexOf(source)
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : (index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1) + options.length) %
            options.length
    onSourceChange(options[nextIndex])
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    radios[nextIndex]?.focus()
  }

  const iso = status?.workbench_isolated
  const cli = status?.codex_cli_shared
  const pending = status?.pending_login

  return (
    <div className="openai-auth-panel">
      <div
        className="openai-source-grid"
        role="radiogroup"
        aria-label="OpenAI 凭据来源"
        onKeyDown={handleSourceKeyDown}
      >
        <button
          type="button"
          role="radio"
          aria-checked={source === 'workbench_isolated'}
          tabIndex={source === 'workbench_isolated' ? 0 : -1}
          className={`openai-source-card${source === 'workbench_isolated' ? ' active' : ''}`}
          disabled={disabled}
          onClick={() => onSourceChange('workbench_isolated')}
        >
          <div className="openai-source-head">
            <span className="openai-source-title">
              <KeyRound size={14} />
              Workbench 独立登录
            </span>
            <span
              className={`model-badge${iso?.signed_in ? ' model-badge--ok' : ''}`}
            >
              {iso?.signed_in ? '已登录' : '未登录'}
            </span>
          </div>
          <p className="openai-source-desc">
            独立保存 OAuth 会话，与本机命令行 Codex CLI 完全隔离、互不顶号。
          </p>
          {iso?.signed_in ? (
            <div className="openai-source-meta">
              <span>{iso.email || 'OpenAI 账号'}</span>
              {iso.plan_type ? (
                <span className="model-badge model-badge--primary">{formatPlan(iso.plan_type)}</span>
              ) : null}
            </div>
          ) : null}
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={source === 'codex_cli_shared'}
          tabIndex={source === 'codex_cli_shared' ? 0 : -1}
          className={`openai-source-card${source === 'codex_cli_shared' ? ' active' : ''}`}
          disabled={disabled}
          onClick={() => onSourceChange('codex_cli_shared')}
        >
          <div className="openai-source-head">
            <span className="openai-source-title">
              <Terminal size={14} />
              复用本机 Codex CLI
            </span>
            <span
              className={`model-badge${cli?.signed_in ? ' model-badge--ok' : ''}`}
            >
              {cli?.signed_in ? '已检测到' : '未登录'}
            </span>
          </div>
          <p className="openai-source-desc">
            直接只读引用本机 <code>~/.codex</code> 登录态并单点刷新，退出不会清除本机 CLI。
          </p>
          {cli?.signed_in ? (
            <div className="openai-source-meta">
              <span>{cli.email || (cli.auth_mode === 'api_key' ? 'CLI API Key' : 'OpenAI 账号')}</span>
              {cli.plan_type ? (
                <span className="model-badge model-badge--primary">{formatPlan(cli.plan_type)}</span>
              ) : null}
            </div>
          ) : null}
        </button>
      </div>

      {source === 'workbench_isolated' ? (
        <div className="openai-auth-actions-box">
          {pending && pending.status === 'pending' ? (
            <div className="openai-pending-box" role="status">
              <div className="openai-pending-head">
                <strong>
                  {pending.mode === 'device_code' ? '等待输入设备码完成授权…' : '等待浏览器完成 OpenAI 登录…'}
                </strong>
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
              {pending.auth_url ? (
                <div className="openai-pending-row">
                  <button
                    type="button"
                    className="model-btn"
                    onClick={() =>
                      window.open(pending.auth_url!, '_blank', 'noopener,noreferrer')
                    }
                  >
                    <ExternalLink size={12} />
                    打开 OpenAI 登录页
                  </button>
                </div>
              ) : null}
              {pending.verification_url && pending.user_code ? (
                <div className="openai-device-code">
                  <div>
                    <small>一次性设备码：</small>
                    <code className="openai-code-pill">{pending.user_code}</code>
                  </div>
                  <div className="openai-pending-row">
                    <button
                      type="button"
                      className="model-btn"
                      onClick={() => void copyCode(pending.user_code || '')}
                    >
                      {copiedCode ? <Check size={12} /> : null}
                      {copiedCode ? '已复制设备码' : '复制设备码'}
                    </button>
                    <button
                      type="button"
                      className="model-btn"
                      onClick={() =>
                        window.open(pending.verification_url!, '_blank', 'noopener,noreferrer')
                      }
                    >
                      <ExternalLink size={12} />
                      打开验证页
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="model-action-bar">
              {!iso?.signed_in ? (
                <>
                  <button
                    type="button"
                    className="model-btn model-btn--primary"
                    disabled={disabled || actionBusy}
                    onClick={() => void startLogin('browser')}
                  >
                    <LogIn size={13} />
                    在浏览器中登录 OpenAI
                  </button>
                  <button
                    type="button"
                    className="model-btn"
                    disabled={disabled || actionBusy}
                    onClick={() => void startLogin('device_code')}
                  >
                    设备码登录
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="model-btn"
                    disabled={disabled || actionBusy}
                    onClick={() => void startLogin('browser')}
                  >
                    <LogIn size={13} />
                    重新登录 / 切换账号
                  </button>
                  <button
                    type="button"
                    className="model-btn model-btn--danger"
                    disabled={disabled || actionBusy}
                    onClick={() => setConfirmLogout(true)}
                  >
                    <LogOut size={13} />
                    退出独立账号
                  </button>
                </>
              )}
              <button
                type="button"
                className="model-btn"
                disabled={loading}
                onClick={() => void refreshStatus()}
              >
                <RefreshCw size={12} />
                刷新状态
              </button>
            </div>
          )}
          {pending?.status === 'failed' && pending.error ? (
            <p className="error-box" role="alert">
              {pending.error}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="openai-auth-actions-box">
          <div className="openai-cli-info">
            <span>
              检测目录：<code>{cli?.home || '~/.codex'}</code>
            </span>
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
          {!cli?.signed_in ? (
            <p className="model-card-hint">
              当前未检测到本机 Codex CLI 登录态。请在终端运行 <code>codex login</code> 后点击「重新检测」，或切换到左侧「Workbench 独立登录」。
            </p>
          ) : null}
        </div>
      )}

      {rateLimits?.available && rateLimits.rate_limit ? (
        <div className="openai-rate-limits" aria-label="订阅额度概览">
          {rateLimits.rate_limit.primary_window ? (
            <div className="openai-rate-row">
              <span>短周期额度已用</span>
              <strong>{Math.round(rateLimits.rate_limit.primary_window.used_percent ?? 0)}%</strong>
            </div>
          ) : null}
          {rateLimits.rate_limit.secondary_window ? (
            <div className="openai-rate-row">
              <span>周周期额度已用</span>
              <strong>{Math.round(rateLimits.rate_limit.secondary_window.used_percent ?? 0)}%</strong>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p className="error-box" role="alert">
          {error}
        </p>
      ) : null}

      <ConfirmDialog
        open={confirmLogout}
        title="退出 OpenAI 独立账号"
        message="确认退出 Workbench 独立保存的 OpenAI 登录会话？这不会影响本机 Codex CLI 的登录状态。"
        confirmLabel="退出登录"
        danger
        busy={actionBusy}
        onCancel={() => setConfirmLogout(false)}
        onConfirm={() => {
          setConfirmLogout(false)
          void logoutIsolated()
        }}
      />
    </div>
  )
}
