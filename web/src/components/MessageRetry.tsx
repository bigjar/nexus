import {useEffect, useRef, useState} from 'react'
import {devApi, type DevScope} from '../lib/developer'
import {formatError} from '../lib/errors'
import {uploadAttachments, type AttachmentRef} from '../lib/attachments'
import type {ConversationMessage} from '../types'
import {DialogSurface} from './InteractionSurface'

type Props = {
  threadId: string
  projectId: string
  isolation: 'shared' | 'worktree'
  message: ConversationMessage
  regenerate: boolean
  onClose: () => void
  onPrepared: (threadId: string, text: string, attachments: AttachmentRef[]) => Promise<void>
}
type Preview = {
  digest: string
  retained_runs: number
  visible_runs: number
  file_effect: string
  history_effect: string
}

async function workflow(id: string, suffix: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch(`/api/threads/${encodeURIComponent(id)}/workflow${suffix}`, {
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify(body),
        }),
    signal,
  })
  const result = await response.json()
  if (!response.ok) throw Error(result.detail || '无法准备重发')
  return result
}

async function copyFiles(scope: DevScope, items: AttachmentRef[]): Promise<File[]> {
  return Promise.all(
    items.map(async (item) => {
      const value = await devApi(scope, `attachments/${encodeURIComponent(item.id)}`)
      const name = value.attachment?.name || '附件'
      if (
        typeof value.image_url === 'string' &&
        /^data:image\/(png|jpeg);base64,/.test(value.image_url)
      ) {
        const raw = atob(value.image_url.split(',')[1])
        return new File([Uint8Array.from(raw, (c) => c.charCodeAt(0))], name, {
          type: value.image_url.slice(5, value.image_url.indexOf(';')),
        })
      }
      if (value.attachment?.kind === 'document' && typeof value.artifact?.data === 'string') {
        const raw = atob(value.artifact.data)
        return new File([Uint8Array.from(raw, (c) => c.charCodeAt(0))], name, {
          type: value.attachment.mime_type || 'application/octet-stream',
        })
      }
      if (typeof value.content === 'string') {
        return new File([value.content], name, {type: 'text/plain;charset=utf-8'})
      }
      throw Error('此附件暂不支持重发，请在新聊天重新添加')
    }),
  )
}

export function MessageRetry({
  threadId,
  projectId,
  isolation,
  message,
  regenerate,
  onClose,
  onPrepared,
}: Props) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const key = `nexus:message-retry:${threadId}:${message.run_id}`
  const saved = () => {
    try {
      return JSON.parse(sessionStorage.getItem(key) || 'null')
    } catch {
      return null
    }
  }
  const [text, setText] = useState(() => saved()?.text ?? message.content)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [resultThread, setResultThread] = useState(() => saved()?.resultThread || '')
  const [operationId] = useState(() => saved()?.operationId || crypto.randomUUID())
  const [uncertain, setUncertain] = useState(() => !!saved() && !saved()?.resultThread)
  const request = {action: 'fork', isolation, before_run_id: message.run_id}
  const canSubmit = !!text.trim() || !!message.attachments?.length

  useEffect(() => {
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
  }, [])

  useEffect(() => {
    if (uncertain || !message.run_id) return
    const controller = new AbortController()
    let live = true
    setPreviewLoading(true)
    setError('')
    void workflow(threadId, '/preview', {request}, controller.signal)
      .then((result) => {
        if (live) setPreview(result)
      })
      .catch((e) => {
        if (live && !controller.signal.aborted) {
          setError(formatError(e, '无法准备重发'))
        }
      })
      .finally(() => {
        if (live) setPreviewLoading(false)
      })
    return () => {
      live = false
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, isolation, message.run_id, uncertain])

  async function reconcile() {
    setBusy(true)
    setError('')
    try {
      const state = await workflow(threadId, '')
      const op = state.operations.find((item: {id: string}) => item.id === operationId)
      if (op?.status === 'completed' && typeof op.result?.thread_id === 'string') {
        setResultThread(op.result.thread_id)
        setUncertain(false)
        sessionStorage.setItem(
          key,
          JSON.stringify({operationId, text, resultThread: op.result.thread_id}),
        )
      } else {
        setError(
          op
            ? `操作尚未确认：${op.error || op.status}`
            : '未查到上次操作回执，请稍后重试或新建聊天。',
        )
      }
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(false)
    }
  }

  async function submit() {
    if (!canSubmit || busy || uncertain) return
    setBusy(true)
    setError('')
    let forked = resultThread
    try {
      const activePreview =
        preview ?? (await workflow(threadId, '/preview', {request}))
      const files = await copyFiles({projectId, threadId}, message.attachments || [])
      if (!forked) {
        sessionStorage.setItem(key, JSON.stringify({operationId, text}))
        setUncertain(true)
        const result = await workflow(threadId, '', {
          request,
          operation_id: operationId,
          digest: activePreview.digest,
          reviewed: true,
        })
        forked = result.thread_id
        setResultThread(forked)
        sessionStorage.setItem(key, JSON.stringify({operationId, text, resultThread: forked}))
        setUncertain(false)
      }
      const attachments = files.length
        ? await uploadAttachments({projectId, threadId: forked}, files)
        : []
      await onPrepared(
        forked,
        text,
        attachments.map(({id}) => ({id})),
      )
      sessionStorage.removeItem(key)
    } catch (e) {
      setError(formatError(e, '重发失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogSurface
      open
      title={regenerate ? '重新生成回复' : '编辑并重发'}
      closeLabel="关闭"
      busy={busy}
      onClose={onClose}
      className="message-retry-dialog"
    >
      <div className="message-retry-body">
        <p className="message-retry-hint">
          将从这一轮之前创建新分支并发送，原对话内容与文件保持不变。
          {message.attachments?.length ? `（保留 ${message.attachments.length} 个附件）` : ''}
        </p>
        <textarea
          ref={textareaRef}
          className="settings-textarea"
          aria-label="重发的任务"
          disabled={busy}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (
              (e.metaKey || e.ctrlKey) &&
              e.key === 'Enter' &&
              !e.nativeEvent.isComposing &&
              canSubmit &&
              !busy &&
              !uncertain
            ) {
              e.preventDefault()
              void submit()
            }
          }}
          rows={5}
          maxLength={100000}
        />
        {error ? (
          <p className="settings-error" role="alert" style={{margin: 0}}>
            {error}
          </p>
        ) : null}
        <footer className="surface-confirm-footer">
          <button type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          {uncertain ? (
            <button
              type="button"
              className="surface-btn--primary"
              disabled={busy}
              onClick={() => void reconcile()}
            >
              {busy ? '核对中…' : '核对状态'}
            </button>
          ) : (
            <button
              type="button"
              className="surface-btn--primary"
              disabled={busy || previewLoading || !canSubmit}
              onClick={() => void submit()}
            >
              {busy
                ? '正在准备…'
                : previewLoading
                  ? '准备中…'
                  : regenerate
                    ? '重新生成'
                    : '重新发送'}
            </button>
          )}
        </footer>
      </div>
    </DialogSurface>
  )
}
