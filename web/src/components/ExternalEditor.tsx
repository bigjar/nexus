import {Check, ChevronDown} from 'lucide-react'
import {useEffect, useRef, useState} from 'react'
import type {DevScope} from '../lib/developer'
import {formatError} from '../lib/errors'
import {ConfirmDialog} from './InteractionSurface'
import './ExternalEditor.css'

type Handler = {
  id: string
  label: string
  command: string
  args: string[]
  input: 'path' | 'json_argument' | 'json_stdin'
  supports_ssh?: boolean
}
type Configuration = {
  launch_epoch: string
  preferences: {handlers: Handler[]; preferred: string; projects: Record<string, string>}
  revision: string
  identities: Record<string, {path: string; sha256: string} | null>
}

const COMMON_PRESETS: Array<Handler & {subtitle: string}> = [
  {
    id: 'vscode',
    label: 'VS Code',
    subtitle: 'code --goto',
    command: '/usr/local/bin/code',
    args: ['--goto'],
    input: 'path',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    subtitle: 'cursor --goto',
    command: '/usr/local/bin/cursor',
    args: ['--goto'],
    input: 'path',
  },
  {
    id: 'zed',
    label: 'Zed',
    subtitle: 'zed',
    command: '/usr/local/bin/zed',
    args: [],
    input: 'path',
  },
  {
    id: 'finder',
    label: 'Finder 访达',
    subtitle: 'open -R',
    command: '/usr/bin/open',
    args: ['-R'],
    input: 'path',
  },
]

export function ExternalEditorSettings() {
  const bridge = window.workbenchDesktop?.editors
  const [value, setValue] = useState<Configuration>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (bridge) {
      void bridge()
        .then(v => setValue(v))
        .catch(err => setError(formatError(err, '无法读取外部编辑器配置')))
    }
  }, [bridge])

  if (!bridge) return null

  const savePreferences = async (nextPrefs: Configuration['preferences'], successText: string) => {
    if (!value) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await bridge({action: 'save', preferences: nextPrefs, revision: value.revision, reviewed: true})
      setValue(next)
      setNotice(successText)
      window.dispatchEvent(new Event('nexus:editors-changed'))
    } catch (err) {
      setError(formatError(err, '保存外部编辑器配置失败'))
    } finally {
      setBusy(false)
    }
  }

  const selectPreset = async (preset: (typeof COMMON_PRESETS)[number]) => {
    if (!value) return
    const existing = value.preferences.handlers.find(h => h.id === preset.id)
    const handlers = existing
      ? value.preferences.handlers
      : [
          ...value.preferences.handlers,
          {id: preset.id, label: preset.label, command: preset.command, args: preset.args, input: preset.input},
        ]
    await savePreferences({...value.preferences, handlers, preferred: preset.id}, `已将 ${preset.label} 设为首选编辑器`)
  }

  const preferred = value?.preferences.preferred || ''

  return (
    <section className="settings-section">
      <header className="settings-section-header">
        <div>
          <h2>外部编辑器</h2>
          <p>选择打开项目文件与代码行时默认使用的编辑器</p>
        </div>
      </header>
      <div className="settings-row-group">
        <div className="settings-editor-grid">
          {COMMON_PRESETS.map(preset => {
            const selected = preferred === preset.id
            return (
              <button
                key={preset.id}
                type="button"
                disabled={busy || !value}
                className={`settings-editor-card${selected ? ' selected' : ''}`}
                onClick={() => void selectPreset(preset)}
              >
                <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%'}}>
                  <strong>{preset.label}</strong>
                  {selected ? <Check size={14} color="var(--accent)" /> : null}
                </div>
                <small>{preset.subtitle}</small>
              </button>
            )
          })}
        </div>
      </div>
      {error ? <p className="settings-error" role="alert">{error}</p> : null}
      {notice ? <p className="settings-feedback" role="status">{notice}</p> : null}
    </section>
  )
}

export function ExternalEditorButton({
  scope,
  path,
  line = 1,
  column = 1,
  disabled = false,
  remote,
  expectedRoot,
  projectFingerprint,
}: {
  scope: DevScope
  path: string
  line?: number
  column?: number
  disabled?: boolean
  remote?: {profile_id: string; host_id: string; generation: string; revision: string}
  expectedRoot?: string
  projectFingerprint?: string
}) {
  const bridge = window.workbenchDesktop?.editors
  const [config, setConfig] = useState<Configuration>()
  const [handler, setHandler] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const [confirmManualResolve, setConfirmManualResolve] = useState(false)
  const request = useRef<Record<string, unknown> | null>(null)
  const key = JSON.stringify([scope.projectId, scope.threadId, path, remote?.generation, expectedRoot, projectFingerprint])
  const owner = useRef(key)
  owner.current = key

  useEffect(() => {
    let live = true
    const refresh = () => {
      if (bridge) {
        void bridge()
          .then(v => {
            if (live) {
              setConfig(v)
              setHandler(
                typeof request.current?.handler_id === 'string'
                  ? request.current.handler_id
                  : v.preferences.projects[remote ? 'ssh:' + remote.host_id + ':' + scope.projectId : scope.projectId] ||
                      v.preferences.preferred,
              )
            }
          })
          .catch(err => {
            if (live) setMessage(formatError(err, '无法读取外部编辑器状态'))
          })
      }
    }
    refresh()
    window.addEventListener('nexus:editors-changed', refresh)
    return () => {
      live = false
      window.removeEventListener('nexus:editors-changed', refresh)
    }
  }, [bridge, scope.projectId, key])

  useEffect(() => {
    let live = true
    request.current = null
    setUncertain(false)
    setMessage('')
    if (bridge) {
      let saved: Record<string, unknown> | null = null
      try {
        saved = JSON.parse(localStorage.getItem('nexus:external-editor:' + key) || 'null')
      } catch {}
      if (saved && typeof saved.operation_id === 'string') {
        const pending = saved
        request.current = pending
        void bridge({action: 'inspect', operation_id: pending.operation_id})
          .then(result => {
            if (!live) return
            if (['started', 'launcher_exited', 'failed', 'resolved'].includes(result.status)) {
              localStorage.removeItem('nexus:external-editor:' + key)
              request.current = null
              setMessage('已核对上次启动记录')
            } else {
              setHandler(String(pending.handler_id || ''))
              setUncertain(true)
              setMessage(
                result.status === 'not_found'
                  ? '上次启动记录已不可确认，请人工核对后重新打开'
                  : '上次启动尚未确认，请先核对外部编辑器',
              )
            }
          })
          .catch(err => {
            if (live) {
              setUncertain(true)
              setMessage(formatError(err, '核对外部编辑器启动状态失败'))
            }
          })
      }
    }
    return () => {
      live = false
    }
  }, [bridge, key])

  if (!bridge) return null
  const handlers = config?.preferences.handlers.filter(v => !remote || (v.supports_ssh && v.input === 'json_stdin')) || []

  return (
    <span className="external-editor-control">
      <select
        aria-label="打开到外部编辑器"
        disabled={busy || uncertain}
        value={handler}
        onChange={event => {
          setHandler(event.target.value)
          request.current = null
          localStorage.removeItem('nexus:external-editor:' + key)
        }}
      >
        <option value="">选择编辑器</option>
        {handlers.map(v => (
          <option key={v.id} value={v.id}>{v.label}</option>
        ))}
      </select>
      <button
        type="button"
        disabled={busy || uncertain || !handler || !config}
        onClick={async () => {
          if (!config) return
          setBusy(true)
          try {
            const next = await bridge({
              action: 'prefer',
              project_id: scope.projectId,
              handler_id: handler,
              revision: config.revision,
              ...(remote ? {remote} : {}),
            })
            setConfig(next)
            setMessage('已设为此项目首选编辑器')
            window.dispatchEvent(new Event('nexus:editors-changed'))
          } catch (err) {
            setMessage(formatError(err, '设置项目首选编辑器失败'))
          } finally {
            setBusy(false)
          }
        }}
      >
        设为项目首选
      </button>
      <button
        type="button"
        disabled={disabled || busy || uncertain || !expectedRoot || !projectFingerprint || !handlers.some(v => v.id === handler)}
        onClick={async () => {
          const origin = key
          setBusy(true)
          setMessage('')
          const cache = 'nexus:external-editor:' + key
          try {
            let saved: Record<string, unknown> | null = null
            try {
              saved = JSON.parse(localStorage.getItem(cache) || 'null')
            } catch {}
            const body =
              request.current ||
              saved || {
                action: 'open',
                operation_id: crypto.randomUUID(),
                launch_epoch: config?.launch_epoch,
                expected_root: expectedRoot,
                expected_project_fingerprint: projectFingerprint,
                project_id: scope.projectId,
                thread_id: scope.threadId || '',
                path,
                line,
                column,
                handler_id: handler,
                ...(remote ? {remote} : {}),
              }
            request.current = body
            localStorage.setItem(cache, JSON.stringify(body))
            const result = await bridge(body as {action: string})
            if (owner.current !== origin) return
            if (result.status === 'unknown' || result.status === 'starting' || result.status === 'preparing') {
              setUncertain(true)
              setMessage('启动结果未知，请先核对外部编辑器；不会自动再次启动。')
            } else {
              localStorage.removeItem(cache)
              request.current = null
              setMessage(result.status === 'failed' ? '编辑器启动失败' : '已提交到外部编辑器')
            }
          } catch (err) {
            if (owner.current === origin) setMessage(formatError(err, '打开外部编辑器失败'))
          } finally {
            if (owner.current === origin) setBusy(false)
          }
        }}
      >
        在外部编辑器打开
      </button>
      {uncertain ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (request.current) setConfirmManualResolve(true)
          }}
        >
          已人工核对
        </button>
      ) : null}
      {message ? <small role="status">{message}</small> : null}
      <ConfirmDialog
        open={confirmManualResolve}
        title="确认已人工核对外部编辑器"
        message="确认已人工核对外部编辑器状态，并允许发起新的打开操作？"
        confirmLabel="确认"
        busy={busy}
        onCancel={() => setConfirmManualResolve(false)}
        onConfirm={async () => {
          setConfirmManualResolve(false)
          if (!request.current) return
          setBusy(true)
          try {
            const operation_id = request.current.operation_id
            const result = await bridge({action: 'inspect', operation_id})
            if (result.status === 'preparing') throw Error('正在核对目标，请稍后重试')
            if (result.status === 'unknown') await bridge({action: 'resolve', operation_id, reviewed: true})
            localStorage.removeItem('nexus:external-editor:' + key)
            request.current = null
            setUncertain(false)
            setMessage('')
          } catch (err) {
            setMessage(formatError(err, '核对启动状态失败'))
          } finally {
            setBusy(false)
          }
        }}
      />
    </span>
  )
}

export function RemoteEditorTarget({
  profile,
  connection,
  revision,
  disabled,
}: {
  profile: {id: string; transport: string}
  connection: {host_id: string; generation: string}
  revision: string
  disabled: boolean
}) {
  const bridge = window.workbenchDesktop?.editors
  const [project, setProject] = useState('')
  const [thread, setThread] = useState('')
  const [path, setPath] = useState('.')
  const [line, setLine] = useState(1)
  const [projects, setProjects] = useState<{id: string; name: string}[]>([])
  const [threads, setThreads] = useState<{id: string; title: string}[]>([])
  const [nextProjects, setNextProjects] = useState<number | null>(null)
  const [nextThreads, setNextThreads] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState<{root: string; project_fingerprint: string}>()
  const identity = JSON.stringify([profile.id, connection.host_id, connection.generation, revision])
  const owner = useRef(identity)
  const selected = useRef(project)
  owner.current = identity
  selected.current = project
  const remote = {profile_id: profile.id, host_id: connection.host_id, generation: connection.generation, revision}

  async function load(kind: 'projects' | 'threads', offset = 0) {
    if (!bridge) return
    const scope = identity
    const currentTarget = project
    setBusy(true)
    setError('')
    try {
      const result = await bridge({action: 'remote-targets', remote, kind, project_id: currentTarget, offset})
      if (owner.current !== scope || (kind === 'threads' && selected.current !== currentTarget)) return
      if (kind === 'projects') {
        setProjects(prior =>
          offset ? [...new Map([...prior, ...result.projects].map(v => [v.id, v])).values()] : result.projects,
        )
        setNextProjects(result.next_offset ?? null)
        if (!offset) setProject(result.projects[0]?.id || '')
      } else {
        setThreads(prior =>
          offset ? [...new Map([...prior, ...result.threads].map(v => [v.id, v])).values()] : result.threads,
        )
        setNextThreads(result.next_offset ?? null)
      }
    } catch (err) {
      if (owner.current === scope) setError(formatError(err, '加载远端目录失败'))
    } finally {
      if (owner.current === scope) setBusy(false)
    }
  }

  useEffect(() => {
    owner.current = identity
    setProject('')
    setThread('')
    setProjects([])
    setThreads([])
    setPath('.')
    if (bridge && profile.transport === 'ssh') void load('projects')
    return () => {
      if (owner.current === identity) owner.current = 'closed'
    }
  }, [identity, bridge])

  useEffect(() => {
    setThread('')
    setThreads([])
    setNextThreads(null)
    if (project) void load('threads')
  }, [identity, project])

  useEffect(() => {
    let live = true
    setTarget(undefined)
    if (bridge && project) {
      void bridge({action: 'remote-targets', remote, kind: 'target', project_id: project, thread_id: thread})
        .then(result => {
          if (live) setTarget(result.target)
        })
        .catch(err => {
          if (live) setError(formatError(err, '读取远端编辑器目标失败'))
        })
    }
    return () => {
      live = false
    }
  }, [identity, project, thread, bridge])

  if (!bridge || profile.transport !== 'ssh') return null

  return (
    <details className="settings-disclosure">
      <summary>
        <span>在本机编辑器打开 SSH 文件</span>
        <ChevronDown size={15} className="settings-disclosure-chevron" />
      </summary>
      <div className="settings-disclosure-body">
        <div className="settings-form-grid">
          <label className="settings-field">
            <span>远端项目</span>
            <select
              className="settings-select"
              aria-label="SSH编辑器项目"
              disabled={busy || disabled}
              value={project}
              onChange={event => {
                setProject(event.target.value)
                setPath('.')
              }}
            >
              <option value="">选择远端项目</option>
              {projects.map(v => (
                <option key={v.id} value={v.id}>{v.name}</option>
              ))}
            </select>
          </label>
          <label className="settings-field">
            <span>远端聊天</span>
            <select
              className="settings-select"
              aria-label="SSH编辑器聊天"
              disabled={busy || disabled || !project}
              value={thread}
              onChange={event => setThread(event.target.value)}
            >
              <option value="">项目主目录</option>
              {threads.map(v => (
                <option key={v.id} value={v.id}>{v.title || '未命名聊天'}</option>
              ))}
            </select>
          </label>
          <label className="settings-field">
            <span>远端项目相对路径</span>
            <input className="settings-input settings-input--mono" value={path} onChange={event => setPath(event.target.value)} />
          </label>
          <label className="settings-field">
            <span>定位行</span>
            <input
              className="settings-input"
              type="number"
              min={1}
              value={line}
              onChange={event => setLine(Number(event.target.value))}
            />
          </label>
        </div>
        {nextProjects !== null ? (
          <button type="button" className="settings-button settings-button--toolbar" disabled={busy} onClick={() => void load('projects', nextProjects)}>
            载入更多远端项目
          </button>
        ) : null}
        {nextThreads !== null ? (
          <button type="button" className="settings-button settings-button--toolbar" disabled={busy} onClick={() => void load('threads', nextThreads)}>
            载入更多远端聊天
          </button>
        ) : null}
        {project ? (
          <ExternalEditorButton
            scope={{projectId: project, threadId: thread || null}}
            path={path}
            line={line}
            expectedRoot={target?.root}
            projectFingerprint={target?.project_fingerprint}
            disabled={disabled || busy || !target}
            remote={remote}
          />
        ) : null}
        {error ? <p className="settings-error" role="alert">{error}</p> : null}
      </div>
    </details>
  )
}
