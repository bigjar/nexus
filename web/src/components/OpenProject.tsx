import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Folder, FolderPlus, X } from 'lucide-react'
import { formatError } from '../lib/errors'
import { DialogSurface } from './InteractionSurface'
import { projectApi, type Project } from './ProjectFiles'
import './project-dialog.css'

export function OpenProject({
  open = true,
  onOpen,
  onClose,
}: {
  open?: boolean
  onOpen: (project: Project) => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [folders, setFolders] = useState<string[]>([])
  const [manual, setManual] = useState(false)
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLFormElement>(null)
  const manualToggleRef = useRef<HTMLButtonElement>(null)
  const previousFocus = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  )
  const nameEdited = useRef(false)
  const pending = useRef(false)

  useEffect(() => {
    if (!open) return
    requestAnimationFrame(() => {
      dialog.current?.querySelector<HTMLInputElement>('input')?.focus()
    })
  }, [open])

  useEffect(
    () => () => {
      if (previousFocus.current?.isConnected) {
        previousFocus.current.focus({ preventScroll: true })
      }
    },
    [],
  )

  function closeManual() {
    setManual(false)
    requestAnimationFrame(() => {
      if (manualToggleRef.current?.isConnected && !manualToggleRef.current.disabled) {
        manualToggleRef.current.focus({ preventScroll: true })
      } else {
        dialog.current?.querySelector<HTMLElement>('button:not(:disabled), input:not(:disabled)')?.focus({ preventScroll: true })
      }
    })
  }

  function addFolder(value: string) {
    const selected = value.trim().replace(/\/+$/, '') || (value.trim() === '/' ? '/' : '')
    if (!selected) return
    if (!selected.startsWith('/')) {
      setError('请输入文件夹的绝对路径')
      return
    }
    if (!folders.includes(selected) && folders.length >= 12) {
      setError('每个项目最多支持 12 个目录')
      return
    }
    const wasManual = manual
    setFolders((current) => (current.includes(selected) ? current : [...current, selected]))
    if (!nameEdited.current && !folders.length) {
      setName(selected.split('/').filter(Boolean).pop() || '项目')
    }
    setPath('')
    setError('')
    if (wasManual) closeManual()
  }

  async function pickFolder() {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      const selected = window.workbenchDesktop
        ? await window.workbenchDesktop.pickDirectory()
        : (await projectApi('/pick', { method: 'POST' })).path
      if (selected) addFolder(selected)
    } catch (caught) {
      setError(formatError(caught))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  async function create() {
    if (pending.current || !name.trim() || !folders.length) {
      return
    }
    pending.current = true
    setBusy(true)
    setError('')
    try {
      let project: Project = await projectApi('', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: folders[0],
          ...(folders.length > 1 ? { folders: folders.map((item) => ({ path: item })), reviewed: true } : {}),
        }),
      })
      const trimmedName = name.trim()
      if (nameEdited.current && project.name !== trimmedName) {
        await projectApi('/' + encodeURIComponent(project.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: trimmedName }),
        })
        project = { ...project, name: trimmedName }
      }
      onOpen(project)
    } catch (caught) {
      setError(formatError(caught))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <DialogSurface
      open={open}
      title="创建项目"
      closeLabel="关闭创建项目"
      busy={busy}
      onClose={() => {
        if (!pending.current) onClose()
      }}
      className="project-create-dialog"
    >
      <form
        ref={dialog}
        aria-busy={busy}
        className="project-create-form"
        onSubmit={(event) => {
          event.preventDefault()
          void create()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && manual && !pending.current) {
            event.preventDefault()
            event.stopPropagation()
            closeManual()
          }
        }}
      >
        <div className="project-name-field">
          <span className="project-name-icon">
            <Folder size={16} />
          </span>
          <input
            aria-label="项目名称"
            placeholder="项目名称"
            value={name}
            maxLength={100}
            disabled={busy}
            onChange={(event) => {
              nameEdited.current = true
              setName(event.target.value)
            }}
          />
        </div>
        <section className="project-create-sources" aria-label="源文件夹">
          <h3>源文件夹</h3>
          <div className={'project-source-box' + (folders.length ? ' project-source-box--filled' : '')}>
            {folders.map((folder, index) => (
              <div className="project-source-row" key={folder}>
                <Folder size={18} />
                <span className="project-source-path" title={folder}>
                  <strong>{folder.split('/').filter(Boolean).pop() || '/'}</strong>
                  <small>{folder}</small>
                </span>
                {folders.length > 1 &&
                  (index === 0 ? (
                    <span className="project-primary-label">主目录</span>
                  ) : (
                    <button
                      type="button"
                      className="project-source-primary"
                      disabled={busy}
                      onClick={() => {
                        setFolders((current) => [folder, ...current.filter((v) => v !== folder)])
                      }}
                    >
                      设为主目录
                    </button>
                  ))}
                <button
                  type="button"
                  className="project-source-remove"
                  aria-label={`移除文件夹 ${folder}`}
                  disabled={busy}
                  onClick={() => {
                    setFolders((current) => current.filter((v) => v !== folder))
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            ))}
            <div className="project-source-add">
              <button
                ref={manualToggleRef}
                type="button"
                className="project-source-location"
                aria-expanded={manual}
                aria-controls="project-manual-path"
                disabled={busy || folders.length >= 12}
                onClick={() => {
                  if (manual) closeManual()
                  else setManual(true)
                }}
              >
                在此电脑上添加文件夹 <ChevronDown size={16} />
              </button>
              <button
                type="button"
                className="project-source-picker"
                disabled={busy || folders.length >= 12}
                onClick={() => void pickFolder()}
              >
                <FolderPlus size={16} />
                添加
              </button>
            </div>
          </div>
          {manual && (
            <div className="project-manual-path" id="project-manual-path">
              <label htmlFor="project-folder-path">文件夹绝对路径</label>
              <div>
                <input
                  id="project-folder-path"
                  autoFocus
                  placeholder="/Users/你的名字/code/project"
                  value={path}
                  disabled={busy}
                  onChange={(event) => setPath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      addFolder(path)
                    }
                  }}
                />
                <button type="button" disabled={busy || !path.trim()} onClick={() => addFolder(path)}>
                  添加文件夹
                </button>
              </div>
            </div>
          )}
        </section>
        {error && (
          <p className="project-create-error" role="alert">
            {error}
          </p>
        )}
        <footer className="project-create-actions">
          <button type="button" className="project-create-cancel" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            className="project-create-submit"
            disabled={busy || !name.trim() || !folders.length}
          >
            {busy ? '正在创建…' : '创建项目'}
          </button>
        </footer>
      </form>
    </DialogSurface>
  )
}
