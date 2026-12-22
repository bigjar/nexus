import { Folder, FolderPlus, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { formatError } from '../lib/errors'
import type { PermissionPreset } from '../lib/project-permissions'

export type Project = {
  description?: string
  pinned?: boolean
  section?: string
  archived_count?: number
  id: string
  name: string
  path: string
  closed: boolean
  available: boolean
  folders?: { id: string; path: string }[]
  primary_folder_id?: string
  projectless?: boolean
  permission_preset?: PermissionPreset
}

export async function projectApi(path: string, init?: RequestInit) {
  const response = await fetch('/api/runtime/projects' + path, init)
  const value = await response.json()
  if (!response.ok) throw new Error(value.detail || '项目操作失败')
  return value
}

export { OpenProject } from './OpenProject'

export function ProjectFiles({
  project,
  threadId,
  onReference,
  disabled,
}: {
  project: Project
  threadId: string | null
  onReference: (path: string) => void
  disabled: boolean
}) {
  const [path, setPath] = useState('.')
  const [data, setData] = useState<{
    entries?: { name: string; path: string; directory: boolean }[]
    content?: string
    limited?: boolean
    truncated?: boolean
  } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setData(null)
    setError('')
    projectApi(
      '/' + project.id + '/files?' + new URLSearchParams({ path, ...(threadId ? { thread_id: threadId } : {}) }),
    )
      .then((v) => {
        if (active) setData(v)
      })
      .catch((e) => {
        if (active) setError(String(e))
      })
    return () => {
      active = false
    }
  }, [project.id, threadId, path])
  const parent = /^@root\/[^/]+\/?$/.test(path)
    ? '.'
    : path.includes('/')
      ? path.slice(0, path.lastIndexOf('/'))
      : '.'
  return (
    <section className="project-files">
      <div className="project-actions">
        <button disabled={path === '.'} onClick={() => setPath(parent)}>
          上一级
        </button>
        <strong>{path}</strong>
        {data?.content !== undefined ? (
          <button disabled={disabled} onClick={() => onReference(path)}>
            引用到提问
          </button>
        ) : null}
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {!data && !error ? <p>加载文件…</p> : null}
      {data?.entries?.map((item) => (
        <button className="project-file-row" key={item.path} onClick={() => setPath(item.path)}>
          {item.directory ? '📁' : '📄'} {item.name}
        </button>
      ))}
      {data?.entries?.length === 0 ? <p>此目录没有可显示的文件</p> : null}
      {data?.content !== undefined ? <pre>{data.content}</pre> : null}
      {data?.limited || data?.truncated ? <p>内容较多，仅展示前一部分。</p> : null}
    </section>
  )
}

export function ProjectDirectories({
  project,
  onChanged,
  disabled = false,
  embedded = false,
}: {
  project: Project
  onChanged: (primaryChanged?: boolean) => void | Promise<void>
  disabled?: boolean
  embedded?: boolean
}) {
  const initial = () => project.folders?.map((f) => f.path) || [project.path]
  const [paths, setPaths] = useState(initial)
  const [primary, setPrimary] = useState(project.path)
  const [extra, setExtra] = useState('')
  const [showManual, setShowManual] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  useEffect(() => {
    setPaths(initial())
    setPrimary(project.path)
    setMessage('')
    setError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, project.path, JSON.stringify(project.folders)])

  if (project.projectless) {
    return embedded ? (
      <p className="surface-empty">
        当前为无项目快速聊天，尚未绑定本地目录。可在左侧栏点击「+」打开项目文件夹。
      </p>
    ) : null
  }

  const initialPaths = initial()
  const dirty =
    primary !== project.path ||
    paths.length !== initialPaths.length ||
    paths.some((p, i) => p !== initialPaths[i])

  async function save() {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      await projectApi('/' + encodeURIComponent(project.id), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          folders: paths.map((p) => ({ path: p })),
          primary_path: primary,
          reviewed: true,
        }),
      })
      setMessage(primary !== project.path ? '已保存，更换主目录后请新建聊天。' : '项目目录已保存')
      await onChanged(primary !== project.path)
    } catch (caught) {
      setError(formatError(caught, '保存目录失败'))
    } finally {
      setBusy(false)
    }
  }

  async function pick() {
    setError('')
    try {
      const picked = window.workbenchDesktop
        ? await window.workbenchDesktop.pickDirectory()
        : (await projectApi('/pick', { method: 'POST' })).path
      if (picked && !paths.includes(picked)) {
        setPaths((values) => [...values, picked])
        setMessage('')
      }
    } catch (caught) {
      setError(formatError(caught, '选择目录失败'))
    }
  }

  return (
    <div className="project-directory-settings settings-sections" style={{ gap: 14 }}>
      <div className="settings-row-group">
        {paths.map((item) => {
          const isPrimary = primary === item
          return (
            <div className="settings-row" key={item}>
              <div className="settings-row-label" style={{ minWidth: 0 }}>
                <div style={{ gap: 8 }}>
                  <Folder size={14} style={{ flexShrink: 0, color: 'var(--muted)' }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.split('/').filter(Boolean).pop() || item}
                  </span>
                  {isPrimary ? <span className="settings-badge settings-badge--accent">主目录</span> : null}
                </div>
                <small style={{ fontFamily: 'var(--code-font, ui-monospace)', fontSize: 11.5 }}>{item}</small>
              </div>
              <div className="settings-row-control" style={{ minWidth: 'auto' }}>
                {!isPrimary ? (
                  <button
                    type="button"
                    className="settings-button settings-button--toolbar"
                    disabled={busy || disabled}
                    onClick={() => {
                      setPrimary(item)
                      setMessage('')
                    }}
                  >
                    设为主目录
                  </button>
                ) : null}
                {paths.length > 1 ? (
                  <button
                    type="button"
                    className="mq-icon-btn mq-icon-btn--danger"
                    aria-label={`移除目录 ${item}`}
                    title="移除目录"
                    disabled={busy || disabled}
                    onClick={() => {
                      const next = paths.filter((v) => v !== item)
                      setPaths(next)
                      if (isPrimary) setPrimary(next[0] || '')
                      setMessage('')
                    }}
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>

      {showManual ? (
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            className="settings-input settings-input--mono"
            style={{ flex: 1 }}
            aria-label="新增项目目录"
            value={extra}
            onChange={(event) => setExtra(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && extra.trim() && !paths.includes(extra.trim()) && paths.length < 12) {
                event.preventDefault()
                setPaths((values) => [...values, extra.trim()])
                setExtra('')
              }
            }}
            placeholder="/Users/name/path/to/folder"
          />
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            disabled={busy || disabled || !extra.trim() || paths.includes(extra.trim()) || paths.length >= 12}
            onClick={() => {
              setPaths((values) => [...values, extra.trim()])
              setExtra('')
            }}
          >
            添加
          </button>
        </div>
      ) : null}

      <div className="settings-actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            disabled={busy || disabled || paths.length >= 12}
            onClick={() => void pick()}
          >
            <FolderPlus size={14} />
            添加文件夹…
          </button>
          <button
            type="button"
            className="settings-button settings-button--ghost settings-button--toolbar"
            disabled={busy || disabled || paths.length >= 12}
            onClick={() => setShowManual((v) => !v)}
          >
            {showManual ? '收起路径输入' : '输入路径'}
          </button>
        </div>
        <button
          type="button"
          className="settings-button settings-button--primary settings-button--toolbar"
          disabled={!dirty || busy || disabled}
          onClick={() => void save()}
        >
          {busy ? '保存中…' : '保存更改'}
        </button>
      </div>

      {error ? (
        <p className="settings-error" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="settings-feedback" role="status" style={{ margin: 0 }}>
          {message}
        </p>
      ) : null}
    </div>
  )
}
