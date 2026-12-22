import {useEffect, useRef, useState} from 'react'
import {devApi} from '../lib/developer'
import {formatError} from '../lib/errors'

type UploadInput = {
  index: number
  label: string
  multiple: boolean
  accept: string
  disabled: boolean
}

export function ProjectUploadPicker({
  projectId,
  threadId,
  inputs,
  busy,
  uploadError,
  onUpload,
  onClose,
  title = '选择上传的项目文件',
  maxSelectable = 5,
}: {
  projectId: string
  threadId: string
  title?: string
  inputs: UploadInput[]
  busy: boolean
  uploadError: string
  maxSelectable?: number
  onUpload: (index: number, paths: string[]) => Promise<boolean>
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [folder, setFolder] = useState('.')
  const [entries, setEntries] = useState<{name: string; path: string; directory: boolean}[]>([])
  const [chosen, setChosen] = useState<string[]>([])
  const [target, setTarget] = useState(inputs[0]?.index ?? 0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  const input = inputs.find((v) => v.index === target)
  const limit = Math.max(1, maxSelectable)
  const isBrowserUpload = title === '选择上传的项目文件'

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  useEffect(() => {
    let live = true
    setLoading(true)
    devApi({projectId, threadId}, 'files', undefined, {path: folder})
      .then((v) => {
        if (live) {
          setEntries(v.entries || [])
          setError(v.limited ? '目录超过显示上限，请进入子目录选择。' : '')
        }
      })
      .catch((e) => {
        if (live) setError(formatError(e, '无法读取项目文件目录'))
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [folder, projectId, threadId])

  function choose(path: string) {
    setChosen((all) =>
      all.includes(path)
        ? all.filter((v) => v !== path)
        : input?.multiple
          ? [...all, path].slice(0, limit)
          : [path],
    )
  }

  return (
    <dialog
      ref={dialog}
      className="project-upload-picker"
      aria-label={title}
      onClick={(e) => {
        if (e.target !== dialog.current || busy) return
        const bounds = dialog.current.getBoundingClientRect()
        if (
          e.clientX < bounds.left ||
          e.clientX > bounds.right ||
          e.clientY < bounds.top ||
          e.clientY > bounds.bottom
        ) {
          onClose()
        }
      }}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void onUpload(target, chosen).then((ok) => {
            if (ok) onClose()
          })
        }}
      >
        <header>
          <h3>{isBrowserUpload ? '上传项目文件' : title}</h3>
          <button type="button" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </header>
        <p>
          {isBrowserUpload
            ? '选择当前项目内的文件；每个最多 10 MB，总共 20 MB。上传可能立即触发网站请求。'
            : `选择当前项目的图片、PDF、Office、CSV、Notebook 或 UTF-8 文本，将保存不可变附件快照；图片上限 2 MB、文本上限 1 MB、文档与合计上限 5 MB（本次最多可选 ${limit} 个）。`}
        </p>
        {inputs.length > 1 ? (
          <label>
            网页上传框
            <select
              aria-label="网页上传框"
              disabled={busy}
              value={target}
              onChange={(e) => {
                setTarget(Number(e.target.value))
                setChosen([])
              }}
            >
              {inputs.map((v) => (
                <option value={v.index} key={v.index} disabled={v.disabled}>
                  {v.label}
                  {v.multiple ? '（可多选）' : ''}
                  {v.accept ? ` · ${v.accept}` : ''}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <div className="upload-folder">
          <button
            type="button"
            disabled={folder === '.' || busy}
            onClick={() =>
              setFolder(folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '.')
            }
          >
            上一级
          </button>
          <span>{folder}</span>
        </div>
        <div className="upload-file-list">
          {loading ? (
            <p>正在读取项目文件…</p>
          ) : (
            entries.map((v) =>
              v.directory ? (
                <button
                  type="button"
                  disabled={busy}
                  key={v.path}
                  onClick={() => setFolder(v.path)}
                >
                  📁 {v.name}
                </button>
              ) : (
                <label key={v.path}>
                  <input
                    type="checkbox"
                    disabled={busy || (!chosen.includes(v.path) && chosen.length >= limit)}
                    checked={chosen.includes(v.path)}
                    onChange={() => choose(v.path)}
                  />
                  {v.name}
                </label>
              ),
            )
          )}
        </div>
        {chosen.length ? <p>已选择：{chosen.join('、')}</p> : null}
        {error || uploadError ? <p role="alert">{error || uploadError}</p> : null}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" disabled={busy || loading || !chosen.length || input?.disabled}>
            {busy ? '正在保存…' : isBrowserUpload ? '上传所选文件' : '添加所选附件'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
