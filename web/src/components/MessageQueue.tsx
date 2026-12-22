import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Clock,
  CornerDownLeft,
  CornerDownRight,
  LoaderCircle,
  Paperclip,
  Pencil,
  Trash2,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { attachmentRefs, MAX_ATTACHMENTS, type AttachmentRef } from '../lib/attachments'
import { formatError } from '../lib/errors'
import {
  isGlobalEventsConnected,
  subscribeSharedGlobalEvents,
} from '../lib/global-events'
import {
  AttachmentEditor,
  AttachmentList,
  type AttachmentEditorHandle,
} from './Attachments'

type Input = {
  attachments?: AttachmentRef[]
  id: string
  text: string
  mode: string
  status: string
  revision: number
  order: number
  error?: string
}

export async function sendInput(
  thread: string,
  run: string,
  text: string,
  mode: 'queue' | 'steer',
  attachments: AttachmentRef[] = [],
) {
  const body = JSON.stringify({
    input_id: crypto.randomUUID(),
    run_id: run,
    text,
    mode,
    attachments: attachmentRefs(attachments),
  })
  let last: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const response = await fetch(`/api/threads/${encodeURIComponent(thread)}/inputs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      const result = await response.json()
      if (!response.ok) {
        throw Object.assign(Error(result.detail || '消息未接收'), {
          permanent: response.status < 500,
        })
      }
      if (result.status !== 'delivering') return result as Input
      last = Error('补充输入仍在确认，请查看消息队列，勿重复发送')
    } catch (error) {
      if ((error as { permanent?: boolean }).permanent) throw error
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw last || Error('输入结果未确认，请查看消息队列')
}

export function MessageQueue({
  threadId,
  onChanged,
  projectId,
  running = false,
  onSteer,
}: {
  projectId: string
  threadId: string | null
  running?: boolean
  onSteer?: (text: string, attachments?: AttachmentRef[]) => Promise<boolean>
  onChanged: () => void
}) {
  const [items, setItems] = useState<Input[]>([])
  const [paused, setPaused] = useState('')
  const [error, setError] = useState('')
  const [edit, setEdit] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [attachments, setAttachments] = useState<AttachmentRef[]>([])
  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)
  const attachmentEditorRef = useRef<AttachmentEditorHandle>(null)

  const scope = { projectId, threadId }
  const base = `/api/threads/${encodeURIComponent(threadId || '')}/inputs`

  const merge = (incoming: Input[]) => {
    if (!Array.isArray(incoming)) return
    setItems((current) => {
      const all = new Map(current.map((m) => [m.id, m]))
      for (const item of incoming) {
        const old = all.get(item.id)
        if (!old || item.revision >= old.revision) all.set(item.id, item)
      }
      return [...all.values()].sort((a, b) => a.order - b.order)
    })
  }

  useEffect(() => {
    let alive = true
    setItems([])
    setPaused('')
    if (!threadId) return
    const load = async () => {
      try {
        const response = await fetch(base)
        if (!response.ok) return
        const result = await response.json()
        if (alive) {
          merge(result.messages)
          setPaused(result.control?.paused ? result.control.reason || '队列已暂停' : '')
        }
      } catch {
        /* Transient poll errors recover on the next push event. */
      }
    }
    void load()
    const unsubscribe = subscribeSharedGlobalEvents({
      onEvent(event) {
        if (
          event.kind === 'queue_changed' ||
          event.kind === 'runs_changed' ||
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
      alive = false
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [base, threadId])

  useEffect(() => {
    if (!edit) return
    const el = editTextareaRef.current
    if (!el) return
    el.focus()
    const end = el.value.length
    el.setSelectionRange(end, end)
  }, [edit])

  async function change(path: string, method: string, body: unknown) {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const result = await response.json()
      if (!response.ok) throw Error(result.detail || '队列操作失败')
      if (result.messages) merge(result.messages)
      else if (result.id) merge([result])
      setEdit(null)
      onChanged()
    } catch (e) {
      setError(formatError(e, '队列操作失败'))
    } finally {
      setBusy(false)
    }
  }

  async function steerNow(item: Input) {
    if (!onSteer || busy) return
    setBusy(true)
    setError('')
    try {
      const ok = await onSteer(item.text, item.attachments || [])
      if (ok) {
        const response = await fetch(base + '/' + item.id, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: item.revision }),
        })
        if (response.ok) {
          const result = await response.json()
          if (result.messages) merge(result.messages)
          else if (result.id) merge([result])
        }
        onChanged()
      }
    } catch (e) {
      setError(formatError(e, '立即插话失败'))
    } finally {
      setBusy(false)
    }
  }

  function reorder(item: Input, direction: number) {
    const pending = items.filter((m) => m.status === 'pending')
    const index = pending.findIndex((m) => m.id === item.id)
    const target = index + direction
    if (target < 0 || target >= pending.length) return
    ;[pending[index], pending[target]] = [pending[target], pending[index]]
    void change('/reorder', 'POST', {
      items: pending.map((m) => ({ id: m.id, revision: m.revision })),
    })
  }

  const visible = items.filter((m) =>
    ['pending', 'sending', 'unknown', 'rejected'].includes(m.status),
  )
  const pendingItems = visible.filter((m) => m.status === 'pending')

  const startEdit = (item: Input) => {
    setEdit(item.id)
    setText(item.text)
    setAttachments(item.attachments || [])
    setError('')
  }

  const cancelEdit = () => {
    setEdit(null)
    setText('')
    setAttachments([])
    setError('')
  }

  const saveEdit = (item: Input) => {
    if (busy || attachmentBusy || (!text.trim() && !attachments.length)) return
    void change('/' + item.id, 'PATCH', {
      revision: item.revision,
      text,
      attachments: attachmentRefs(attachments),
    })
  }

  if (!visible.length) return null

  return (
    <section className="message-queue" aria-label="消息队列">
      <header className="mq-header">
        <span className="mq-title">
          <Clock size={12} aria-hidden="true" />
          <strong>待发送</strong>
          {visible.length > 1 ? <span className="mq-count">{visible.length}</span> : null}
        </span>
        {paused ? (
          <div className="mq-paused">
            <span>{paused}</span>
            <button
              type="button"
              className="mq-resume-btn"
              disabled={busy}
              aria-label="核对后恢复队列"
              onClick={() => void change('/resume', 'POST', {})}
            >
              恢复发送
            </button>
          </div>
        ) : null}
      </header>
      <div className="mq-list">
        {visible.map((item) => {
          const pendingIndex =
            item.status === 'pending' ? pendingItems.findIndex((m) => m.id === item.id) : -1
          const isEditing = edit === item.id
          const statusNote =
            item.status === 'sending'
              ? '正在发送…'
              : item.status === 'unknown'
                ? '结果未确认'
                : item.status === 'rejected'
                  ? '未被接收'
                  : ''
          return (
            <article
              key={item.id}
              className={`mq-item mq-item--${item.status}${isEditing ? ' mq-item--editing' : ''}`}
            >
              {isEditing ? (
                <div className="mq-editor">
                  <textarea
                    ref={editTextareaRef}
                    aria-label="编辑排队消息"
                    rows={2}
                    value={text}
                    placeholder="编辑待发送内容…"
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return
                      if (e.key === 'Escape' && !busy) {
                        e.preventDefault()
                        cancelEdit()
                      } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                        e.preventDefault()
                        saveEdit(item)
                      }
                    }}
                  />
                  <AttachmentEditor
                    ref={attachmentEditorRef}
                    compact
                    scope={scope}
                    items={attachments}
                    onChange={(next) => setAttachments(attachmentRefs(next))}
                    disabled={busy}
                    onBusyChange={setAttachmentBusy}
                  />
                  <div className="mq-editor-bar">
                    <button
                      type="button"
                      className="mq-icon-btn"
                      title={attachments.length >= MAX_ATTACHMENTS ? `最多 ${MAX_ATTACHMENTS} 个附件` : '添加附件'}
                      aria-label="添加附件"
                      disabled={busy || attachmentBusy || attachments.length >= MAX_ATTACHMENTS}
                      onClick={() => attachmentEditorRef.current?.local()}
                    >
                      <Paperclip size={14} />
                    </button>
                    <div className="mq-editor-actions">
                      <button
                        type="button"
                        className="mq-text-btn"
                        disabled={busy}
                        onClick={cancelEdit}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="mq-save-btn"
                        aria-label="保存消息"
                        disabled={busy || attachmentBusy || (!text.trim() && !attachments.length)}
                        onClick={() => saveEdit(item)}
                      >
                        保存
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <span className="mq-lead" aria-hidden="true">
                    {item.status === 'sending' ? (
                      <LoaderCircle size={13} className="operation-spinning" />
                    ) : item.status === 'unknown' || item.status === 'rejected' ? (
                      <AlertCircle size={13} className="mq-lead--warn" />
                    ) : (
                      <CornerDownRight size={13} />
                    )}
                  </span>
                  <div className="mq-body">
                    <p>{item.text}</p>
                    {item.attachments?.length ? (
                      <AttachmentList scope={scope} items={item.attachments} />
                    ) : null}
                    {statusNote || item.error ? (
                      <small className="mq-status">
                        {statusNote}
                        {statusNote && item.error ? ' · ' : ''}
                        {item.error}
                      </small>
                    ) : null}
                  </div>
                  {['pending', 'rejected'].includes(item.status) ? (
                    <div className="message-queue-actions">
                      {running && item.status === 'pending' && onSteer ? (
                        <button
                          type="button"
                          className="mq-icon-btn mq-icon-btn--steer"
                          disabled={busy}
                          aria-label="立即插话"
                          title="立即插话发送"
                          onClick={() => void steerNow(item)}
                        >
                          <CornerDownLeft size={13} />
                        </button>
                      ) : null}
                      {pendingIndex > 0 ? (
                        <button
                          type="button"
                          className="mq-icon-btn"
                          disabled={busy}
                          aria-label="上移"
                          title="上移"
                          onClick={() => reorder(item, -1)}
                        >
                          <ChevronUp size={14} />
                        </button>
                      ) : null}
                      {pendingIndex >= 0 && pendingIndex < pendingItems.length - 1 ? (
                        <button
                          type="button"
                          className="mq-icon-btn"
                          disabled={busy}
                          aria-label="下移"
                          title="下移"
                          onClick={() => reorder(item, 1)}
                        >
                          <ChevronDown size={14} />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="mq-icon-btn"
                        disabled={busy}
                        aria-label="编辑"
                        title="编辑"
                        onClick={() => startEdit(item)}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        className="mq-icon-btn mq-icon-btn--danger"
                        disabled={busy}
                        aria-label="删除"
                        title="删除"
                        onClick={() =>
                          void change('/' + item.id, 'DELETE', { revision: item.revision })
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </article>
          )
        })}
      </div>
      {error ? (
        <p className="mq-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}
