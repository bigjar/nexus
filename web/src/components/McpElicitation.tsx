import {useEffect, useRef, useState} from 'react'
import type {ElicitationField, ElicitationRequest} from '../types'
import {elicitationApi} from '../lib/stream'
import {formatError} from '../lib/errors'
import './McpElicitation.css'

type Draft = Record<string, unknown>

const initial = (r: ElicitationRequest): Draft => ({
  ...Object.fromEntries(
    Object.entries(r.schema?.properties || {})
      .filter(([, f]) => f.default !== undefined)
      .map(([key, f]) => [key, f.default]),
  ),
  ...r.draft,
})

const cacheKey = (r: ElicitationRequest) => `workbench-mcp-form:${r.runId}:${r.id}`

const sameDraft = (a: Draft, b: Draft) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]))

function cached(r: ElicitationRequest): Draft | undefined {
  try {
    const item = JSON.parse(sessionStorage.getItem(cacheKey(r)) || 'null')
    const expiresMs = Date.parse(r.expiresAt)
    const notExpired = !Number.isFinite(expiresMs) || Date.now() < expiresMs
    if (
      item &&
      (item.revision === r.revision ||
        (item.revision + 1 === r.revision && item.saving && sameDraft(item.saving, r.draft))) &&
      item.expiresAt === r.expiresAt &&
      notExpired
    ) {
      return item.values
    }
  } catch {
    /* ignore storage errors */
  }
  return undefined
}

function content(request: ElicitationRequest, draft: Draft) {
  const result: Draft = {}
  for (const [key, field] of Object.entries(request.schema?.properties || {})) {
    const value = draft[key]
    if (value === undefined) continue
    result[key] = ['number', 'integer'].includes(field.type) ? Number(value) : value
  }
  return result
}

function isFieldValid(field: ElicitationField, value: unknown, required: boolean): boolean {
  if (field.type === 'array') {
    const list = Array.isArray(value) ? value : []
    if (field.maxItems !== undefined && list.length > field.maxItems) return false
    if (required) {
      if (!Array.isArray(value)) return false
      const min = field.minItems ?? 1
      if (list.length < min) return false
    } else if (Array.isArray(value) && value.length > 0 && field.minItems !== undefined) {
      if (list.length < field.minItems) return false
    }
    return true
  }
  if (!required) return true
  if (value === undefined || value === null) return false
  if (field.type === 'string') {
    return typeof value === 'string' && value.trim().length > 0
  }
  if (field.type === 'number' || field.type === 'integer') {
    return value !== '' && Number.isFinite(Number(value))
  }
  return true
}

export function McpElicitationCard({
  request,
  onResolved,
}: {
  request: ElicitationRequest
  onResolved: () => void
}) {
  const [values, setValues] = useState<Draft>(() => cached(request) || initial(request))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [now, setNow] = useState(Date.now)
  const current = useRef(values)
  const dirty = useRef(cached(request) !== undefined)
  const revision = useRef(request.revision)
  const flight = useRef<Promise<void> | null>(null)
  const alive = useRef(true)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saving = useRef<Draft | undefined>(undefined)
  const form = useRef<HTMLFormElement>(null)

  const expiresMs = Date.parse(request.expiresAt)
  const hasValidExpiry = Number.isFinite(expiresMs)
  const expired = hasValidExpiry && now >= expiresMs
  const remainingSeconds = hasValidExpiry ? Math.max(0, Math.ceil((expiresMs - now) / 1000)) : null

  useEffect(() => {
    alive.current = true
    if (dirty.current) {
      timer.current = setTimeout(() => void flush().catch((e) => setError(formatError(e))), 200)
    }
    const clock = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      alive.current = false
      clearInterval(clock)
      clearTimeout(timer.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (request.revision > revision.current && !dirty.current) {
      revision.current = request.revision
      current.current = initial(request)
      setValues(current.current)
    }
  }, [request])

  function cache() {
    try {
      if (dirty.current) {
        sessionStorage.setItem(
          cacheKey(request),
          JSON.stringify({
            revision: revision.current,
            expiresAt: request.expiresAt,
            values: current.current,
            saving: saving.current,
          }),
        )
      } else {
        sessionStorage.removeItem(cacheKey(request))
      }
    } catch {
      /* ignore storage errors */
    }
  }

  async function flush() {
    clearTimeout(timer.current)
    if (flight.current) await flight.current
    if (!dirty.current) return
    const save = async () => {
      while (dirty.current) {
        const snapshot = current.current
        saving.current = snapshot
        cache()
        if (alive.current) setStatus('正在保存表单…')
        const result = await elicitationApi(request, 'PATCH', {
          revision: revision.current,
          data: snapshot,
        })
        revision.current = result.revision
        saving.current = undefined
        if (snapshot === current.current) dirty.current = false
        cache()
        if (alive.current) setStatus(dirty.current ? '正在保存表单…' : '表单草稿已保存')
      }
    }
    const promise = save()
    flight.current = promise
    try {
      await promise
    } finally {
      if (flight.current === promise) flight.current = null
    }
  }

  function update(key: string, value: unknown) {
    const next = {...current.current}
    if (value === undefined) delete next[key]
    else next[key] = value
    current.current = next
    dirty.current = true
    cache()
    setValues(next)
    setError('')
    clearTimeout(timer.current)
    timer.current = setTimeout(
      () =>
        void flush().catch((e) => {
          if (alive.current) {
            setStatus('表单草稿未保存')
            setError(formatError(e))
          }
        }),
      200,
    )
  }

  async function reply(action: 'accept' | 'decline' | 'cancel') {
    if (busy || expired) return
    if (action === 'accept' && !form.current?.reportValidity()) return
    setBusy(true)
    setError('')
    try {
      if (action === 'accept') await flush()
      await elicitationApi(request, 'POST', {
        action,
        ...(action === 'accept' && request.mode === 'form'
          ? {content: content(request, current.current)}
          : {}),
      })
      try {
        sessionStorage.removeItem(cacheKey(request))
      } catch {
        /* ignore */
      }
      onResolved()
    } catch (e) {
      if (alive.current) setError(formatError(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  async function refreshStatus(skipConfirm = false) {
    if (!skipConfirm && !window.confirm('重新读取会替换当前表单草稿。继续？')) return
    setBusy(true)
    setError('')
    try {
      const result = await elicitationApi(request, 'GET')
      if (result.status !== 'pending') {
        try {
          sessionStorage.removeItem(cacheKey(request))
        } catch {
          /* ignore */
        }
        onResolved()
        return
      }
      revision.current = result.revision
      dirty.current = false
      saving.current = undefined
      current.current = initial({...request, draft: result.draft})
      cache()
      if (alive.current) {
        setValues(current.current)
        setStatus('已刷新表单状态')
      }
    } catch (e) {
      if (alive.current) setError(formatError(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const fields = Object.entries(request.schema?.properties || {})
  const requiredSet = new Set(request.schema?.required || [])
  const complete = fields.every(([key, field]) =>
    isFieldValid(field, values[key], requiredSet.has(key)),
  )

  return (
    <form
      ref={form}
      className={`question-card mcp-elicitation-card ${request.mode === 'url' ? 'approval-card' : ''}`}
      aria-label={`MCP请求 ${request.connector.name || request.connector.id}`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
          e.preventDefault()
        }
      }}
      onSubmit={(e) => {
        e.preventDefault()
        void reply('accept')
      }}
    >
      <header>
        <strong>
          {request.connector.name || request.connector.id} ·{' '}
          {request.mode === 'form' ? '填写信息' : '确认操作'}
        </strong>
        {expired ? (
          <small>已超时</small>
        ) : remainingSeconds !== null ? (
          <small>剩余 {remainingSeconds} 秒</small>
        ) : null}
      </header>
      <p>{request.message}</p>
      <small>信息将返回此 MCP 服务；此回复不会批准其他工具操作。</small>
      {request.mode === 'url' ? (
        <a href={request.url} target="_blank" rel="noopener noreferrer">
          打开服务页面：{request.url}
        </a>
      ) : (
        fields.map(([key, field]) => {
          const isRequired = requiredSet.has(key)
          return (
            <fieldset key={key} disabled={busy || expired}>
              <legend>
                {field.title || key}
                {isRequired ? ' *' : ''}
              </legend>
              {field.description ? <p>{field.description}</p> : null}
              <Field
                name={key}
                field={field}
                value={values[key]}
                required={isRequired}
                onChange={(value) => update(key, value)}
              />
            </fieldset>
          )
        })
      )}
      {error ? <p role="alert">{error}</p> : null}
      {status ? <small role="status">{status}</small> : null}
      <div className="approval-actions">
        {expired ? (
          <>
            <button type="button" disabled={busy} onClick={() => void refreshStatus(true)}>
              {busy ? '刷新中…' : '刷新状态'}
            </button>
            <button type="button" disabled={busy} onClick={onResolved}>
              关闭
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={() => void reply('cancel')}>
              取消请求
            </button>
            <button type="button" disabled={busy} onClick={() => void reply('decline')}>
              拒绝提供
            </button>
            <button
              className="approve-button"
              type="submit"
              disabled={busy || !complete}
            >
              {busy ? '提交中…' : request.mode === 'form' ? '提交表单' : '确认已完成'}
            </button>
            {error && request.mode === 'form' ? (
              <button type="button" disabled={busy} onClick={() => void refreshStatus(false)}>
                重新读取表单草稿
              </button>
            ) : null}
          </>
        )}
      </div>
    </form>
  )
}

function Field({
  name,
  field,
  value,
  required,
  onChange,
}: {
  name: string
  field: ElicitationField
  value: unknown
  required?: boolean
  onChange: (value: unknown) => void
}) {
  const label = field.title || name
  if (field.type === 'boolean') {
    return (
      <select
        aria-label={label}
        required={required}
        value={value === undefined ? '' : String(value)}
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === 'true')}
      >
        <option value="">请选择</option>
        <option value="true">是</option>
        <option value="false">否</option>
      </select>
    )
  }
  if (field.type === 'array') {
    const selected = Array.isArray(value) ? value : []
    const maxItems = field.maxItems
    const atLimit = maxItems !== undefined && selected.length >= maxItems
    return (
      <div className="question-options">
        {field.items?.enum.map((item, index) => {
          const checked = selected.includes(item)
          return (
            <label key={item}>
              <input
                type="checkbox"
                aria-label={`${label}：${field.items?.enumNames?.[index] || item}`}
                checked={checked}
                disabled={!checked && atLimit}
                onChange={(e) => {
                  const next = e.target.checked
                    ? [...selected, item]
                    : selected.filter((v) => v !== item)
                  if (maxItems !== undefined && next.length > maxItems) return
                  onChange(next)
                }}
              />
              {field.items?.enumNames?.[index] || item}
            </label>
          )
        })}
        {maxItems !== undefined ? (
          <small>
            已选 {selected.length} / 最多 {maxItems} 项
          </small>
        ) : null}
      </div>
    )
  }
  if (field.enum) {
    return (
      <select
        aria-label={label}
        required={required}
        value={value === undefined ? '' : String(field.enum.indexOf(String(value)) + 1)}
        onChange={(e) =>
          onChange(e.target.value === '' ? undefined : field.enum?.[Number(e.target.value) - 1])
        }
      >
        <option value="">请选择</option>
        {field.enum.map((v, i) => (
          <option key={v} value={String(i + 1)}>
            {field.enumNames?.[i] || v}
          </option>
        ))}
      </select>
    )
  }
  return (
    <input
      aria-label={label}
      required={required}
      type={
        ['number', 'integer'].includes(field.type)
          ? 'number'
          : field.format === 'email'
            ? 'email'
            : field.format === 'date'
              ? 'date'
              : 'text'
      }
      step={field.type === 'integer' ? 1 : 'any'}
      min={field.minimum}
      max={field.maximum}
      minLength={field.minLength}
      maxLength={Math.min(field.maxLength ?? 4000, 4000)}
      value={String(value ?? '')}
      onChange={(e) =>
        onChange(e.target.value === '' && field.type !== 'string' ? undefined : e.target.value)
      }
    />
  )
}
