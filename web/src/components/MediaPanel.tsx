import { ChevronDown, Image as ImageIcon, Mic, Square, Volume2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { devApi, devBody, type DevScope } from '../lib/developer'
import { subscribeSharedGlobalEvents } from '../lib/global-events'
import { uploadAttachments } from '../lib/attachments'
import { AttachmentList } from './Attachments'
import { ConfirmDialog } from './InteractionSurface'
import { MEDIA_CHANGED, mediaConfiguration, type MediaConfiguration } from './MediaSettings'
import { formatError } from '../lib/errors'
import '../media.css'
import { acquireVoiceLease, ownsVoiceLease, releaseVoiceLease } from '../lib/voice-lease'

type Receipt = {
  id: string
  request_id: string
  kind: string
  status: string
  error?: string
  deleted?: boolean
  result?: { text?: string; data?: string; mime_type?: string; attachment?: { id: string } }
}
type Props = {
  projectId: string
  threadId: string | null
  disabled: boolean
  onTranscript: (text: string) => void
  onReference: (text: string, attachments?: { id: string }[]) => void
  assistantText?: string
  embedded?: boolean
  visible?: boolean
}

async function base64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(Error('无法读取媒体文件'))
    reader.readAsDataURL(blob)
  })
}

async function identifier(project: string, thread: string, request: string) {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${project}:${thread}:${request}`)),
    ),
  ]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
}

function AudioResult({ data }: { data?: string }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (!data) {
      setUrl('')
      return
    }
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    const nextUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
    setUrl(nextUrl)
    return () => URL.revokeObjectURL(nextUrl)
  }, [data])
  return url ? <audio controls preload="metadata" src={url} aria-label="AI生成的语音" style={{ width: '100%' }} /> : null
}

export function MediaPanel({
  projectId,
  threadId,
  disabled,
  onTranscript,
  onReference,
  assistantText,
  embedded = false,
  visible = true,
}: Props) {
  const scope: DevScope = { projectId, threadId }
  const [open, setOpen] = useState(embedded)
  const [config, setConfig] = useState<MediaConfiguration>()
  const [root, setRoot] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [activeId, setActiveId] = useState('')
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [recording, setRecording] = useState(false)
  const [audio, setAudio] = useState<{ blob: Blob; duration: number; url: string }>()
  const [speech, setSpeech] = useState('')
  const [prompt, setPrompt] = useState('')
  const [image, setImage] = useState<{ id: string }>()
  const [chosen, setChosen] = useState<Receipt>()
  const [deletingReceipt, setDeletingReceipt] = useState<Receipt | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const panel = useRef<HTMLElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const microphoneLease = useRef<string | undefined>(undefined)
  const releaseMicrophone = (generation = microphoneLease.current) => {
    if (!generation) return
    if (microphoneLease.current === generation) microphoneLease.current = undefined
    void releaseVoiceLease('dictation', generation)
  }
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const alive = useRef(true)
  const working = useRef(false)
  const recordEpoch = useRef(0)
  const operationEpoch = useRef(0)
  const activeOperation = useRef<{ id: string; cancelled: boolean; sent: boolean } | undefined>(undefined)

  function stopRecording() {
    recordEpoch.current++
    clearTimeout(timer.current)
    const previous = recorder.current
    recorder.current = null
    const selected = stream.current
    stream.current = null
    if (previous?.state === 'recording') previous.stop()
    selected?.getTracks().forEach((track) => track.stop())
    releaseMicrophone()
  }

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stopRecording()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    return () => {
      if (audio) URL.revokeObjectURL(audio.url)
    }
  }, [audio])

  useEffect(() => {
    if (!visible) {
      stopRecording()
      setRecording(false)
      for (const el of panel.current?.querySelectorAll('audio') || []) el.pause()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  useEffect(() => {
    if (disabled) {
      stopRecording()
      setRecording(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled])

  useEffect(() => {
    stopRecording()
    operationEpoch.current++
    working.current = false
    setBusy(false)
    setActiveId('')
    setRecording(false)
    setChosen(undefined)
    setImage(undefined)
    setAudio(undefined)
    setRoot('')
    setReceipts([])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, threadId])

  useEffect(() => {
    if (!open || !visible) return
    let live = true
    const refresh = () => {
      void Promise.all([mediaConfiguration(), devApi(scope, 'media')])
        .then(([cfg, view]) => {
          if (live) {
            setConfig(cfg)
            setRoot(view.root)
            setFingerprint(view.project_fingerprint)
            setReceipts(view.operations)
          }
        })
        .catch((err) => {
          if (live) setError(formatError(err))
        })
    }
    const refreshReceipts = () => {
      if (document.visibilityState === 'hidden') return
      void devApi(scope, 'media')
        .then((view) => {
          if (live) setReceipts(view.operations)
        })
        .catch(() => {})
    }
    refresh()
    window.addEventListener(MEDIA_CHANGED, refresh)
    const unsubscribe = subscribeSharedGlobalEvents({
      onEvent(event) {
        if (
          event.kind === 'runs_changed' ||
          event.kind === 'attention_changed' ||
          event.kind === 'resync_required'
        ) {
          refreshReceipts()
        }
      },
    })
    const poll = window.setInterval(refreshReceipts, 5000)
    return () => {
      live = false
      clearInterval(poll)
      unsubscribe()
      window.removeEventListener(MEDIA_CHANGED, refresh)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, visible, projectId, threadId])

  async function loadAudio(file: File) {
    const epoch = operationEpoch.current
    if (file.size > 10_000_000) throw Error('录音最多 10 MB')
    const url = URL.createObjectURL(file)
    try {
      const element = new Audio()
      element.preload = 'metadata'
      const duration = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('无法确定录音长度')), 5000)
        element.onloadedmetadata = () => {
          clearTimeout(timeout)
          resolve(element.duration)
        }
        element.onerror = () => {
          clearTimeout(timeout)
          reject(Error('录音文件无法解码'))
        }
        element.src = url
      })
      element.removeAttribute('src')
      element.load()
      if (!Number.isFinite(duration) || duration <= 0 || duration > 60) {
        throw Error('请选择不超过 60 秒的录音')
      }
      if (!alive.current || epoch !== operationEpoch.current) {
        URL.revokeObjectURL(url)
        return
      }
      setAudio({ blob: file, duration, url })
    } catch (err) {
      URL.revokeObjectURL(url)
      throw err
    }
  }

  async function record() {
    if (disabled || working.current || !config?.transcription_enabled) return
    if (ownsVoiceLease()) {
      setError('麦克风正在使用中，请先结束语音输入或会话')
      return
    }
    const epoch = ++recordEpoch.current
    let selected: MediaStream | undefined
    let next: MediaRecorder | undefined
    let generation: string | undefined
    const releaseCaptured = () => {
      if (generation) releaseMicrophone(generation)
    }
    try {
      if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
        throw Error('当前环境不支持录音，可上传录音文件')
      }
      const lease = await acquireVoiceLease(
        { projectId, threadId: threadId || '', root, projectFingerprint: fingerprint },
        async () => {
          if (epoch === recordEpoch.current) {
            stopRecording()
            if (alive.current) setRecording(false)
          } else {
            if (next?.state === 'recording') next.stop()
            selected?.getTracks().forEach((track) => track.stop())
            releaseCaptured()
          }
        },
        'dictation',
      )
      generation = lease.generation
      if (!alive.current || epoch !== recordEpoch.current) {
        releaseCaptured()
        return
      }
      microphoneLease.current = generation
      selected = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!alive.current || epoch !== recordEpoch.current) {
        selected.getTracks().forEach((track) => track.stop())
        releaseCaptured()
        return
      }
      const capture = selected
      stream.current = capture
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((type) =>
        MediaRecorder.isTypeSupported(type),
      )
      const current = new MediaRecorder(capture, mime ? { mimeType: mime } : undefined)
      next = current
      const parts: BlobPart[] = []
      let size = 0
      let failed = false
      const started = performance.now()
      const isCurrent = () =>
        alive.current && recorder.current === current && epoch === recordEpoch.current
      current.onerror = () => {
        failed = true
        capture.getTracks().forEach((track) => track.stop())
        if (!isCurrent()) {
          releaseCaptured()
          return
        }
        clearTimeout(timer.current)
        releaseCaptured()
        setRecording(false)
        setError('录音设备中断，请重新录制')
      }
      current.ondataavailable = (event) => {
        if (!isCurrent()) return
        size += event.data.size
        parts.push(event.data)
        if (size > 10_000_000 && current.state === 'recording') current.stop()
      }
      current.onstop = () => {
        capture.getTracks().forEach((track) => track.stop())
        releaseCaptured()
        if (!isCurrent()) return
        clearTimeout(timer.current)
        setRecording(false)
        if (failed) return
        if (size > 10_000_000) {
          setError('录音超过 10 MB，请重新录制')
          return
        }
        const blob = new Blob(parts, { type: current.mimeType })
        setAudio({
          blob,
          duration: Math.min(60, (performance.now() - started) / 1000),
          url: URL.createObjectURL(blob),
        })
      }
      recorder.current = current
      current.start(250)
      setRecording(true)
      setError('')
      timer.current = setTimeout(() => {
        if (current.state === 'recording') current.stop()
      }, 60000)
    } catch (err) {
      selected?.getTracks().forEach((track) => track.stop())
      releaseCaptured()
      if (!alive.current || epoch !== recordEpoch.current) return
      clearTimeout(timer.current)
      setRecording(false)
      setError(formatError(err))
    }
  }

  async function invoke(kind: 'transcribe' | 'speech' | 'generate' | 'edit') {
    if (!threadId || !root || disabled || working.current) return
    const epoch = operationEpoch.current
    working.current = true
    setBusy(true)
    setError('')
    try {
      const request_id = crypto.randomUUID()
      const id = await identifier(projectId, threadId, request_id)
      const operation = { id, cancelled: false, sent: false }
      activeOperation.current = operation
      setActiveId(id)
      const body: Record<string, unknown> = { root, confirmed: true, request_id }
      if (kind === 'transcribe') {
        if (!audio) throw Error('请先录制或上传录音')
        body.data = await base64(audio.blob)
        body.mime_type = audio.blob.type.split(';')[0]
        body.duration_seconds = audio.duration
      } else if (kind === 'speech') {
        body.text = speech
      } else {
        body.prompt = prompt
        if (kind === 'edit') {
          if (!image) throw Error('请选择要编辑的图片')
          body.attachment_id = image.id
        }
      }
      if (operation.cancelled || epoch !== operationEpoch.current || !alive.current) {
        throw Error('已在发送请求前停止')
      }
      operation.sent = true
      const receipt: Receipt = await devApi(scope, `media/${kind}`, devBody(scope, body))
      if (alive.current && epoch === operationEpoch.current) {
        setChosen(receipt)
        setReceipts((current) => [...current.filter((item) => item.id !== receipt.id), receipt])
        if (receipt.status !== 'completed') {
          setError(receipt.error || '媒体请求尚未完成')
        }
      }
    } catch (err) {
      if (alive.current && epoch === operationEpoch.current) setError(formatError(err))
    } finally {
      if (epoch === operationEpoch.current) {
        working.current = false
        if (alive.current) {
          setBusy(false)
          setActiveId('')
        }
      }
    }
  }

  async function cancel(id: string) {
    const epoch = operationEpoch.current
    const operation = activeOperation.current
    if (operation?.id === id) {
      operation.cancelled = true
      if (!operation.sent) {
        setError('已在发送请求前停止')
        return
      }
    }
    try {
      for (let attempt = 0; attempt < 40; attempt++) {
        const view = await devApi(scope, 'media')
        if ((view.operations as Receipt[]).some((receipt) => receipt.id === id)) break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      await devApi(scope, `media/${id}/cancel`, devBody(scope, {}))
      if (alive.current && epoch === operationEpoch.current) setError('已请求停止')
    } catch (err) {
      if (alive.current && epoch === operationEpoch.current) setError(formatError(err))
    }
  }

  async function read(receipt: Receipt) {
    const epoch = operationEpoch.current
    try {
      const result = await devApi(scope, `media/${receipt.id}`)
      if (alive.current && epoch === operationEpoch.current) setChosen(result)
    } catch (err) {
      if (alive.current && epoch === operationEpoch.current) setError(formatError(err))
    }
  }

  async function remove(receipt: Receipt) {
    if (deletingId === receipt.id) return
    const epoch = operationEpoch.current
    setDeletingId(receipt.id)
    setDeletingReceipt(null)
    try {
      const result = await devApi(scope, `media/${receipt.id}/delete`, devBody(scope, {}))
      if (alive.current && epoch === operationEpoch.current) {
        setReceipts((current) => current.map((item) => (item.id === receipt.id ? result : item)))
        if (chosen?.id === receipt.id) setChosen(undefined)
      }
    } catch (err) {
      if (alive.current && epoch === operationEpoch.current) setError(formatError(err))
    } finally {
      if (alive.current && epoch === operationEpoch.current) {
        setDeletingId((current) => (current === receipt.id ? null : current))
      }
    }
  }

  async function chooseImage(file: File) {
    const epoch = operationEpoch.current
    try {
      const items = await uploadAttachments(scope, [file])
      if (alive.current && epoch === operationEpoch.current) setImage(items[0])
    } catch (err) {
      if (alive.current && epoch === operationEpoch.current) setError(formatError(err))
    }
  }

  const controlsDisabled = disabled || busy || !threadId || !root
  const anyEnabled = Boolean(
    config?.transcription_enabled ||
      config?.speech_enabled ||
      config?.image_generation_enabled ||
      config?.image_edit_enabled,
  )

  return (
    <section ref={panel} className="media-panel" aria-label="语音和图片操作">
      {!embedded ? (
        <button
          type="button"
          className="settings-button settings-button--toolbar"
          aria-expanded={open}
          onClick={() => {
            if (open) {
              stopRecording()
              setRecording(false)
            }
            setOpen((value) => !value)
          }}
        >
          {recording ? '录音中 · 语音 / 图片' : '语音 / 图片'}
        </button>
      ) : null}
      {open ? (
        <div className="settings-sections" style={{ gap: 14 }}>
          {!threadId ? (
            <p className="surface-empty">请先创建或打开一个聊天后再使用语音与图片工具。</p>
          ) : config && !anyEnabled ? (
            <div className="settings-row-group">
              <div className="settings-row">
                <div className="settings-row-label">
                  <div>尚未开启语音或图片能力</div>
                  <small>请前往「设置 → 语音与图片」按需开启语音转写、朗读或图像生成。</small>
                </div>
              </div>
            </div>
          ) : (
            <>
              {config?.transcription_enabled ? (
                <div className="settings-row-group">
                  <div className="settings-row settings-row--stack">
                    <div className="settings-row-label">
                      <div>
                        <Mic size={14} /> 录音转写
                      </div>
                      <small>录制或上传 60 秒内音频并转为文字</small>
                    </div>
                    <div className="settings-actions" style={{ marginTop: 0 }}>
                      {recording ? (
                        <button
                          type="button"
                          className="settings-button settings-button--danger settings-button--toolbar"
                          onClick={() => recorder.current?.stop()}
                        >
                          <Square size={12} fill="currentColor" /> 结束录音
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="settings-button settings-button--toolbar"
                          disabled={controlsDisabled}
                          onClick={() => void record()}
                        >
                          <Mic size={13} /> 开始录音
                        </button>
                      )}
                      <button
                        type="button"
                        className="settings-button settings-button--toolbar"
                        disabled={controlsDisabled || recording}
                        onClick={() => audioInputRef.current?.click()}
                      >
                        选择音频文件
                      </button>
                      <input
                        ref={audioInputRef}
                        type="file"
                        hidden
                        accept="audio/webm,audio/wav,audio/mpeg,audio/ogg,audio/mp4"
                        onChange={(event) => {
                          const file = event.target.files?.[0]
                          event.target.value = ''
                          if (file) void loadAudio(file).catch((err) => setError(formatError(err)))
                        }}
                      />
                      <button
                        type="button"
                        className="settings-button settings-button--primary settings-button--toolbar"
                        disabled={controlsDisabled || !audio || recording}
                        onClick={() => void invoke('transcribe')}
                      >
                        转为文字
                      </button>
                    </div>
                    {audio ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <audio controls src={audio.url} aria-label="录音预览" style={{ flex: 1 }} />
                        <small style={{ color: 'var(--muted)' }}>{audio.duration.toFixed(1)} 秒</small>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {config?.speech_enabled ? (
                <div className="settings-row-group">
                  <div className="settings-row settings-row--stack">
                    <div className="settings-row-label">
                      <div>
                        <Volume2 size={14} /> 语音朗读
                      </div>
                    </div>
                    <textarea
                      className="settings-textarea"
                      style={{ minHeight: 72 }}
                      aria-label="朗读文字"
                      placeholder="输入需要朗读的文字…"
                      disabled={controlsDisabled}
                      value={speech}
                      maxLength={4000}
                      onChange={(event) => setSpeech(event.target.value)}
                    />
                    <div className="settings-actions" style={{ marginTop: 0 }}>
                      {assistantText ? (
                        <button
                          type="button"
                          className="settings-button settings-button--toolbar"
                          disabled={controlsDisabled}
                          onClick={() => setSpeech(assistantText.slice(0, 4000))}
                        >
                          填入最新回复
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="settings-button settings-button--primary settings-button--toolbar"
                        disabled={controlsDisabled || !speech.trim()}
                        onClick={() => void invoke('speech')}
                      >
                        生成语音
                      </button>
                    </div>
                  </div>
                </div>
              ) : null}

              {config?.image_generation_enabled || config?.image_edit_enabled ? (
                <div className="settings-row-group">
                  <div className="settings-row settings-row--stack">
                    <div className="settings-row-label">
                      <div>
                        <ImageIcon size={14} /> 图片生成与编辑
                      </div>
                    </div>
                    <textarea
                      className="settings-textarea"
                      style={{ minHeight: 72 }}
                      aria-label="图片描述"
                      placeholder="描述你想生成的图片，或对所选图片的修改要求…"
                      disabled={controlsDisabled}
                      value={prompt}
                      maxLength={4000}
                      onChange={(event) => setPrompt(event.target.value)}
                    />
                    {image ? (
                      <AttachmentList scope={scope} items={[image]} onRemove={() => setImage(undefined)} />
                    ) : null}
                    <div className="settings-actions" style={{ marginTop: 0 }}>
                      {config?.image_edit_enabled ? (
                        <>
                          <button
                            type="button"
                            className="settings-button settings-button--toolbar"
                            disabled={controlsDisabled}
                            onClick={() => imageInputRef.current?.click()}
                          >
                            选择参考图
                          </button>
                          <input
                            ref={imageInputRef}
                            type="file"
                            hidden
                            accept="image/png,image/jpeg"
                            onChange={(event) => {
                              const file = event.target.files?.[0]
                              event.target.value = ''
                              if (file) void chooseImage(file)
                            }}
                          />
                        </>
                      ) : null}
                      {config?.image_generation_enabled ? (
                        <button
                          type="button"
                          className="settings-button settings-button--primary settings-button--toolbar"
                          disabled={controlsDisabled || !prompt.trim()}
                          onClick={() => void invoke('generate')}
                        >
                          生成图片
                        </button>
                      ) : null}
                      {config?.image_edit_enabled ? (
                        <button
                          type="button"
                          className="settings-button settings-button--toolbar"
                          disabled={controlsDisabled || !image || !prompt.trim()}
                          onClick={() => void invoke('edit')}
                        >
                          编辑图片
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}
            </>
          )}

          {busy ? (
            <button
              type="button"
              className="settings-button settings-button--danger settings-button--toolbar"
              disabled={!activeId}
              onClick={() => void cancel(activeId)}
            >
              停止请求
            </button>
          ) : null}

          {chosen?.status === 'completed' && !chosen.deleted ? (
            <section className="settings-row-group" aria-label="媒体结果">
              <div className="settings-row settings-row--stack">
                {chosen.result?.text ? (
                  <>
                    <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 13 }}>{chosen.result.text}</pre>
                    <button
                      type="button"
                      className="settings-button settings-button--primary settings-button--toolbar"
                      style={{ alignSelf: 'flex-start' }}
                      disabled={disabled}
                      onClick={() => onTranscript(chosen.result!.text!)}
                    >
                      填入输入框
                    </button>
                  </>
                ) : null}
                <AudioResult data={chosen.result?.data} />
                {chosen.result?.attachment ? (
                  <>
                    <AttachmentList scope={scope} items={[chosen.result.attachment]} />
                    <button
                      type="button"
                      className="settings-button settings-button--primary settings-button--toolbar"
                      style={{ alignSelf: 'flex-start' }}
                      disabled={disabled}
                      onClick={() =>
                        onReference('请结合生成的图片继续处理。', [chosen.result!.attachment!])
                      }
                    >
                      添加到聊天
                    </button>
                  </>
                ) : null}
              </div>
            </section>
          ) : null}

          {error ? (
            <p className="settings-error" role="alert" style={{ margin: 0 }}>
              {error}
            </p>
          ) : null}

          {receipts.length > 0 ? (
            <details className="settings-disclosure">
              <summary>
                <div className="settings-disclosure-title">
                  <span>历史记录（{receipts.length}）</span>
                </div>
                <ChevronDown size={15} className="settings-disclosure-chevron" />
              </summary>
              <div className="settings-disclosure-body" style={{ padding: 0 }}>
                {receipts.map((receipt) => (
                  <div className="settings-row" key={receipt.id}>
                    <div className="settings-row-label">
                      <div>
                        <span>{receipt.kind}</span>
                        <span className="settings-badge">{receipt.status}</span>
                        {receipt.deleted ? <span className="settings-badge">已删除</span> : null}
                      </div>
                    </div>
                    <div className="settings-row-control" style={{ minWidth: 'auto' }}>
                      <button
                        type="button"
                        className="settings-button settings-button--toolbar"
                        disabled={busy || deletingId === receipt.id}
                        onClick={() => void read(receipt)}
                      >
                        查看
                      </button>
                      {receipt.status === 'sent' ? (
                        <button
                          type="button"
                          className="settings-button settings-button--toolbar"
                          disabled={deletingId === receipt.id}
                          onClick={() => void cancel(receipt.id)}
                        >
                          停止
                        </button>
                      ) : !receipt.deleted ? (
                        <button
                          type="button"
                          className="settings-button settings-button--danger settings-button--toolbar"
                          disabled={disabled || busy || deletingId === receipt.id}
                          onClick={() => setDeletingReceipt(receipt)}
                        >
                          {deletingId === receipt.id ? '删除中…' : '删除'}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            </details>
          ) : null}

          <ConfirmDialog
            open={Boolean(deletingReceipt)}
            title="删除媒体结果？"
            message="删除后将无法再读取对应的本地媒体文件。"
            confirmLabel="删除"
            danger
            busy={Boolean(deletingId)}
            onCancel={() => setDeletingReceipt(null)}
            onConfirm={() => {
              if (deletingReceipt) void remove(deletingReceipt)
            }}
          />
        </div>
      ) : null}
    </section>
  )
}
