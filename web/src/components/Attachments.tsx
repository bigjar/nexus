import {forwardRef, useEffect, useImperativeHandle, useRef, useState} from 'react'
import {LoaderCircle} from 'lucide-react'
import {
  MAX_ATTACHMENTS,
  type Attachment,
  type AttachmentRef,
  uploadAttachments,
} from '../lib/attachments'
import {devApi, devBody, type DevScope} from '../lib/developer'
import {formatError} from '../lib/errors'
import {ProjectUploadPicker} from './ProjectUploadPicker'
import {SnapshotArtifact, type Artifact} from './ArtifactViewer'
import '../attachments.css'

const thumbCache = new Map<string, string>()
const metaCache = new Map<string, {name: string; kind: string}>()

function looksLikeImage(name?: string) {
  return !!name && /\.(png|jpe?g)$/i.test(name)
}

export function AttachmentList({
  scope,
  items,
  onRemove,
  variant,
}: {
  scope: DevScope
  items: AttachmentRef[]
  onRemove?: (id: string) => void
  variant?: 'rows'
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const [preview, setPreview] = useState<{
    attachment: Attachment
    content?: string
    image_url?: string
    artifact?: Artifact
  } | null>(null)
  const [error, setError] = useState('')
  const [metas, setMetas] = useState<Record<string, {name: string; kind: string}>>({})
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const dialog = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    let live = true
    const scopeKey = `${scope.projectId}:${scope.threadId || ''}`
    const loadThumb = (id: string) => {
      const cacheKey = `${scopeKey}:${id}`
      const cached = thumbCache.get(cacheKey)
      if (cached) {
        setThumbs((t) => (t[id] === cached ? t : {...t, [id]: cached}))
        return
      }
      void devApi(scope, 'attachments/' + encodeURIComponent(id))
        .then((v) => {
          if (v?.image_url) {
            thumbCache.set(cacheKey, v.image_url)
            if (live) setThumbs((t) => ({...t, [id]: v.image_url}))
          }
        })
        .catch(() => {})
    }
    for (const item of items) {
      const cacheKey = `${scopeKey}:${item.id}`
      const existingMeta = metaCache.get(cacheKey)
      const knownName = 'name' in item ? String(item.name) : ''
      const knownKind = 'kind' in item ? String(item.kind) : ''
      if (existingMeta) {
        setMetas((m) =>
          m[item.id]?.name === existingMeta.name && m[item.id]?.kind === existingMeta.kind
            ? m
            : {...m, [item.id]: existingMeta},
        )
        if (variant !== 'rows' && existingMeta.kind === 'image') loadThumb(item.id)
        continue
      }
      if (knownName && knownKind) {
        const info = {name: knownName, kind: knownKind}
        metaCache.set(cacheKey, info)
        setMetas((m) => ({...m, [item.id]: info}))
        if (variant !== 'rows' && knownKind === 'image') loadThumb(item.id)
        continue
      }
      if (variant !== 'rows' && looksLikeImage(knownName)) loadThumb(item.id)
      void devApi(scope, 'attachments/' + encodeURIComponent(item.id) + '/metadata')
        .then((v) => {
          if (!live || !v) return
          const info = {name: String(v.name || knownName || '附件'), kind: String(v.kind || '')}
          metaCache.set(cacheKey, info)
          setMetas((m) => ({...m, [item.id]: info}))
          if (variant !== 'rows' && info.kind === 'image') loadThumb(item.id)
        })
        .catch(() => {})
    }
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.projectId, scope.threadId, items, variant])

  useEffect(() => {
    if (!selected) return
    let live = true
    setPreview(null)
    setError('')
    dialog.current?.showModal()
    void devApi(scope, 'attachments/' + encodeURIComponent(selected))
      .then((v) => {
        if (live) setPreview(v)
      })
      .catch((e) => {
        if (live) setError(formatError(e, '无法读取附件预览'))
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, scope.projectId, scope.threadId])

  if (!items.length) return null

  return (
    <div
      className={`attachment-list ${variant === 'rows' ? 'attachment-list--rows' : ''}`}
      aria-label="附件列表"
    >
      {items.map((item) => {
        const meta = metas[item.id]
        const label = meta?.name || ('name' in item ? String(item.name) : '附件')
        const ariaName = meta?.name || ('name' in item ? String(item.name) : item.id)
        const thumb = variant !== 'rows' ? thumbs[item.id] : undefined
        const isImage = variant !== 'rows' && (meta?.kind === 'image' || !!thumb)
        return (
          <div className={`attachment-chip ${isImage ? 'attachment-chip--image' : ''}`} key={item.id}>
            <button
              type="button"
              onClick={() => setSelected(item.id)}
              aria-label={`预览附件 ${ariaName}`}
            >
              {thumb ? (
                <>
                  <img className="attachment-thumb" src={thumb} alt={label} />
                  <span className="attachment-chip-sr">{label}</span>
                </>
              ) : (
                <>
                  {variant === 'rows' ? (
                    <span className="attachment-source-icon" aria-hidden="true">
                      ▧
                    </span>
                  ) : null}
                  {label}
                </>
              )}
            </button>
            {onRemove ? (
              <button
                type="button"
                className="attachment-chip-remove"
                aria-label={`移除附件 ${ariaName}`}
                onClick={() => onRemove(item.id)}
              >
                ×
              </button>
            ) : null}
          </div>
        )
      })}
      {selected ? (
        <dialog
          ref={dialog}
          className="attachment-preview"
          aria-label="附件预览"
          onClick={(e) => {
            if (e.target !== dialog.current) return
            const bounds = dialog.current.getBoundingClientRect()
            if (
              e.clientX < bounds.left ||
              e.clientX > bounds.right ||
              e.clientY < bounds.top ||
              e.clientY > bounds.bottom
            ) {
              setSelected(null)
            }
          }}
          onCancel={(e) => {
            e.preventDefault()
            setSelected(null)
          }}
        >
          <header>
            <strong>{preview?.attachment.name || '附件预览'}</strong>
            <button type="button" onClick={() => setSelected(null)}>
              关闭预览
            </button>
          </header>
          {error ? (
            <p role="alert">{error}</p>
          ) : preview ? (
            <>
              <small>
                快照 · {preview.attachment.size} 字节 · SHA256 {preview.attachment.digest}
              </small>
              {preview.image_url ? (
                <img src={preview.image_url} alt={preview.attachment.name} />
              ) : preview.artifact ? (
                <SnapshotArtifact artifact={preview.artifact} />
              ) : (
                <pre>{preview.content}</pre>
              )}
            </>
          ) : (
            <p>正在读取快照…</p>
          )}
        </dialog>
      ) : null}
    </div>
  )
}

export type AttachmentEditorHandle = {local: () => void; project: () => void; cleanup: () => void}
type AttachmentEditorProps = {
  scope: DevScope
  items: AttachmentRef[]
  onChange: (items: AttachmentRef[]) => void
  disabled?: boolean
  onBusyChange?: (busy: boolean) => void
  compact?: boolean
}

export const AttachmentEditor = forwardRef<AttachmentEditorHandle, AttachmentEditorProps>(
  function AttachmentEditor({scope, items, onChange, disabled, onBusyChange, compact = false}, ref) {
    const [busy, setBusy] = useState(false)
    const [dragging, setDragging] = useState(false)
    const [error, setError] = useState('')
    const [projectPicker, setProjectPicker] = useState(false)
    const fileInput = useRef<HTMLInputElement>(null)
    const alive = useRef(true)
    const current = useRef(items)
    current.current = items
    const host = useRef<HTMLElement>(null)
    const dragDepth = useRef(0)
    const callbacks = useRef({
      add: (_load: () => Promise<Attachment[]>) => Promise.resolve(false),
      disabled,
      busy,
    })
    callbacks.current = {add, disabled, busy}
    const [cleanup, setCleanup] = useState<{root: string; count: number} | null>(null)

    useImperativeHandle(ref, () => ({
      local: () => {
        if (!disabled && !busy && items.length < MAX_ATTACHMENTS) fileInput.current?.click()
      },
      project: () => {
        if (!disabled && !busy && items.length < MAX_ATTACHMENTS) setProjectPicker(true)
      },
      cleanup: () => {
        if (!disabled && !busy) void clean()
      },
    }))

    useEffect(() => {
      alive.current = true
      return () => {
        alive.current = false
      }
    }, [])

    async function add(load: () => Promise<Attachment[]>) {
      if (callbacks.current.busy || callbacks.current.disabled) return false
      setBusy(true)
      onBusyChange?.(true)
      setError('')
      try {
        const added = await load()
        if (alive.current) {
          if (current.current.length + added.length > MAX_ATTACHMENTS) {
            throw Error(`附件最多 ${MAX_ATTACHMENTS} 个`)
          }
          onChange([...current.current, ...added])
        }
        return true
      } catch (e) {
        if (alive.current) setError(formatError(e, '添加附件失败'))
        return false
      } finally {
        if (alive.current) {
          setBusy(false)
          onBusyChange?.(false)
        }
      }
    }

    useEffect(() => {
      const target = host.current?.closest('.composer') || host.current
      if (!target) return
      const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files'))
      const dragEnter = (e: Event) => {
        const event = e as DragEvent
        if (!hasFiles(event) || callbacks.current.disabled || callbacks.current.busy) return
        event.preventDefault()
        dragDepth.current += 1
        setDragging(true)
      }
      const dragOver = (e: Event) => {
        const event = e as DragEvent
        if (!hasFiles(event)) return
        event.preventDefault()
        if (!callbacks.current.disabled && !callbacks.current.busy && dragDepth.current === 0) {
          dragDepth.current = 1
          setDragging(true)
        }
      }
      const dragLeave = (e: Event) => {
        const event = e as DragEvent
        if (!hasFiles(event)) return
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (dragDepth.current === 0) setDragging(false)
      }
      const drop = (e: Event) => {
        const event = e as DragEvent
        dragDepth.current = 0
        setDragging(false)
        const files = Array.from(event.dataTransfer?.files || [])
        if (!files.length) return
        event.preventDefault()
        void callbacks.current.add(() => uploadAttachments(scope, files, current.current.length))
      }
      const paste = (e: Event) => {
        const event = e as ClipboardEvent
        const files = Array.from(event.clipboardData?.files || [])
        if (!files.length) return
        const plainText = event.clipboardData?.getData('text/plain') || ''
        if (plainText.trim().length > 0) return
        event.preventDefault()
        void callbacks.current.add(() => uploadAttachments(scope, files, current.current.length))
      }
      const received = (e: Event) => {
        if (!host.current?.closest('.composer')) return
        const detail = (e as CustomEvent).detail
        if (
          detail?.projectId !== scope.projectId ||
          (detail.threadId || null) !== (scope.threadId || null) ||
          !Array.isArray(detail.attachments)
        ) {
          return
        }
        void callbacks.current.add(async () => detail.attachments)
      }
      target.addEventListener('dragenter', dragEnter)
      target.addEventListener('dragover', dragOver)
      target.addEventListener('dragleave', dragLeave)
      target.addEventListener('drop', drop)
      target.addEventListener('paste', paste)
      window.addEventListener('nexus:attachments-added', received)
      return () => {
        dragDepth.current = 0
        setDragging(false)
        target.removeEventListener('dragenter', dragEnter)
        target.removeEventListener('dragover', dragOver)
        target.removeEventListener('dragleave', dragLeave)
        target.removeEventListener('drop', drop)
        target.removeEventListener('paste', paste)
        window.removeEventListener('nexus:attachments-added', received)
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scope.projectId, scope.threadId])

    async function clean(confirm = false) {
      setBusy(true)
      setError('')
      try {
        const root = cleanup?.root || (await devApi(scope, 'files', undefined, {path: '.'})).root
        const result = await devApi(
          scope,
          'attachments/cleanup',
          devBody(scope, {root, confirm}),
        )
        setCleanup(confirm ? null : {root, count: result.candidates.length})
      } catch (e) {
        setError(formatError(e, '清理旧快照失败'))
      } finally {
        setBusy(false)
      }
    }

    const remainingSlots = Math.max(0, MAX_ATTACHMENTS - items.length)

    return (
      <section
        ref={host}
        className={`attachment-editor ${compact ? 'attachment-editor--compact' : ''}`}
      >
        {dragging ? (
          <div className="attachment-drop-overlay" aria-hidden="true">
            <span>
              {remainingSlots > 0
                ? `松开鼠标以添加附件（还可添加 ${remainingSlots} 个）`
                : `附件已达 ${MAX_ATTACHMENTS} 个上限`}
            </span>
          </div>
        ) : null}
        <AttachmentList
          scope={scope}
          items={items}
          onRemove={disabled || busy ? undefined : (id) => onChange(items.filter((v) => v.id !== id))}
        />
        {compact && busy ? (
          <div className="attachment-loading" role="status">
            <LoaderCircle size={14} className="operation-spinning" aria-hidden="true" />
            <span>正在上传附件…</span>
          </div>
        ) : null}
        <div className="attachment-editor-actions">
          <button
            type="button"
            disabled={disabled || busy || items.length >= MAX_ATTACHMENTS}
            onClick={() => fileInput.current?.click()}
          >
            {busy ? '正在保存附件…' : '添加附件'}
          </button>
          <button
            type="button"
            disabled={disabled || busy || items.length >= MAX_ATTACHMENTS}
            onClick={() => setProjectPicker(true)}
          >
            选择项目附件
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            aria-label="选择本机附件"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files || [])
              event.currentTarget.value = ''
              if (files.length) {
                void add(() => uploadAttachments(scope, files, current.current.length))
              }
            }}
          />
        </div>
        {cleanup ? (
          <p className="attachment-cleanup-bar">
            可清理 {cleanup.count} 个30天以上、未被聊天或草稿引用的快照。
            <button
              type="button"
              disabled={busy || disabled || !cleanup.count}
              onClick={() => void clean(true)}
            >
              确认清理
            </button>
            <button type="button" onClick={() => setCleanup(null)}>
              取消
            </button>
          </p>
        ) : null}
        {error ? (
          <div className="attachment-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="attachment-error-close"
              aria-label="关闭错误提示"
              onClick={() => setError('')}
            >
              ×
            </button>
          </div>
        ) : null}
        {projectPicker ? (
          <ProjectUploadPicker
            projectId={scope.projectId}
            threadId={scope.threadId || ''}
            title="选择项目附件"
            maxSelectable={Math.max(1, remainingSlots)}
            inputs={[
              {
                index: 0,
                label: '聊天附件',
                multiple: true,
                accept: '图片/PDF/Office/CSV/Notebook/UTF-8',
                disabled: false,
              },
            ]}
            busy={busy}
            uploadError={error}
            onUpload={(_index, paths) =>
              add(async () => (await devApi(scope, 'attachments', devBody(scope, {paths}))).attachments)
            }
            onClose={() => setProjectPicker(false)}
          />
        ) : null}
      </section>
    )
  },
)
