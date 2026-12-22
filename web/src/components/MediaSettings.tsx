import {ChevronDown, Eye, EyeOff} from 'lucide-react'
import {useEffect, useState} from 'react'
import {formatError} from '../lib/errors'
import {MemorySwitch, SettingsRow} from './LocalMemory'
import '../media.css'

export type MediaConfiguration = {
  base_url: string | null
  has_api_key: boolean
  transcription_enabled: boolean
  speech_enabled: boolean
  image_generation_enabled: boolean
  image_edit_enabled: boolean
  realtime_enabled?: boolean
  realtime_model?: string
  realtime_max_seconds?: number | null
  transcription_model: string
  speech_model: string
  image_model: string
  voice: string
  image_response_format: boolean
}

export const MEDIA_CHANGED = 'nexus:media-settings-changed'

export async function mediaConfiguration(): Promise<MediaConfiguration> {
  const response = await fetch('/api/runtime/media-settings')
  const value = await response.json()
  if (!response.ok) throw Error(value.detail || '无法读取媒体服务配置')
  return value
}

export function MediaSettings({disabled = false}: {disabled?: boolean}) {
  const [value, setValue] = useState<MediaConfiguration>()
  const [saved, setSaved] = useState<MediaConfiguration>()
  const [maxSecondsDraft, setMaxSecondsDraft] = useState('300')
  const [key, setKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let live = true
    setLoading(true)
    setError('')
    void mediaConfiguration()
      .then(v => {
        if (!live) return
        setValue(v)
        setSaved(v)
        setMaxSecondsDraft(String(v.realtime_max_seconds ?? 300))
        setClearKey(false)
      })
      .catch(err => {
        if (live) setError(formatError(err, '无法读取媒体服务配置'))
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [revision])

  function patch(next: Partial<MediaConfiguration>) {
    setValue(current => (current ? {...current, ...next} : current))
    setNotice('')
  }

  async function save() {
    if (!value) return
    let resolvedMaxSeconds = value.realtime_max_seconds ?? 300
    if (value.realtime_enabled === true) {
      const trimmed = maxSecondsDraft.trim()
      const parsed = Number(trimmed)
      if (!trimmed || !Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 30 || parsed > 900) {
        setError('单次时长上限请填写 30 到 900 之间的整数秒')
        return
      }
      resolvedMaxSeconds = parsed
    } else if (maxSecondsDraft.trim()) {
      const parsed = Number(maxSecondsDraft.trim())
      if (Number.isFinite(parsed) && parsed >= 30 && parsed <= 900) {
        resolvedMaxSeconds = Math.round(parsed)
      }
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const payload = {...value, realtime_max_seconds: resolvedMaxSeconds}
      const shouldClearStoredKey = clearKey && value.has_api_key && !key.trim()
      const put = async (body: MediaConfiguration & {api_key: string}) => {
        const response = await fetch('/api/runtime/media-settings', {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(body),
        })
        const next = await response.json()
        if (!response.ok) throw Error(next.detail || '媒体配置保存失败')
        return next as MediaConfiguration
      }
      let next: MediaConfiguration
      if (shouldClearStoredKey && payload.base_url) {
        await put({...payload, base_url: null, api_key: ''})
        next = await put({...payload, api_key: ''})
      } else {
        next = await put({...payload, api_key: clearKey ? '' : key})
      }
      setValue(next)
      setSaved(next)
      setMaxSecondsDraft(String(next.realtime_max_seconds ?? 300))
      setKey('')
      setShowKey(false)
      setClearKey(false)
      setNotice('媒体服务配置已保存')
      window.dispatchEvent(new Event(MEDIA_CHANGED))
    } catch (err) {
      setError(formatError(err, '媒体配置保存失败'))
    } finally {
      setBusy(false)
    }
  }

  const lock = disabled || busy
  const imageEnabled = Boolean(value?.image_generation_enabled || value?.image_edit_enabled)
  const dirty = Boolean(
    value &&
      saved &&
      (JSON.stringify(value) !== JSON.stringify(saved) ||
        maxSecondsDraft !== String(saved.realtime_max_seconds ?? 300) ||
        key.length > 0 ||
        clearKey),
  )

  return (
    <section className="settings-sections" aria-label="语音和图像服务">
      {value ? (
        <form
          className="settings-sections"
          onSubmit={event => {
            event.preventDefault()
            void save()
          }}
        >
          <div className="settings-section">
            <header className="settings-section-header">
              <div>
                <h2>语音能力</h2>
                <p>按需开启语音输入、朗读或实时语音对话，未开启时不会产生请求</p>
              </div>
            </header>
            <div className="settings-row-group">
              <SettingsRow label="录音转写（STT）" description="在输入框中通过麦克风口述并转为文字">
                <MemorySwitch
                  label="启用录音转写"
                  checked={value.transcription_enabled}
                  disabled={lock}
                  onChange={transcription_enabled => patch({transcription_enabled})}
                />
              </SettingsRow>
              {value.transcription_enabled ? (
                <SettingsRow label="转写模型" description="用于语音转文字的模型标识">
                  <input
                    className="settings-input settings-input--mono"
                    aria-label="转写模型"
                    disabled={lock}
                    value={value.transcription_model}
                    onChange={event => patch({transcription_model: event.target.value})}
                  />
                </SettingsRow>
              ) : null}

              <SettingsRow label="语音朗读（TTS）" description="将 AI 回复转换为自然语音播放">
                <MemorySwitch
                  label="启用语音朗读"
                  checked={value.speech_enabled}
                  disabled={lock}
                  onChange={speech_enabled => patch({speech_enabled})}
                />
              </SettingsRow>
              {value.speech_enabled ? (
                <>
                  <SettingsRow label="语音模型" description="文本转语音使用的模型">
                    <input
                      className="settings-input settings-input--mono"
                      aria-label="语音模型"
                      disabled={lock}
                      value={value.speech_model}
                      onChange={event => patch({speech_model: event.target.value})}
                    />
                  </SettingsRow>
                  <SettingsRow label="音色名称" description="例如 alloy、nova、shimmer 等">
                    <input
                      className="settings-input"
                      aria-label="语音名称"
                      disabled={lock}
                      value={value.voice}
                      onChange={event => patch({voice: event.target.value})}
                    />
                  </SettingsRow>
                </>
              ) : null}

              <SettingsRow
                label="实时流式语音（Realtime）"
                description="通过 WebRTC 进行低延迟持续语音对话（需服务支持 /realtime/calls）"
              >
                <MemorySwitch
                  label="启用Realtime/WebRTC流式语音"
                  checked={value.realtime_enabled === true}
                  disabled={lock}
                  onChange={realtime_enabled => patch({realtime_enabled})}
                />
              </SettingsRow>
              {value.realtime_enabled === true ? (
                <>
                  <SettingsRow label="Realtime 模型" description="流式语音对话使用的模型">
                    <input
                      className="settings-input settings-input--mono"
                      aria-label="Realtime模型"
                      disabled={lock}
                      value={value.realtime_model || ''}
                      onChange={event => patch({realtime_model: event.target.value})}
                    />
                  </SettingsRow>
                  <SettingsRow label="单次时长上限（秒）" description="允许范围 30 – 900 秒">
                    <input
                      className="settings-input"
                      style={{width: 110}}
                      aria-label="流式语音时长上限"
                      type="number"
                      min={30}
                      max={900}
                      disabled={lock}
                      value={maxSecondsDraft}
                      onChange={event => {
                        const raw = event.target.value
                        setMaxSecondsDraft(raw)
                        setNotice('')
                        if (raw.trim()) {
                          const parsed = Number(raw)
                          if (Number.isFinite(parsed)) patch({realtime_max_seconds: parsed})
                        }
                      }}
                    />
                  </SettingsRow>
                </>
              ) : null}
            </div>
          </div>

          <div className="settings-section">
            <header className="settings-section-header">
              <div>
                <h2>图片能力</h2>
                <p>开启后可在对话与媒体面板中生成或编辑图片</p>
              </div>
            </header>
            <div className="settings-row-group">
              <SettingsRow label="图片生成" description="根据文字描述生成新图片">
                <MemorySwitch
                  label="启用图片生成"
                  checked={value.image_generation_enabled}
                  disabled={lock}
                  onChange={image_generation_enabled => patch({image_generation_enabled})}
                />
              </SettingsRow>
              <SettingsRow label="图片编辑" description="基于现有图片进行局部修改或重绘">
                <MemorySwitch
                  label="启用图片编辑"
                  checked={value.image_edit_enabled}
                  disabled={lock}
                  onChange={image_edit_enabled => patch({image_edit_enabled})}
                />
              </SettingsRow>
              {imageEnabled ? (
                <SettingsRow label="图片模型" description="用于图片生成与编辑的模型标识">
                  <input
                    className="settings-input settings-input--mono"
                    aria-label="图片模型"
                    disabled={lock}
                    value={value.image_model}
                    onChange={event => patch({image_model: event.target.value})}
                  />
                </SettingsRow>
              ) : null}
            </div>
          </div>

          <details className="settings-disclosure" open={Boolean(value.base_url)}>
            <summary>
              <div className="settings-disclosure-title">
                <span>独立媒体服务地址（可选）</span>
                <small>{value.base_url ? value.base_url : '默认复用当前默认聊天模型的地址与凭据'}</small>
              </div>
              <ChevronDown size={15} className="settings-disclosure-chevron" />
            </summary>
            <div className="settings-disclosure-body">
              <div className="settings-form-grid">
                <label className="settings-field settings-field--full">
                  <span>媒体 API 根地址</span>
                  <input
                    className="settings-input settings-input--mono"
                    aria-label="媒体 API 根地址"
                    disabled={lock}
                    value={value.base_url || ''}
                    placeholder="留空则使用当前聊天服务"
                    onChange={event => patch({base_url: event.target.value || null})}
                  />
                </label>
                <label className="settings-field settings-field--full">
                  <span>独立媒体 API Key</span>
                  <div style={{display: 'flex', gap: 6, alignItems: 'center'}}>
                    <input
                      type={showKey ? 'text' : 'password'}
                      autoComplete="new-password"
                      className="settings-input settings-input--mono"
                      aria-label="独立媒体 API Key"
                      value={clearKey ? '' : key}
                      disabled={lock || !value.base_url || clearKey}
                      placeholder={
                        clearKey
                          ? '保存后将清除已存密钥'
                          : value.has_api_key
                            ? '已保存，留空保留原密钥'
                            : '设置独立地址后填写'
                      }
                      onChange={event => {
                        setKey(event.target.value)
                        setNotice('')
                      }}
                    />
                    <button
                      type="button"
                      className="settings-button settings-button--toolbar"
                      aria-label={showKey ? '隐藏媒体 API Key' : '显示媒体 API Key'}
                      disabled={lock || !value.base_url || clearKey}
                      onClick={() => setShowKey(v => !v)}
                    >
                      {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                  {value.has_api_key ? (
                    <label style={{display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 4, fontSize: 12, color: 'var(--muted)'}}>
                      <input
                        type="checkbox"
                        checked={clearKey}
                        disabled={lock}
                        onChange={event => {
                          const checked = event.target.checked
                          setClearKey(checked)
                          if (checked) {
                            setKey('')
                            setShowKey(false)
                          }
                          setNotice('')
                        }}
                      />
                      清除已存密钥
                    </label>
                  ) : null}
                </label>
              </div>
            </div>
          </details>

          <div className="settings-actions" style={{marginTop: 0}}>
            <button type="submit" className="settings-button settings-button--primary" disabled={lock}>
              {busy ? '正在保存…' : '保存媒体服务'}
            </button>
            {dirty && !busy ? <span className="settings-badge settings-badge--accent">有未保存更改</span> : null}
            {notice ? <span className="settings-feedback" role="status" style={{margin: 0}}>{notice}</span> : null}
            {error ? <span className="settings-error" role="alert" style={{margin: 0}}>{error}</span> : null}
          </div>
        </form>
      ) : error ? (
        <div className="settings-load-error" role="alert">
          <span>无法读取媒体服务配置：{error}</span>
          <button
            type="button"
            className="settings-button settings-button--toolbar"
            disabled={loading}
            onClick={() => setRevision(v => v + 1)}
          >
            重试
          </button>
        </div>
      ) : (
        <div className="memory-loading" role="status" aria-label="正在读取配置">
          <span />
          <span />
        </div>
      )}
    </section>
  )
}
