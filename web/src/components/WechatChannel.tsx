import {useEffect, useMemo, useRef, useState} from 'react'
import {ChevronRight, MessageCircle, QrCode, RefreshCw, Send} from 'lucide-react'
import {formatError} from '../lib/errors'
import {buildQrSvg} from '../lib/qrcode'
import './WechatChannel.css'

function formatTimestamp(iso?: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

type Project = {id: string; name: string; path: string}

type LoginView = {
  session_id: string
  status:
    | 'wait'
    | 'scaned'
    | 'need_verifycode'
    | 'verify_code_blocked'
    | 'expired'
    | 'binded_redirect'
    | 'confirmed'
    | 'failed'
  qrcode_url: string
  message: string
  error?: string | null
  verify_code_rejected?: boolean
}

type WechatState = {
  connected: boolean
  account_id?: string
  owner_user_id?: string
  base_url: string
  enabled: boolean
  default_project_id?: string | null
  active_project_id?: string | null
  permission: 'read-only' | 'workspace-write'
  notify_on_complete: boolean
  allow_agent_send: boolean
  require_tool_approval: boolean
  has_context_token: boolean
  listener_state: 'stopped' | 'connecting' | 'connected' | 'session_expired' | 'error'
  error?: string | null
  last_inbound_at?: string | null
  last_outbound_at?: string | null
  active_thread_id?: string | null
  projects: Project[]
  login?: LoginView | null
  test_sent?: boolean
}

async function wechatApi(body?: object): Promise<WechatState> {
  const response = await fetch(
    '/api/wechat-channel',
    body
      ? {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify(body),
        }
      : undefined,
  )
  const value = await response.json()
  if (!response.ok) throw new Error(value.detail || '无法读取微信通道设置')
  return value
}

function listenerLabel(state: WechatState['listener_state'], enabled: boolean): string {
  if (!enabled) return '接收已暂停'
  switch (state) {
    case 'connected':
      return '在线轮询中'
    case 'connecting':
      return '连接中…'
    case 'session_expired':
      return '登录态已过期'
    case 'error':
      return '连接异常'
    default:
      return '未启动'
  }
}

function QrImage({url}: {url: string}) {
  const svg = useMemo(() => {
    if (!url || url.startsWith('data:image/')) return null
    try {
      return buildQrSvg(url)
    } catch {
      return null
    }
  }, [url])

  if (url.startsWith('data:image/')) {
    return <img src={url} alt="微信扫码绑定二维码" />
  }
  if (!svg) {
    return <small>无法渲染二维码，请使用下方备用链接</small>
  }
  return (
    <svg
      viewBox={`0 0 ${svg.viewBoxSize} ${svg.viewBoxSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="微信扫码绑定二维码"
    >
      <rect width={svg.viewBoxSize} height={svg.viewBoxSize} fill="#ffffff" />
      <path d={svg.path} fill="#111111" />
    </svg>
  )
}

export function WechatChannel() {
  const [view, setView] = useState<WechatState>()
  const [customBaseUrl, setCustomBaseUrl] = useState('')
  const [verifyCode, setVerifyCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const epoch = useRef(0)

  async function run(action?: string, fields?: object, successNotice?: string) {
    const id = ++epoch.current
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await wechatApi(action ? {action, ...fields} : undefined)
      if (epoch.current !== id) return
      setView(next)
      if (action === 'submit_verify_code') setVerifyCode('')
      if (action === 'disconnect') setConfirmDisconnect(false)
      if (successNotice) setNotice(successNotice)
    } catch (e) {
      if (epoch.current === id) setError(formatError(e, '微信通道操作失败'))
    } finally {
      if (epoch.current === id) setBusy(false)
    }
  }

  useEffect(() => {
    void run()
    return () => {
      epoch.current++
    }
  }, [])

  useEffect(() => {
    if (!view || busy) return
    const pollingLogin = Boolean(
      view.login &&
        !['expired', 'verify_code_blocked', 'failed', 'confirmed', 'binded_redirect'].includes(
          view.login.status,
        ),
    )
    if (!pollingLogin && !view.connected) return
    const id = epoch.current
    const intervalMs = pollingLogin ? 1500 : 5000
    const timer = setInterval(async () => {
      if (document.hidden) return
      try {
        const next = await wechatApi()
        if (id !== epoch.current) return
        if (!view.connected && next.connected) {
          setNotice('个人微信 Bot 通道已绑定并上线。')
        }
        setView(next)
      } catch {
        // Keep current view during temporary local hiccups.
      }
    }, intervalMs)
    return () => clearInterval(timer)
  }, [view, busy])

  const login = view?.login ?? null

  return (
    <section className="settings-section wechat-channel" aria-label="个人微信 Bot 通道">
      <header className="settings-section-header">
        <div>
          <h2>
            <MessageCircle size={16} /> 个人微信 Bot 通道（iLink）
          </h2>
          <p>
            通过微信官方 ClawBot / iLink 协议扫码绑定，支持在手机微信里直接向 Nexus 发送文字、图片或文件并收到回复，也让智能体可主动向你的微信发消息、图片、项目文件或推送任务完成通知。
          </p>
        </div>
      </header>

      <div className="settings-row-group">
        {!view ? (
          <div className="wechat-card">
            {error ? (
              <p role="alert" className="settings-error">
                {error}
              </p>
            ) : null}
            <button type="button" className="settings-button" disabled={busy} onClick={() => void run()}>
              {busy ? '正在读取…' : '重试'}
            </button>
          </div>
        ) : (
          <>
            <div className="wechat-card">
              {view.connected ? (
                <>
                  <div className="wechat-status-bar">
                    <div>
                      <strong>Bot ID：{view.account_id}</strong>
                      <div className="wechat-meta">
                        {view.owner_user_id ? <span>绑定用户：{view.owner_user_id}</span> : null}
                        <span>
                          推送上下文：
                          {view.has_context_token
                            ? '已就绪'
                            : '待激活（请先在微信给 Bot 发一条消息）'}
                        </span>
                      </div>
                    </div>
                    <span
                      className="wechat-badge"
                      data-state={view.enabled ? view.listener_state : 'stopped'}
                    >
                      {listenerLabel(view.listener_state, view.enabled)}
                    </span>
                  </div>

                  {view.last_inbound_at || view.last_outbound_at ? (
                    <div className="wechat-meta">
                      {view.last_inbound_at ? <span>最近收到：{formatTimestamp(view.last_inbound_at)}</span> : null}
                      {view.last_outbound_at ? <span>最近发送：{formatTimestamp(view.last_outbound_at)}</span> : null}
                    </div>
                  ) : null}

                  {view.error ? (
                    <p role="alert" className="settings-error">
                      {view.error}
                    </p>
                  ) : null}

                  <label className="wechat-toggle">
                    <input
                      type="checkbox"
                      checked={view.enabled}
                      disabled={busy}
                      onChange={e =>
                        void run('configure', {enabled: e.target.checked}, '已更新微信接收状态。')
                      }
                    />
                    <span>启用微信双向消息接收（长轮询拉取你在微信发来的指令并自动回复）</span>
                  </label>

                  <label>
                    <span>默认绑定项目</span>
                    <select
                      value={view.default_project_id ?? ''}
                      disabled={busy}
                      onChange={e =>
                        void run(
                          'configure',
                          {default_project_id: e.target.value || null},
                          '已更新默认绑定项目。',
                        )
                      }
                    >
                      <option value="">自动选择首个已打开项目</option>
                      {view.projects.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div>
                    <small style={{display: 'block', marginBottom: 6}}>
                      微信触发任务的权限模式（出于安全考虑，微信通道不支持完全访问）
                    </small>
                    <div className="settings-segmented" role="group" aria-label="微信任务权限">
                      {(
                        [
                          ['read-only', '只读'],
                          ['workspace-write', '工作区写入'],
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          disabled={busy}
                          className={view.permission === mode ? 'selected' : ''}
                          aria-pressed={view.permission === mode}
                          onClick={() =>
                            void run('configure', {permission: mode}, `微信任务权限已切换为「${label}」。`)
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="wechat-toggle">
                    <input
                      type="checkbox"
                      checked={view.allow_agent_send}
                      disabled={busy}
                      onChange={e =>
                        void run(
                          'configure',
                          {allow_agent_send: e.target.checked},
                          e.target.checked
                            ? '已向智能体开放 wechat_send_message 工具。'
                            : '已关闭智能体主动发微信工具。',
                        )
                      }
                    />
                    <span>
                      允许智能体主动发消息/图片/文件给微信（注册内置工具 <code>wechat_send_message</code>）
                    </span>
                  </label>

                  {view.allow_agent_send ? (
                    <label className="wechat-toggle wechat-toggle-indent">
                      <input
                        type="checkbox"
                        checked={view.require_tool_approval}
                        disabled={busy}
                        onChange={e =>
                          void run(
                            'configure',
                            {require_tool_approval: e.target.checked},
                            '已更新发送前审批策略。',
                          )
                        }
                      />
                      <span>智能体调用发微信工具前先在桌面端弹窗审批</span>
                    </label>
                  ) : null}

                  <label className="wechat-toggle">
                    <input
                      type="checkbox"
                      checked={view.notify_on_complete}
                      disabled={busy}
                      onChange={e =>
                        void run(
                          'configure',
                          {notify_on_complete: e.target.checked},
                          '已更新任务完成自动通知设置。',
                        )
                      }
                    />
                    <span>本地任务（含定时任务）结束后自动将结果摘要推送到微信</span>
                  </label>

                  <div className="wechat-actions">
                    <button
                      type="button"
                      className="settings-button"
                      disabled={busy}
                      onClick={() =>
                        void run('test_send', {}, '测试消息已发送到你的个人微信，请查收。')
                      }
                    >
                      <Send size={13} /> 发送测试消息
                    </button>
                    <button
                      type="button"
                      className="settings-button"
                      disabled={busy}
                      onClick={() =>
                        void run('reset_thread', {}, '已重置微信会话，下次消息将创建新聊天。')
                      }
                    >
                      重置微信会话
                    </button>
                    <button
                      type="button"
                      className="settings-button"
                      disabled={busy}
                      onClick={() => void run('start_login', {base_url: view.base_url})}
                    >
                      <RefreshCw size={13} /> 重新扫码
                    </button>
                    {confirmDisconnect ? (
                      <>
                        <button
                          type="button"
                          className="settings-button settings-button--danger"
                          disabled={busy}
                          onClick={() => void run('disconnect', {}, '已解除微信通道绑定。')}
                        >
                          确认解除绑定
                        </button>
                        <button
                          type="button"
                          className="settings-button"
                          disabled={busy}
                          onClick={() => setConfirmDisconnect(false)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="settings-button"
                        disabled={busy}
                        onClick={() => setConfirmDisconnect(true)}
                      >
                        解除绑定
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <p>
                    尚未绑定个人微信。点击下方按钮生成二维码，用手机微信扫码确认后即可通过官方 iLink 通道收发消息（仅出站 HTTPS 连接，无需公网 IP）。
                  </p>
                  <div className="wechat-actions">
                    <button
                      type="button"
                      className="settings-button"
                      disabled={busy}
                      onClick={() =>
                        void run('start_login', {
                          base_url: customBaseUrl.trim() || undefined,
                        })
                      }
                    >
                      <QrCode size={14} /> {login ? '刷新二维码' : '扫码绑定个人微信'}
                    </button>
                  </div>
                </>
              )}

              {login ? (
                <div className="wechat-qr-box" aria-live="polite">
                  <div className="wechat-qr-frame">
                    <QrImage url={login.qrcode_url} />
                  </div>
                  <div className="wechat-qr-info">
                    <strong>{login.message}</strong>
                    {login.error ? (
                      <p role="alert" className="settings-error">
                        {login.error}
                      </p>
                    ) : null}
                    {login.status === 'need_verifycode' ? (
                      <form
                        className="wechat-verify-form"
                        onSubmit={e => {
                          e.preventDefault()
                          if (!busy && verifyCode.trim()) {
                            void run('submit_verify_code', {
                              session_id: login.session_id,
                              verify_code: verifyCode.trim(),
                            })
                          }
                        }}
                      >
                        <input
                          type="text"
                          inputMode="numeric"
                          aria-label="微信配对验证码"
                          placeholder="输入微信上显示的配对数字"
                          value={verifyCode}
                          onChange={e => setVerifyCode(e.target.value)}
                          required
                        />
                        <button type="submit" className="settings-button" disabled={busy}>
                          提交验证码
                        </button>
                      </form>
                    ) : null}
                    <small>
                      如二维码无法识别，可在微信中打开备用链接：
                      <br />
                      <code>{login.qrcode_url}</code>
                    </small>
                    <div className="wechat-actions">
                      <button
                        type="button"
                        className="settings-button"
                        disabled={busy}
                        onClick={() =>
                          void run('start_login', {
                            base_url: customBaseUrl.trim() || view.base_url || undefined,
                          })
                        }
                      >
                        刷新二维码
                      </button>
                      <button
                        type="button"
                        className="settings-button"
                        disabled={busy}
                        onClick={() => void run('cancel_login')}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {notice ? <p className="wechat-notice">{notice}</p> : null}
              {error ? (
                <p role="alert" className="settings-error">
                  {error}
                </p>
              ) : null}
            </div>

            {!view.connected ? (
              <details className="wechat-commands">
                <summary>
                  <ChevronRight size={14} /> 高级：自定义 iLink 网关地址
                  <small>默认 https://ilinkai.weixin.qq.com</small>
                </summary>
                <div className="wechat-card" style={{paddingTop: 0}}>
                  <label>
                    <span>iLink Base URL</span>
                    <input
                      type="url"
                      placeholder="https://ilinkai.weixin.qq.com"
                      value={customBaseUrl}
                      onChange={e => setCustomBaseUrl(e.target.value)}
                    />
                  </label>
                </div>
              </details>
            ) : (
              <details className="wechat-commands">
                <summary>
                  <ChevronRight size={14} /> 微信内可用斜杠命令
                  <small>/new · /project · /status · /stop</small>
                </summary>
                <ul>
                  <li>
                    <code>/new</code>：重置当前微信会话，下一条消息在 Nexus 中开启新聊天
                  </li>
                  <li>
                    <code>/project</code> / <code>/project 编号或名称</code>：查看或切换当前项目
                  </li>
                  <li>
                    <code>/status</code>：查看当前绑定项目、权限模式与运行状态
                  </li>
                  <li>
                    <code>/stop</code>：中止当前微信会话正在运行的任务
                  </li>
                  <li>
                    <code>/help</code>：在微信中查看命令帮助
                  </li>
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </section>
  )
}
