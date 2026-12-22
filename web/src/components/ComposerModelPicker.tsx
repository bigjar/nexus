import {
  Check,
  ChevronLeft,
  ChevronRight,
  Infinity as InfinityIcon,
  RotateCcw,
  Settings2,
  Zap,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ModelInfo, ModelProviderInfo, ModelVariantInfo } from '../types'
import '../composer-model-picker.css'

const EFFORT_LABELS: Record<string, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极高',
  ultra: '极致',
  persistent: '持久',
}

const SHORT_EFFORT_LABELS: Record<string, string> = {
  none: '关',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极高',
  ultra: '极致',
  persistent: '∞',
}

const ORDERED_SLIDER_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const

type PickerModelEntry = {
  key: string
  selectValue: string | null
  model: string
  displayName: string
  providerId: string
  providerName: string
  isOpenAiNative: boolean
  isDefault: boolean
  defaultEffort: string | null
  supportedLevels: string[]
  contextTokens?: number | null
}

type ProviderGroup = {
  id: string
  name: string
  isOpenAiNative: boolean
  items: PickerModelEntry[]
}

export function formatModelDisplayName(rawModel: string): string {
  const plain = rawModel.includes('::') ? rawModel.split('::')[1] || rawModel : rawModel
  const trimmed = plain.trim()
  if (!trimmed) return '配置模型'
  // Strip namespace prefixes like "cmhi/deepseek-v4.1-flash" in compact pill display.
  const leaf = trimmed.includes('/') ? trimmed.split('/').pop() || trimmed : trimmed
  const gptMatch = leaf.match(/^gpt-([0-9]+(?:\.[0-9]+)?)(?:-(.+))?$/i)
  if (gptMatch) {
    const ver = gptMatch[1]
    const tail = gptMatch[2]
    if (!tail) return `GPT-${ver}`
    const prettyTail = tail
      .split('-')
      .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
      .join(' ')
    return `GPT-${ver} ${prettyTail}`
  }
  return leaf
}

function formatContextTag(tokens?: number | null): string | null {
  if (!tokens || tokens <= 0) return null
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`
  return `${Math.round(tokens / 1000)}K`
}

function inferSupportedLevels(
  provider: ModelProviderInfo | null,
  variant: ModelVariantInfo | null,
  modelName: string,
): string[] {
  if (variant?.supported_reasoning_levels && variant.supported_reasoning_levels.length > 0) {
    return variant.supported_reasoning_levels
  }
  const lower = modelName.toLowerCase()
  if (provider?.auth_mode === 'antigravity_acp') {
    return ['low', 'medium', 'high', 'xhigh', 'max']
  }
  if (provider?.auth_mode === 'openai_native' || /^gpt-6/.test(lower)) {
    if (lower.includes('6.3')) {
      return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
    }
    return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  }
  if (/^(gpt-5|o1|o3|o4)/.test(lower) || lower.includes('reasoner') || lower.includes('thinking')) {
    return ['low', 'medium', 'high', 'xhigh']
  }
  return ['low', 'medium', 'high', 'xhigh']
}

function buildGroups(info: ModelInfo): ProviderGroup[] {
  if (info.providers && info.providers.length > 0) {
    const defaultPid = info.default_provider_id || info.providers[0]?.id
    const seenPlain = new Set<string>()
    return info.providers
      .filter((p) => p.models.length > 0)
      .map((provider) => {
        const items: PickerModelEntry[] = provider.models.map((variant) => {
          const isDefault = provider.id === defaultPid && variant.model === info.model
          let key: string
          if (isDefault) {
            seenPlain.add(variant.model)
            key = variant.model
          } else if (!seenPlain.has(variant.model) && variant.model !== info.model) {
            seenPlain.add(variant.model)
            key = variant.model
          } else {
            key = `${provider.id}::${variant.model}`
          }
          return {
            key,
            selectValue: isDefault ? null : key,
            model: variant.model,
            displayName: formatModelDisplayName(variant.model),
            providerId: provider.id,
            providerName: provider.name,
            isOpenAiNative: provider.auth_mode === 'openai_native',
            isDefault,
            defaultEffort: variant.reasoning_effort ?? provider.reasoning_effort ?? null,
            supportedLevels: inferSupportedLevels(provider, variant, variant.model),
            contextTokens: variant.context_tokens ?? provider.context_tokens,
          }
        })
        return {
          id: provider.id,
          name:
            provider.auth_mode === 'antigravity_acp'
              ? 'Antigravity · ACP'
              : provider.auth_mode === 'openai_native'
                ? 'OpenAI · Codex 原生'
                : provider.name || '自定义模型',
          isOpenAiNative: provider.auth_mode === 'openai_native',
          items,
        }
      })
  }

  const allModels = [
    ...new Set([info.model, ...(info.variants || []).map((v) => v.model)]),
  ].filter(Boolean)
  if (allModels.length === 0) return []
  return [
    {
      id: 'default',
      name:
        info.auth_mode === 'antigravity_acp'
          ? 'Antigravity · ACP'
          : info.auth_mode === 'openai_native'
            ? 'OpenAI · Codex 原生'
            : info.provider || '模型',
      isOpenAiNative: info.auth_mode === 'openai_native',
      items: allModels.map((name) => {
        const variant = info.variants?.find((v) => v.model === name) || null
        const isDefault = name === info.model
        return {
          key: name,
          selectValue: isDefault ? null : name,
          model: name,
          displayName: formatModelDisplayName(name),
          providerId: 'default',
          providerName: info.provider || '模型',
          isOpenAiNative: info.auth_mode === 'openai_native',
          isDefault,
          defaultEffort: variant?.reasoning_effort ?? info.reasoning_effort ?? null,
          supportedLevels: inferSupportedLevels(null, variant, name),
          contextTokens: variant?.context_tokens ?? null,
        }
      }),
    },
  ]
}

export function ComposerModelPicker({
  info,
  selected,
  reasoningEffort,
  disabled,
  onSelect,
  onReasoningEffortChange,
  onSettings,
}: {
  info: ModelInfo
  selected: string | null | undefined
  reasoningEffort?: string | null
  disabled: boolean
  onSelect: (model: string | null) => void
  onReasoningEffortChange: (effort: string | null) => void
  onSettings: () => void
}) {
  const surfaceId = useId()
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<'effort' | 'models'>('effort')
  const [popoverStyle, setPopoverStyle] = useState<{ left: number; top: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const draggingRef = useRef(false)

  const groups = useMemo(() => buildGroups(info), [info])
  const allItems = useMemo(() => groups.flatMap((g) => g.items), [groups])
  const activeKey = selected || info.model
  const activeItem = useMemo(
    () =>
      allItems.find((item) => item.key === activeKey || (item.isDefault && !selected)) ||
      allItems[0] ||
      null,
    [allItems, activeKey, selected],
  )

  const defaultEffort = activeItem?.defaultEffort || (activeItem?.isOpenAiNative ? 'medium' : null)
  const effectiveEffort = reasoningEffort || defaultEffort
  const supportsPersistent =
    activeItem?.supportedLevels.includes('persistent') || effectiveEffort === 'persistent'

  const sliderLevels = useMemo(() => {
    const raw = (activeItem?.supportedLevels || []).filter((l) => l !== 'persistent')
    const ordered = ORDERED_SLIDER_LEVELS.filter((l) => raw.includes(l))
    return ordered.length >= 2 ? [...ordered] : ['low', 'medium', 'high', 'xhigh']
  }, [activeItem])

  const isPersistent = effectiveEffort === 'persistent'
  const currentIndex = useMemo(() => {
    if (!effectiveEffort || isPersistent) {
      const defIdx = defaultEffort ? sliderLevels.indexOf(defaultEffort) : -1
      return defIdx >= 0 ? defIdx : Math.min(1, sliderLevels.length - 1)
    }
    const idx = sliderLevels.indexOf(effectiveEffort)
    return idx >= 0 ? idx : Math.min(1, sliderLevels.length - 1)
  }, [effectiveEffort, isPersistent, defaultEffort, sliderLevels])

  // Position popover right above the trigger pill, clamped cleanly inside viewport.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const updatePosition = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      const pop = popoverRef.current
      const popW = pop?.offsetWidth || (view === 'models' ? 312 : 292)
      const popH = pop?.offsetHeight || (view === 'models' ? 340 : 124)
      const margin = 10
      let left = rect.right - popW
      if (left < margin) left = margin
      if (left + popW > window.innerWidth - margin) {
        left = Math.max(margin, window.innerWidth - margin - popW)
      }
      let top = rect.top - popH - 10
      if (top < margin) {
        top = Math.min(window.innerHeight - popH - margin, rect.bottom + 8)
      }
      setPopoverStyle({ left: Math.round(left), top: Math.round(top) })
    }
    updatePosition()
    const raf = requestAnimationFrame(updatePosition)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open, view, allItems.length])

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  useEffect(() => {
    if (!open) return
    window.dispatchEvent(new CustomEvent('nexus:surface-opened', { detail: surfaceId }))
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onOtherSurface = (event: Event) => {
      if ((event as CustomEvent).detail !== surfaceId) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        triggerRef.current?.focus({ preventScroll: true })
      }
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('nexus:surface-opened', onOtherSurface)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('nexus:surface-opened', onOtherSurface)
    }
  }, [open, surfaceId])

  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => {
      if (view === 'models') {
        const selectedOpt = popoverRef.current?.querySelector<HTMLButtonElement>(
          '.codex-model-option[aria-selected="true"]',
        )
        const firstOpt = popoverRef.current?.querySelector<HTMLButtonElement>('.codex-model-option')
        ;(selectedOpt || firstOpt)?.focus({ preventScroll: true })
      } else {
        trackRef.current?.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [open, view])

  const commitEffort = (next: string | null) => {
    if (next && defaultEffort && next === defaultEffort) {
      onReasoningEffortChange(null)
    } else {
      onReasoningEffortChange(next)
    }
  }

  const pickIndexFromClientX = (clientX: number) => {
    const track = trackRef.current
    if (!track || sliderLevels.length <= 1) return
    const rect = track.getBoundingClientRect()
    const pad = 15
    const usable = Math.max(1, rect.width - pad * 2)
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left - pad) / usable))
    const idx = Math.round(ratio * (sliderLevels.length - 1))
    const chosen = sliderLevels[idx]
    if (chosen) commitEffort(chosen)
  }

  const handleTriggerClick = () => {
    if (disabled) return
    if (!info.configured) {
      onSettings()
      return
    }
    setView('effort')
    setOpen((prev) => !prev)
  }

  const pillModelName = activeItem?.displayName || (info.configured ? formatModelDisplayName(activeKey) : '配置模型')
  const pillEffortShort = effectiveEffort ? SHORT_EFFORT_LABELS[effectiveEffort] || effectiveEffort : ''
  const effortTitle = effectiveEffort ? EFFORT_LABELS[effectiveEffort] || effectiveEffort : '默认'

  const ratioPct =
    sliderLevels.length <= 1 ? 100 : (currentIndex / (sliderLevels.length - 1)) * 100
  // Keep the thumb & fill cleanly inset by 15px at edges just like Codex's rounded pill slider.
  const thumbLeftCalc = `calc(15px + (100% - 30px) * ${ratioPct / 100})`
  const fillWidthCalc = `calc(30px + (100% - 30px) * ${ratioPct / 100})`
  const nonLowFallback =
    (defaultEffort && defaultEffort !== 'low' ? defaultEffort : null) ||
    sliderLevels.find((lvl) => lvl !== 'low') ||
    'medium'
  const hasCustomEffort = Boolean(reasoningEffort && reasoningEffort !== defaultEffort)

  return (
    <div className="codex-model-picker">
      <button
        ref={triggerRef}
        type="button"
        className="codex-model-pill"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`选择模型与推理强度：${pillModelName}${pillEffortShort ? ` ${pillEffortShort}` : ''}`}
        title={activeItem ? `${activeItem.providerName} · ${activeItem.model}` : '配置模型'}
        onClick={handleTriggerClick}
      >
        <span className="codex-model-pill-name">{pillModelName}</span>
        {info.configured && pillEffortShort ? (
          <span
            className={`codex-model-pill-effort${isPersistent ? ' codex-model-pill-effort--active' : ''}`}
          >
            {pillEffortShort}
          </span>
        ) : null}
      </button>

      {open && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popoverRef}
              role="dialog"
              aria-label={view === 'effort' ? '推理强度与模型切换' : '选择模型'}
              className={`codex-model-popover${view === 'models' ? ' codex-model-popover--models' : ''}`}
              style={
                popoverStyle
                  ? { left: popoverStyle.left, top: popoverStyle.top }
                  : { left: -9999, top: -9999 }
              }
            >
              {view === 'effort' ? (
                <div className="codex-effort-card">
                  <div className="codex-effort-head">
                    <button
                      type="button"
                      className={`codex-effort-icon-btn${effectiveEffort === 'low' ? ' active' : ''}`}
                      title={effectiveEffort === 'low' ? `切换为${EFFORT_LABELS[nonLowFallback] || nonLowFallback}推理` : '快速低推理（低）'}
                      aria-label="快速低推理"
                      aria-pressed={effectiveEffort === 'low'}
                      onClick={() =>
                        commitEffort(effectiveEffort === 'low' ? nonLowFallback : 'low')
                      }
                    >
                      <Zap size={15} />
                    </button>

                    <div className="codex-effort-center">
                      <span
                        className={`codex-effort-label${!effectiveEffort ? ' codex-effort-label--muted' : ''}`}
                      >
                        {effortTitle}
                      </span>
                      <button
                        type="button"
                        className="codex-model-switch-btn"
                        onClick={() => setView('models')}
                      >
                        <span>{pillModelName}</span>
                        <ChevronRight size={13} />
                      </button>
                    </div>

                    <button
                      type="button"
                      className="codex-effort-icon-btn"
                      title="恢复模型默认推理强度"
                      aria-label="恢复默认推理强度"
                      disabled={!hasCustomEffort}
                      onClick={() => onReasoningEffortChange(null)}
                    >
                      <RotateCcw size={14} />
                    </button>
                  </div>

                  <div className="codex-slider-row">
                    <div
                      ref={trackRef}
                      role="slider"
                      tabIndex={0}
                      aria-label="推理强度"
                      aria-valuemin={0}
                      aria-valuemax={sliderLevels.length - 1}
                      aria-valuenow={currentIndex}
                      aria-valuetext={effortTitle}
                      className={`codex-slider-track${isPersistent ? ' dimmed' : ''}`}
                      onPointerDown={(event) => {
                        draggingRef.current = true
                        event.currentTarget.setPointerCapture(event.pointerId)
                        pickIndexFromClientX(event.clientX)
                      }}
                      onPointerMove={(event) => {
                        if (!draggingRef.current) return
                        pickIndexFromClientX(event.clientX)
                      }}
                      onPointerUp={() => {
                        draggingRef.current = false
                      }}
                      onPointerCancel={() => {
                        draggingRef.current = false
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                          event.preventDefault()
                          const nextIdx = Math.max(0, currentIndex - 1)
                          commitEffort(sliderLevels[nextIdx])
                        } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                          event.preventDefault()
                          const nextIdx = Math.min(sliderLevels.length - 1, currentIndex + 1)
                          commitEffort(sliderLevels[nextIdx])
                        }
                      }}
                    >
                      <div className="codex-slider-fill" style={{ width: fillWidthCalc }} />
                      <div className="codex-slider-dots">
                        {sliderLevels.map((lvl, idx) => {
                          const stopPct =
                            sliderLevels.length <= 1
                              ? 50
                              : (idx / (sliderLevels.length - 1)) * 100
                          return (
                            <span
                              key={lvl}
                              className={`codex-slider-dot${idx <= currentIndex ? ' passed' : ''}`}
                              style={{ left: `calc(15px + (100% - 30px) * ${stopPct / 100})` }}
                            />
                          )
                        })}
                      </div>
                      <div className="codex-slider-thumb" style={{ left: thumbLeftCalc }} />
                    </div>

                    {supportsPersistent ? (
                      <button
                        type="button"
                        className={`codex-persistent-btn${isPersistent ? ' active' : ''}`}
                        aria-pressed={isPersistent}
                        aria-label="持久推理模式"
                        title="持久推理（适合长程复杂任务）"
                        onClick={() =>
                          commitEffort(isPersistent ? defaultEffort || 'high' : 'persistent')
                        }
                      >
                        <InfinityIcon size={15} />
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="codex-model-list-view">
                  <div className="codex-model-list-header">
                    <button
                      type="button"
                      className="codex-back-btn"
                      onClick={() => setView('effort')}
                    >
                      <ChevronLeft size={14} />
                      返回
                    </button>
                    <span className="codex-model-list-title">选择模型</span>
                    <span className="codex-model-list-spacer" aria-hidden="true" />
                  </div>

                  <div
                    className="codex-model-list-scroll"
                    role="listbox"
                    aria-label="模型列表"
                    onKeyDown={(event) => {
                      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                      const options = [
                        ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                          '.codex-model-option:not(:disabled)',
                        ),
                      ]
                      if (!options.length) return
                      event.preventDefault()
                      const current = options.indexOf(document.activeElement as HTMLButtonElement)
                      const next =
                        event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? options.length - 1
                            : current < 0
                              ? event.key === 'ArrowDown'
                                ? 0
                                : options.length - 1
                              : (current + (event.key === 'ArrowUp' ? -1 : 1) + options.length) %
                                options.length
                      options[next]?.focus()
                    }}
                  >
                    {groups.map((group) => (
                      <div key={group.id} className="codex-model-group">
                        <div className="codex-model-group-label">
                          {group.isOpenAiNative ? <span className="codex-provider-dot" /> : null}
                          <span>{group.name}</span>
                        </div>
                        {group.items.map((item) => {
                          const isSelected = activeItem?.key === item.key
                          const ctxTag = formatContextTag(item.contextTokens)
                          const showRawSub = item.displayName.toLowerCase() !== item.model.toLowerCase()
                          return (
                            <button
                              key={item.key}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              className={`codex-model-option${isSelected ? ' selected' : ''}`}
                              onClick={() => {
                                onSelect(item.selectValue)
                                if (
                                  reasoningEffort &&
                                  !item.supportedLevels.includes(reasoningEffort)
                                ) {
                                  onReasoningEffortChange(null)
                                }
                                setView('effort')
                              }}
                            >
                              <span className="codex-model-option-main">
                                <span className="codex-model-option-name">{item.displayName}</span>
                                {showRawSub ? (
                                  <span className="codex-model-option-sub">{item.model}</span>
                                ) : null}
                              </span>
                              <span className="codex-model-option-right">
                                {ctxTag ? <span className="codex-model-ctx-tag">{ctxTag}</span> : null}
                                {isSelected ? <Check size={14} className="codex-model-check" /> : null}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    ))}
                  </div>

                  <div className="codex-model-list-footer">
                    <button
                      type="button"
                      className="codex-settings-row"
                      onClick={() => {
                        setOpen(false)
                        onSettings()
                      }}
                    >
                      <Settings2 size={14} />
                      <span>模型提供商设置…</span>
                    </button>
                  </div>
                </div>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}
