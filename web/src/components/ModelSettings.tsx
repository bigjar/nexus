import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Cpu, Eye, EyeOff, PlugZap, Plus, RefreshCw, SlidersHorizontal, Star, Trash2, X } from 'lucide-react'
import type { AgentEngineMode, ModelInfo, ModelProviderInfo, ModelVariantInfo, RuntimeEngineInfo } from '../types'
import { formatError } from '../lib/errors'
import { createProviderFromPreset, PROVIDER_PRESETS, REASONING_EFFORTS } from '../lib/model-presets'
import { AntigravityAccountCard } from './AntigravityAccountCard'
import { ConfirmDialog } from './InteractionSurface'
import { OpenAiAccountCard } from './OpenAiAccountCard'
import '../model-settings.css'

type StoredSettings = ModelInfo & {
  base_url: string | null
  has_api_key: boolean
  protocol: 'chat' | 'responses'
  streaming: boolean
  stream_usage: boolean
  context_tokens: number
  output_tokens: number
}

type DraftProvider = ModelProviderInfo & {
  api_key_input: string
  clear_api_key: boolean
  original_base_url: string
  context_tokens_draft: string
  output_tokens_draft: string
}

type DiscoveredModel = {
  id: string
  owned_by: string
  description?: string
  context_window?: number
  default_reasoning_level?: string | null
  supported_reasoning_levels?: string[]
  supports_images?: boolean
}

function toDraftProviders(data: StoredSettings): {
  providers: DraftProvider[]
  defaultProviderId: string
  defaultModel: string
} {
  const source =
    data.providers && data.providers.length > 0
      ? data.providers
      : [
          {
            id: data.default_provider_id || 'default',
            name: data.provider || '自定义模型',
            preset:
              data.auth_mode === 'openai_native'
                ? 'openai-codex'
                : data.auth_mode === 'antigravity_acp'
                  ? 'antigravity-acp'
                  : data.provider === 'OpenAI'
                    ? 'openai'
                    : 'custom',
            auth_mode: data.auth_mode || 'api_key',
            openai_auth_source: data.openai_auth_source ?? null,
            base_url: data.base_url ?? '',
            has_api_key: data.has_api_key,
            protocol: data.protocol ?? 'chat',
            streaming: data.streaming ?? true,
            stream_usage: data.stream_usage ?? false,
            supports_images: data.supports_images === true,
            reasoning_effort: data.reasoning_effort ?? null,
            chat_output_tokens_field: data.chat_output_tokens_field || 'max_tokens',
            context_tokens: data.context_tokens ?? 32000,
            output_tokens: data.output_tokens ?? 8192,
            models: [
              ...(data.model
                ? [
                    {
                      model: data.model,
                      reasoning_effort: data.reasoning_effort ?? null,
                      context_tokens: data.context_tokens,
                      output_tokens: data.output_tokens,
                      supports_images: data.supports_images,
                    },
                  ]
                : []),
              ...(data.variants || []),
            ],
          },
        ]

  const providers: DraftProvider[] = source.map((p) => ({
    ...p,
    models: p.models.map((m) => ({ ...m })),
    api_key_input: '',
    clear_api_key: false,
    original_base_url: p.base_url,
    context_tokens_draft: String(p.context_tokens ?? 32000),
    output_tokens_draft: String(p.output_tokens ?? 8192),
  }))
  const defaultProviderId =
    providers.find((p) => p.id === (data.default_provider_id || 'default'))?.id ||
    providers[0]?.id ||
    'default'
  const defProvider = providers.find((p) => p.id === defaultProviderId) || providers[0]
  const defaultModel =
    defProvider?.models.find((m) => m.model === data.model)?.model ||
    defProvider?.models[0]?.model ||
    ''
  return { providers, defaultProviderId, defaultModel }
}

export interface ModelProvidersManagerProps {
  mode: 'embedded' | 'dialog'
  running: boolean
  visible?: boolean
  onSaved: (model: ModelInfo) => void
  onClose?: () => void
  requestCloseRef?: { current: (() => void) | null }
}

export function ModelProvidersManager({
  mode,
  running,
  visible = true,
  onSaved,
  onClose,
  requestCloseRef,
}: ModelProvidersManagerProps) {
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadRevision, setLoadRevision] = useState(0)
  const [providers, setProviders] = useState<DraftProvider[]>([])
  const [selectedId, setSelectedId] = useState('')
  const [defaultProviderId, setDefaultProviderId] = useState('')
  const [defaultModel, setDefaultModel] = useState('')
  const [agentModelSelection, setAgentModelSelection] = useState(false)
  const [agentEngine, setAgentEngine] = useState<AgentEngineMode>('auto')
  const [runtimeEngine, setRuntimeEngine] = useState<RuntimeEngineInfo | null>(null)
  const [showPresets, setShowPresets] = useState(false)
  const [showApiKey, setShowApiKey] = useState(false)
  const [newModelInput, setNewModelInput] = useState('')
  const [expandedModelKey, setExpandedModelKey] = useState<string | null>(null)
  const [discoverBusy, setDiscoverBusy] = useState(false)
  const [discovered, setDiscovered] = useState<DiscoveredModel[] | null>(null)
  const [discoverFilter, setDiscoverFilter] = useState('')
  const [discoverError, setDiscoverError] = useState('')
  const [testBusy, setTestBusy] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [openAiSignedIn, setOpenAiSignedIn] = useState(false)
  const [antigravityReady, setAntigravityReady] = useState(false)
  const autoFetchedKeyRef = useRef('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState('')
  const [confirmRemove, setConfirmRemove] = useState<DraftProvider | null>(null)
  const [confirmSyncAll, setConfirmSyncAll] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const savedSnapshot = useRef('')

  const serializeState = (
    list: DraftProvider[],
    defPid: string,
    defModel: string,
    agentSel: boolean,
    engine: AgentEngineMode,
  ) =>
    JSON.stringify({
      defPid,
      defModel,
      agentSel,
      engine,
      providers: list.map((p) => ({
        id: p.id,
        name: p.name.trim(),
        preset: p.preset || null,
        auth_mode: p.auth_mode || 'api_key',
        openai_auth_source: p.auth_mode === 'openai_native' ? (p.openai_auth_source || 'workbench_isolated') : null,
        base_url: p.base_url.trim().replace(/\/+$/, ''),
        has_new_key: p.api_key_input.trim().length > 0,
        clear_api_key: p.clear_api_key,
        protocol: p.protocol,
        streaming: p.streaming,
        stream_usage: p.stream_usage,
        supports_images: p.supports_images,
        reasoning_effort: p.reasoning_effort || null,
        chat_output_tokens_field: p.chat_output_tokens_field,
        context_tokens: p.context_tokens_draft,
        output_tokens: p.output_tokens_draft,
        models: p.models,
      })),
    })

  const dirtyRef = useRef(false)

  useEffect(() => {
    if (!visible || dirtyRef.current) return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    fetch('/api/model-settings', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('无法读取模型设置')
        const data = (await response.json()) as StoredSettings
        const next = toDraftProviders(data)
        setProviders(next.providers)
        setSelectedId((prev) =>
          next.providers.some((p) => p.id === prev) ? prev : next.defaultProviderId,
        )
        setDefaultProviderId(next.defaultProviderId)
        setDefaultModel(next.defaultModel)
        setAgentModelSelection(data.agent_model_selection === true)
        const loadedEngine: AgentEngineMode = data.agent_engine || 'auto'
        setAgentEngine(loadedEngine)
        setRuntimeEngine(data.runtime_engine ?? null)
        savedSnapshot.current = serializeState(
          next.providers,
          next.defaultProviderId,
          next.defaultModel,
          data.agent_model_selection === true,
          loadedEngine,
        )
        setLoaded(true)
      })
      .catch((caught) => {
        if (!controller.signal.aborted) {
          setError(formatError(caught, '无法读取模型设置'))
          setLoaded(true)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [visible, loadRevision])

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === selectedId) || providers[0],
    [providers, selectedId],
  )

  const dirty = useMemo(() => {
    if (!loaded || providers.length === 0) return false
    return (
      serializeState(providers, defaultProviderId, defaultModel, agentModelSelection, agentEngine) !==
      savedSnapshot.current
    )
  }, [loaded, providers, defaultProviderId, defaultModel, agentModelSelection, agentEngine])
  dirtyRef.current = dirty

  const requestClose = () => {
    if (busy) return
    if (dirty) {
      setConfirmDiscard(true)
      return
    }
    onClose?.()
  }

  useEffect(() => {
    if (!requestCloseRef) return
    requestCloseRef.current = requestClose
    return () => {
      requestCloseRef.current = null
    }
  })

  const updateProvider = (id: string, updater: (prev: DraftProvider) => DraftProvider) => {
    setSavedNotice('')
    setProviders((current) => current.map((p) => (p.id === id ? updater(p) : p)))
  }

  const selectProvider = (id: string) => {
    setSelectedId(id)
    setShowApiKey(false)
    setDiscovered(null)
    setDiscoverError('')
    setDiscoverFilter('')
    setTestResult(null)
    setNewModelInput('')
    setExpandedModelKey(null)
  }

  const addProvider = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId) || PROVIDER_PRESETS[0]
    const created = createProviderFromPreset(preset, new Set(providers.map((p) => p.id)))
    const draft: DraftProvider = {
      ...created,
      api_key_input: '',
      clear_api_key: false,
      original_base_url: '',
      context_tokens_draft: String(created.context_tokens ?? 32000),
      output_tokens_draft: String(created.output_tokens ?? 8192),
    }
    setProviders((current) => [...current, draft])
    selectProvider(draft.id)
    setShowPresets(false)
    setSavedNotice('')
  }

  const removeProvider = (id: string) => {
    if (providers.length <= 1) return
    const next = providers.filter((p) => p.id !== id)
    setProviders(next)
    if (selectedId === id) {
      selectProvider(next[0].id)
    }
    if (defaultProviderId === id) {
      setDefaultProviderId(next[0].id)
      setDefaultModel(next[0].models[0]?.model || '')
    }
    setSavedNotice('')
  }

  const addModelToActive = (rawName: string, discoveredMeta?: DiscoveredModel) => {
    if (!activeProvider) return
    const name = rawName.trim()
    if (!name) return
    if (activeProvider.models.some((m) => m.model === name)) {
      setNewModelInput('')
      return
    }
    const nextVariant: ModelVariantInfo = {
      model: name,
      reasoning_effort: discoveredMeta?.default_reasoning_level ?? null,
      ...(discoveredMeta?.context_window ? { context_tokens: discoveredMeta.context_window } : {}),
      ...(typeof discoveredMeta?.supports_images === 'boolean'
        ? { supports_images: discoveredMeta.supports_images }
        : {}),
      ...(discoveredMeta?.supported_reasoning_levels?.length
        ? { supported_reasoning_levels: discoveredMeta.supported_reasoning_levels }
        : {}),
    }
    updateProvider(activeProvider.id, (p) => ({
      ...p,
      models: [...p.models, nextVariant],
    }))
    if (!defaultModel || (activeProvider.id === defaultProviderId && !activeProvider.models.length)) {
      setDefaultProviderId(activeProvider.id)
      setDefaultModel(name)
    }
    setNewModelInput('')
  }

  const removeModelFromActive = (modelName: string) => {
    if (!activeProvider || activeProvider.models.length <= 1) return
    const remaining = activeProvider.models.filter((m) => m.model !== modelName)
    updateProvider(activeProvider.id, (p) => ({ ...p, models: remaining }))
    if (defaultProviderId === activeProvider.id && defaultModel === modelName) {
      if (remaining[0]) {
        setDefaultModel(remaining[0].model)
      } else {
        const fallback = providers.find((p) => p.id !== activeProvider.id && p.models.length > 0)
        if (fallback) {
          setDefaultProviderId(fallback.id)
          setDefaultModel(fallback.models[0].model)
        } else {
          setDefaultModel('')
        }
      }
    }
  }

  const updateModelVariant = (
    providerId: string,
    modelName: string,
    patch: Partial<ModelVariantInfo>,
  ) => {
    updateProvider(providerId, (p) => ({
      ...p,
      models: p.models.map((m) => (m.model === modelName ? { ...m, ...patch } : m)),
    }))
  }

  const discoverModels = async (autoFillEmpty = false) => {
    if (!activeProvider || discoverBusy) return
    const targetProviderId = activeProvider.id
    const isNative = activeProvider.auth_mode === 'openai_native'
    const isAntigravity = activeProvider.auth_mode === 'antigravity_acp'
    setDiscoverBusy(true)
    setDiscoverError('')
    try {
      const response = await fetch('/api/model-settings/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isAntigravity
            ? {
                provider_id: activeProvider.id,
                auth_mode: 'antigravity_acp',
              }
            : isNative
              ? {
                  provider_id: activeProvider.id,
                  auth_mode: 'openai_native',
                  openai_auth_source: activeProvider.openai_auth_source || 'workbench_isolated',
                }
              : {
                  ...(activeProvider.clear_api_key ? {} : { provider_id: activeProvider.id }),
                  base_url: activeProvider.base_url.trim(),
                  ...(!activeProvider.clear_api_key && activeProvider.api_key_input.trim()
                    ? { api_key: activeProvider.api_key_input.trim() }
                    : {}),
                },
        ),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.detail || '无法获取模型列表')
      const list = (data.models || []) as DiscoveredModel[]
      setDiscovered(list)
      if (autoFillEmpty && list.length > 0) {
        const autoModels: ModelVariantInfo[] = list.slice(0, 16).map((m) => ({
          model: m.id,
          reasoning_effort: m.default_reasoning_level ?? null,
          ...(m.context_window ? { context_tokens: m.context_window } : {}),
          ...(typeof m.supports_images === 'boolean' ? { supports_images: m.supports_images } : {}),
          ...(m.supported_reasoning_levels?.length
            ? { supported_reasoning_levels: m.supported_reasoning_levels }
            : {}),
        }))
        setProviders((current) =>
          current.map((p) =>
            p.id === targetProviderId && p.models.length === 0 ? { ...p, models: autoModels } : p,
          ),
        )
        if (!defaultModel || targetProviderId === defaultProviderId) {
          setDefaultModel((prev) => prev || autoModels[0]?.model || '')
        }
      }
    } catch (caught) {
      setDiscoverError(formatError(caught, '拉取模型列表失败'))
    } finally {
      setDiscoverBusy(false)
    }
  }

  useEffect(() => {
    if (!loaded || !activeProvider) return
    if (activeProvider.auth_mode === 'openai_native' && openAiSignedIn) {
      const key = `${activeProvider.id}:${activeProvider.openai_auth_source || 'workbench_isolated'}`
      if (autoFetchedKeyRef.current === key) return
      autoFetchedKeyRef.current = key
      void discoverModels(activeProvider.models.length === 0)
    } else if (activeProvider.auth_mode === 'antigravity_acp' && antigravityReady) {
      const key = `${activeProvider.id}:antigravity_acp`
      if (autoFetchedKeyRef.current === key) return
      autoFetchedKeyRef.current = key
      void discoverModels(activeProvider.models.length === 0)
    }
  }, [
    loaded,
    activeProvider?.id,
    activeProvider?.auth_mode,
    activeProvider?.openai_auth_source,
    openAiSignedIn,
    antigravityReady,
  ])

  const testConnection = async () => {
    if (!activeProvider || testBusy) return
    const targetModel =
      (activeProvider.id === defaultProviderId && defaultModel) ||
      activeProvider.models[0]?.model ||
      newModelInput.trim()
    if (!targetModel) {
      setTestResult({ ok: false, message: '请先添加或输入至少一个模型名称再测试连接。' })
      return
    }
    setTestBusy(true)
    setTestResult(null)
    try {
      const isNative = activeProvider.auth_mode === 'openai_native'
      const isAntigravity = activeProvider.auth_mode === 'antigravity_acp'
      const response = await fetch('/api/model-settings/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          isAntigravity
            ? {
                provider_id: activeProvider.id,
                auth_mode: 'antigravity_acp',
                model: targetModel,
              }
            : isNative
              ? {
                  provider_id: activeProvider.id,
                  auth_mode: 'openai_native',
                  openai_auth_source: activeProvider.openai_auth_source || 'workbench_isolated',
                  model: targetModel,
                }
              : {
                  ...(activeProvider.clear_api_key ? {} : { provider_id: activeProvider.id }),
                  base_url: activeProvider.base_url.trim(),
                  protocol: activeProvider.protocol,
                  model: targetModel,
                  chat_output_tokens_field: activeProvider.chat_output_tokens_field,
                  ...(!activeProvider.clear_api_key && activeProvider.api_key_input.trim()
                    ? { api_key: activeProvider.api_key_input.trim() }
                    : {}),
                },
        ),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.detail || '测试请求失败')
      setTestResult({ ok: data.ok === true, message: data.message || (data.ok ? '连接成功' : '连接失败') })
    } catch (caught) {
      setTestResult({
        ok: false,
        message: formatError(caught, '连接测试失败'),
      })
    } finally {
      setTestBusy(false)
    }
  }

  const save = async () => {
    if (!loaded || running || busy || providers.length === 0) return
    for (const p of providers) {
      const ctx = Number(p.context_tokens_draft.trim())
      const out = Number(p.output_tokens_draft.trim())
      if (!p.context_tokens_draft.trim() || !Number.isFinite(ctx) || ctx < 8000) {
        setError(`供应商「${p.name || p.id}」的默认上下文窗口需为不小于 8000 的数字`)
        return
      }
      if (!p.output_tokens_draft.trim() || !Number.isFinite(out) || out < 512) {
        setError(`供应商「${p.name || p.id}」的默认输出上限需为不小于 512 的数字`)
        return
      }
    }
    setBusy(true)
    setError('')
    setSavedNotice('')
    try {
      const normalizedProviders = providers.map((p) => {
        const models =
          p.id === activeProvider?.id && newModelInput.trim() && !p.models.some((m) => m.model === newModelInput.trim())
            ? [...p.models, { model: newModelInput.trim(), reasoning_effort: null }]
            : p.models
        const keylessNative =
          p.auth_mode === 'openai_native' || p.auth_mode === 'antigravity_acp'
        return {
          id: p.id,
          name: p.name.trim(),
          preset: p.preset || null,
          auth_mode: p.auth_mode || 'api_key',
          openai_auth_source:
            p.auth_mode === 'openai_native' ? (p.openai_auth_source || 'workbench_isolated') : null,
          base_url: keylessNative ? '' : p.base_url.trim(),
          ...(keylessNative
            ? { api_key: '' }
            : p.clear_api_key
              ? { api_key: '', clear_api_key: true }
              : p.api_key_input.trim()
                ? { api_key: p.api_key_input.trim() }
                : { api_key: '' }),
          protocol: keylessNative ? 'responses' : p.protocol,
          streaming: p.streaming,
          stream_usage: p.stream_usage,
          supports_images: p.supports_images,
          reasoning_effort: p.reasoning_effort || null,
          chat_output_tokens_field: p.chat_output_tokens_field || 'max_tokens',
          context_tokens: Math.round(Number(p.context_tokens_draft.trim())),
          output_tokens: Math.round(Number(p.output_tokens_draft.trim())),
          models: models.map((m) => ({
            model: m.model.trim(),
            reasoning_effort: m.reasoning_effort || null,
            context_tokens: m.context_tokens ?? null,
            output_tokens: m.output_tokens ?? null,
            supports_images: m.supports_images ?? null,
            ...(m.supported_reasoning_levels?.length
              ? { supported_reasoning_levels: m.supported_reasoning_levels }
              : {}),
          })),
        }
      })

      const resolvedDefProvider =
        normalizedProviders.find((p) => p.id === defaultProviderId) || normalizedProviders[0]
      const resolvedDefModel =
        resolvedDefProvider?.models.find((m) => m.model === defaultModel)?.model ||
        resolvedDefProvider?.models[0]?.model ||
        ''

      const response = await fetch('/api/model-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          multi_provider: true,
          default_provider_id: resolvedDefProvider?.id,
          default_model: resolvedDefModel,
          agent_model_selection: agentModelSelection,
          agent_engine: agentEngine,
          providers: normalizedProviders,
        }),
      })
      const data = await response.json()
      if (!response.ok) {
        throw new Error(typeof data.detail === 'string' ? data.detail : '模型设置格式不正确')
      }
      const savedData = data as StoredSettings
      const refreshed = toDraftProviders(savedData)
      const savedEngine: AgentEngineMode = savedData.agent_engine || 'auto'
      setProviders(refreshed.providers)
      setDefaultProviderId(refreshed.defaultProviderId)
      setDefaultModel(refreshed.defaultModel)
      setAgentEngine(savedEngine)
      setRuntimeEngine(savedData.runtime_engine ?? null)
      setNewModelInput('')
      setShowApiKey(false)
      savedSnapshot.current = serializeState(
        refreshed.providers,
        refreshed.defaultProviderId,
        refreshed.defaultModel,
        savedData.agent_model_selection === true,
        savedEngine,
      )
      setSavedNotice('模型配置已保存，新任务立即生效。')
      onSaved(data as ModelInfo)
      if (mode === 'dialog') onClose?.()
    } catch (caught) {
      setError(formatError(caught, '保存失败，请检查后端连接'))
    } finally {
      setBusy(false)
    }
  }

  const filteredDiscovered = useMemo(() => {
    if (!discovered) return []
    const q = discoverFilter.trim().toLowerCase()
    return q ? discovered.filter((m) => m.id.toLowerCase().includes(q)) : discovered
  }, [discovered, discoverFilter])

  const changedDestination =
    activeProvider &&
    activeProvider.base_url.trim().replace(/\/+$/, '') !==
      activeProvider.original_base_url.trim().replace(/\/+$/, '')

  const probeModel =
    (activeProvider && activeProvider.id === defaultProviderId && defaultModel) ||
    activeProvider?.models[0]?.model ||
    newModelInput.trim()

  const applySyncAll = () => {
    if (!activeProvider || !discovered || discovered.length === 0) return
    const synced: ModelVariantInfo[] = discovered.slice(0, 16).map((m) => ({
      model: m.id,
      reasoning_effort: m.default_reasoning_level ?? null,
      ...(m.context_window ? { context_tokens: m.context_window } : {}),
      ...(typeof m.supports_images === 'boolean' ? { supports_images: m.supports_images } : {}),
      ...(m.supported_reasoning_levels?.length
        ? { supported_reasoning_levels: m.supported_reasoning_levels }
        : {}),
    }))
    updateProvider(activeProvider.id, (p) => ({ ...p, models: synced }))
    if (activeProvider.id === defaultProviderId || !defaultModel) {
      setDefaultModel(synced[0]?.model || '')
    }
    setConfirmSyncAll(false)
  }

  return (
    <form
      className={`model-manager model-manager--${mode}`}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      {mode === 'dialog' ? (
        <header className="model-manager-header">
          <div>
            <h2 id="model-settings-title">模型提供商</h2>
            <p>可同时管理多个模型供应商，在聊天输入框一键跨供应商切换。</p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭模型设置"
            disabled={busy}
            onClick={requestClose}
          >
            <X size={18} />
          </button>
        </header>
      ) : (
        <header className="settings-section-header">
          <div>
            <h2>模型提供商</h2>
            <p>同时管理多个模型供应商；点击获取模型列表或测试连接，保存后新任务立即生效。</p>
          </div>
        </header>
      )}

      <div className="model-manager-body">
        {loading && !activeProvider ? <p className="model-loading-note">正在读取模型设置…</p> : null}
        {!loading && !activeProvider && error ? (
          <div className="settings-load-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="model-btn"
              onClick={() => setLoadRevision((v) => v + 1)}
            >
              重试
            </button>
          </div>
        ) : null}

        {loaded && activeProvider ? (
          <fieldset disabled={busy || running} className="model-manager-fieldset">
          <section className="model-engine-card" aria-label="对话执行引擎">
            <div className="model-engine-head">
              <div className="model-engine-title">
                <Cpu size={15} />
                <strong>对话执行引擎（Agent Loop）</strong>
              </div>
              <div className="model-engine-pills">
                <span className="model-engine-pill model-engine-pill--ok">NEXUS 原生 · 已就绪</span>
                <span
                  className={`model-engine-pill ${runtimeEngine?.codex_cli_available ? 'model-engine-pill--ok' : 'model-engine-pill--muted'}`}
                  title={runtimeEngine?.codex_cli_path || '未检测到本机 codex 命令，自动模式下将无缝回退至 NEXUS 原生引擎'}
                >
                  Codex CLI · {runtimeEngine?.codex_cli_available ? '已检测' : '未安装'}
                </span>
                <span
                  className={`model-engine-pill ${runtimeEngine?.agy_cli_available ? 'model-engine-pill--ok' : 'model-engine-pill--muted'}`}
                >
                  AGY CLI · {runtimeEngine?.agy_cli_available ? '已检测' : '未安装'}
                </span>
              </div>
            </div>
            <div className="model-engine-segmented" role="radiogroup" aria-label="选择对话执行引擎模式">
              {(
                [
                  {
                    id: 'auto',
                    label: '自动路由（推荐）',
                    desc: 'Codex 模型优先走 Codex CLI（未安装自动回退原生），AGY 走 AGY ACP，其余 API 模型走 NEXUS 原生',
                  },
                  {
                    id: 'native',
                    label: 'NEXUS 原生',
                    desc: '所有非 AGY 模型均使用内置 Rust 原生 Loop（零外部 CLI 依赖，启动最快）',
                  },
                  {
                    id: 'codex',
                    label: 'Codex CLI',
                    desc: '所有非 AGY 模型均走外部 codex app-server（需本机已安装 codex CLI）',
                  },
                ] as const
              ).map((opt) => {
                const selected = agentEngine === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`model-engine-option${selected ? ' selected' : ''}`}
                    onClick={() => setAgentEngine(opt.id)}
                  >
                    <span className="model-engine-option-head">
                      <strong>{opt.label}</strong>
                      {selected ? <Check size={13} /> : null}
                    </span>
                    <small>{opt.desc}</small>
                  </button>
                )
              })}
            </div>
            {runtimeEngine?.env_override ? (
              <p className="model-engine-note model-engine-note--warn">
                当前检测到环境变量 <code>NEXUS_ENGINE={runtimeEngine.env_override}</code>，运行时将优先按环境变量生效。
              </p>
            ) : agentEngine === 'codex' && runtimeEngine && !runtimeEngine.codex_cli_available ? (
              <p className="model-engine-note model-engine-note--warn">
                未检测到本机 <code>codex</code> CLI，若保存为「Codex CLI」模式，发起对话时将提示安装 <code>codex</code>；建议改用「自动路由」或「NEXUS 原生」。
              </p>
            ) : null}
          </section>

          <div className="model-manager-layout">
            <aside className="model-provider-rail" aria-label="供应商列表">
              <div className="model-provider-rail-title">
                <span>已配置供应商（{providers.length}）</span>
              </div>
              <div className="model-provider-list">
                {providers.map((p) => {
                  const isDefault = p.id === defaultProviderId
                  const isSelected = p.id === activeProvider.id
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`model-provider-item${isSelected ? ' selected' : ''}`}
                      onClick={() => selectProvider(p.id)}
                    >
                      <span className="model-provider-item-head">
                        <span className="model-provider-item-name">{p.name || '未命名供应商'}</span>
                        {isDefault ? <span className="model-badge model-badge--primary">默认</span> : null}
                      </span>
                      <span className="model-provider-item-meta">
                        <span>
                          {p.auth_mode === 'antigravity_acp'
                            ? 'Antigravity ACP'
                            : p.auth_mode === 'openai_native'
                              ? 'OpenAI 原生'
                              : p.protocol === 'responses'
                                ? 'Responses'
                                : 'Chat'}
                        </span>
                        <span>·</span>
                        <span>{p.models.length} 个模型</span>
                      </span>
                    </button>
                  )
                })}
              </div>

              <button
                type="button"
                className="model-add-provider-btn"
                disabled={providers.length >= 16}
                onClick={() => setShowPresets((v) => !v)}
              >
                <Plus size={14} />
                添加供应商
              </button>

              {showPresets ? (
                <div className="model-preset-grid" role="group" aria-label="选择供应商预设">
                  {PROVIDER_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="model-preset-item"
                      onClick={() => addProvider(preset.id)}
                    >
                      <strong>{preset.name}</strong>
                      <small>{preset.description}</small>
                    </button>
                  ))}
                </div>
              ) : null}
            </aside>

            <div className="model-provider-detail">
              <section className="model-card" aria-label="连接配置">
                <div className="model-card-header">
                  <div className="model-card-title-group">
                    <h3>{activeProvider.name || '供应商连接'}</h3>
                    <span className="model-badge">
                      {(() => {
                        if (activeProvider.auth_mode === 'antigravity_acp') {
                          return '路由：AGY ACP Loop'
                        }
                        const effectiveMode = runtimeEngine?.env_override || agentEngine
                        const codexAvailable = runtimeEngine?.codex_cli_available === true
                        const isCodexProvider =
                          activeProvider.auth_mode === 'openai_native' ||
                          activeProvider.models.some((m) => m.model.toLowerCase().includes('codex'))
                        if (effectiveMode === 'native') return '路由：NEXUS 原生 Loop'
                        if (effectiveMode === 'codex') {
                          return codexAvailable ? '路由：Codex CLI Loop' : '路由：Codex CLI（未安装）'
                        }
                        if (isCodexProvider) {
                          return codexAvailable
                            ? '路由：Codex CLI Loop'
                            : '路由：NEXUS 原生（Codex CLI 未安装，已自动回退）'
                        }
                        return '路由：NEXUS 原生 Loop'
                      })()}
                    </span>
                  </div>
                  {providers.length > 1 ? (
                    <button
                      type="button"
                      className="model-btn model-btn--danger"
                      onClick={() => setConfirmRemove(activeProvider)}
                    >
                      <Trash2 size={13} />
                      移除供应商
                    </button>
                  ) : null}
                </div>

                {activeProvider.auth_mode === 'antigravity_acp' ? (
                  <>
                    <div className="model-grid-2">
                      <label className="model-field">
                        供应商名称
                        <input
                          aria-label="供应商名称"
                          required
                          maxLength={80}
                          value={activeProvider.name}
                          onChange={(e) =>
                            updateProvider(activeProvider.id, (p) => ({ ...p, name: e.target.value }))
                          }
                          placeholder="例如 Antigravity 本机账号（ACP）"
                        />
                      </label>
                      <label className="model-field">
                        默认推理强度
                        <select
                          aria-label="模型推理强度"
                          value={activeProvider.reasoning_effort || ''}
                          onChange={(e) => {
                            const effort = e.target.value || null
                            updateProvider(activeProvider.id, (p) => ({
                              ...p,
                              reasoning_effort: effort,
                              models: p.models.map((m) =>
                                p.id === defaultProviderId && m.model === defaultModel
                                  ? { ...m, reasoning_effort: effort }
                                  : m,
                              ),
                            }))
                          }}
                        >
                          <option value="">提供商默认（不覆盖）</option>
                          {REASONING_EFFORTS.map((effort) => (
                            <option key={effort} value={effort}>
                              {effort}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <AntigravityAccountCard
                      disabled={busy || running}
                      onReadyChange={setAntigravityReady}
                    />
                  </>
                ) : activeProvider.auth_mode === 'openai_native' ? (
                  <>
                    <div className="model-grid-2">
                      <label className="model-field">
                        供应商名称
                        <input
                          aria-label="供应商名称"
                          required
                          maxLength={80}
                          value={activeProvider.name}
                          onChange={(e) =>
                            updateProvider(activeProvider.id, (p) => ({ ...p, name: e.target.value }))
                          }
                          placeholder="例如 OpenAI 账号（Codex 原生）"
                        />
                      </label>
                      <label className="model-field">
                        默认推理强度
                        <select
                          aria-label="模型推理强度"
                          value={activeProvider.reasoning_effort || ''}
                          onChange={(e) => {
                            const effort = e.target.value || null
                            updateProvider(activeProvider.id, (p) => ({
                              ...p,
                              reasoning_effort: effort,
                              models: p.models.map((m) =>
                                p.id === defaultProviderId && m.model === defaultModel
                                  ? { ...m, reasoning_effort: effort }
                                  : m,
                              ),
                            }))
                          }}
                        >
                          <option value="">提供商默认（不覆盖）</option>
                          {REASONING_EFFORTS.map((effort) => (
                            <option key={effort} value={effort}>
                              {effort}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <OpenAiAccountCard
                      source={activeProvider.openai_auth_source || 'workbench_isolated'}
                      disabled={busy || running}
                      onSourceChange={(nextSource) => {
                        setDiscovered(null)
                        setTestResult(null)
                        updateProvider(activeProvider.id, (p) => ({
                          ...p,
                          openai_auth_source: nextSource,
                        }))
                      }}
                      onSignedInChange={setOpenAiSignedIn}
                    />
                  </>
                ) : (
                  <>
                    <div className="model-grid-2">
                      <label className="model-field">
                        供应商名称
                        <input
                          aria-label="供应商名称"
                          required
                          maxLength={80}
                          value={activeProvider.name}
                          onChange={(e) =>
                            updateProvider(activeProvider.id, (p) => ({ ...p, name: e.target.value }))
                          }
                          placeholder="例如 OpenAI / OpenRouter / 本地 Ollama"
                        />
                      </label>
                      <label className="model-field">
                        接口协议
                        <select
                          aria-label="模型接口"
                          value={activeProvider.protocol}
                          onChange={(e) =>
                            updateProvider(activeProvider.id, (p) => ({
                              ...p,
                              protocol: e.target.value as 'chat' | 'responses',
                            }))
                          }
                        >
                          <option value="responses">Responses</option>
                          <option value="chat">Chat Completions</option>
                        </select>
                      </label>
                    </div>

                    <label className="model-field">
                      API 地址
                      <input
                        aria-label="API 地址"
                        type="url"
                        required
                        value={activeProvider.base_url}
                        onChange={(e) =>
                          updateProvider(activeProvider.id, (p) => ({
                            ...p,
                            base_url: e.target.value,
                          }))
                        }
                        placeholder="https://api.openai.com/v1 或完整接口地址"
                      />
                    </label>

                    <div className="model-grid-2">
                      <div className="model-field">
                        <label htmlFor={`provider-key-${activeProvider.id}`}>API Key</label>
                        <div className="model-key-row">
                          <input
                            id={`provider-key-${activeProvider.id}`}
                            aria-label="API Key"
                            type={showApiKey ? 'text' : 'password'}
                            autoComplete="new-password"
                            disabled={activeProvider.clear_api_key}
                            value={activeProvider.clear_api_key ? '' : activeProvider.api_key_input}
                            onChange={(e) =>
                              updateProvider(activeProvider.id, (p) => ({
                                ...p,
                                api_key_input: e.target.value,
                              }))
                            }
                            placeholder={
                              activeProvider.clear_api_key
                                ? '保存后将清除已存 Key'
                                : activeProvider.has_api_key && !changedDestination
                                  ? '已配置，留空保留现有 Key'
                                  : '无认证的本地模型可留空'
                            }
                          />
                          <button
                            type="button"
                            className="model-btn model-key-toggle"
                            aria-label={showApiKey ? '隐藏密钥' : '显示密钥'}
                            disabled={activeProvider.clear_api_key}
                            onClick={() => setShowApiKey((v) => !v)}
                          >
                            {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>
                        {activeProvider.has_api_key && !changedDestination ? (
                          <label className="model-checkbox-row model-checkbox-row--compact">
                            <input
                              type="checkbox"
                              checked={activeProvider.clear_api_key}
                              onChange={(e) => {
                                const checked = e.target.checked
                                if (checked) setShowApiKey(false)
                                updateProvider(activeProvider.id, (p) => ({
                                  ...p,
                                  clear_api_key: checked,
                                  api_key_input: checked ? '' : p.api_key_input,
                                }))
                              }}
                            />
                            <span>清除已存密钥</span>
                          </label>
                        ) : null}
                      </div>

                      <label className="model-field">
                        默认推理强度
                        <select
                          aria-label="模型推理强度"
                          value={activeProvider.reasoning_effort || ''}
                          onChange={(e) => {
                            const effort = e.target.value || null
                            updateProvider(activeProvider.id, (p) => ({
                              ...p,
                              reasoning_effort: effort,
                              models: p.models.map((m) =>
                                p.id === defaultProviderId && m.model === defaultModel
                                  ? { ...m, reasoning_effort: effort }
                                  : m,
                              ),
                            }))
                          }}
                        >
                          <option value="">提供商默认（不覆盖）</option>
                          {REASONING_EFFORTS.map((effort) => (
                            <option key={effort} value={effort}>
                              {effort}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  </>
                )}

                <div className="model-action-bar">
                  <button
                    type="button"
                    className="model-btn"
                    disabled={
                      testBusy ||
                      (activeProvider.auth_mode === 'antigravity_acp'
                        ? !antigravityReady
                        : activeProvider.auth_mode === 'openai_native'
                          ? !openAiSignedIn
                          : !activeProvider.base_url.trim())
                    }
                    onClick={() => void testConnection()}
                  >
                    <PlugZap size={13} />
                    {testBusy ? '正在测试…' : '测试连接'}
                  </button>
                  {probeModel ? (
                    <span className="model-muted-note" title={`测试连接将探测模型 ${probeModel}`}>
                      探测模型：{probeModel}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="model-btn"
                    disabled={
                      discoverBusy ||
                      (activeProvider.auth_mode === 'antigravity_acp'
                        ? !antigravityReady
                        : activeProvider.auth_mode === 'openai_native'
                          ? !openAiSignedIn
                          : !activeProvider.base_url.trim())
                    }
                    onClick={() => void discoverModels(false)}
                  >
                    <RefreshCw size={13} />
                    {discoverBusy ? '正在拉取…' : '获取模型列表'}
                  </button>
                  {testResult ? (
                    <span
                      className={`model-test-status ${testResult.ok ? 'ok' : 'err'}`}
                      role="status"
                    >
                      {testResult.message}
                    </span>
                  ) : null}
                </div>
                {discoverError ? (
                  <p className="error-box" role="alert">
                    {discoverError}
                  </p>
                ) : null}
              </section>

              <section className="model-card" aria-label="已启用模型">
                <div className="model-card-header model-card-header--stack">
                  <h3>模型列表（{activeProvider.models.length}）</h3>
                  <p className="model-card-hint">
                    设为默认后作为新对话首选模型；聊天时可随时跨供应商切换。
                  </p>
                </div>

                <div className="model-rows">
                  {activeProvider.models.map((item) => {
                    const rowKey = `${activeProvider.id}::${item.model}`
                    const isDefault =
                      activeProvider.id === defaultProviderId && item.model === defaultModel
                    const isExpanded = expandedModelKey === rowKey
                    const effectiveImages = item.supports_images ?? activeProvider.supports_images
                    const effectiveEffort = item.reasoning_effort ?? activeProvider.reasoning_effort
                    return (
                      <div key={rowKey} className="model-row">
                        <div className="model-row-main">
                          <div className="model-row-title">
                            <span className="model-row-id" title={item.model}>
                              {item.model}
                            </span>
                            {isDefault ? (
                              <span className="model-badge model-badge--primary">默认</span>
                            ) : null}
                            {effectiveEffort ? (
                              <span className="model-badge">{effectiveEffort}</span>
                            ) : null}
                            {effectiveImages ? <span className="model-badge">图片</span> : null}
                          </div>
                          <div className="model-row-actions">
                            {!isDefault ? (
                              <button
                                type="button"
                                className="model-btn"
                                onClick={() => {
                                  setDefaultProviderId(activeProvider.id)
                                  setDefaultModel(item.model)
                                }}
                              >
                                <Star size={12} />
                                设为默认
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="model-btn"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedModelKey(isExpanded ? null : rowKey)
                              }
                            >
                              <SlidersHorizontal size={12} />
                              参数
                            </button>
                            <button
                              type="button"
                              className="model-btn model-btn--danger"
                              aria-label={`移除模型 ${item.model}`}
                              disabled={activeProvider.models.length <= 1}
                              onClick={() => removeModelFromActive(item.model)}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>

                        {isExpanded ? (
                          <div className="model-row-editor">
                            <label className="model-field">
                              推理强度覆盖
                              <select
                                aria-label={`模型推理强度 ${item.model}`}
                                value={item.reasoning_effort || ''}
                                onChange={(e) =>
                                  updateModelVariant(activeProvider.id, item.model, {
                                    reasoning_effort: e.target.value || null,
                                  })
                                }
                              >
                                <option value="">沿用供应商默认</option>
                                {REASONING_EFFORTS.map((effort) => (
                                  <option key={effort} value={effort}>
                                    {effort}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="model-field">
                              图片输入
                              <select
                                aria-label={`模型图片输入 ${item.model}`}
                                value={
                                  item.supports_images == null
                                    ? 'inherit'
                                    : item.supports_images
                                      ? 'on'
                                      : 'off'
                                }
                                onChange={(e) =>
                                  updateModelVariant(activeProvider.id, item.model, {
                                    supports_images:
                                      e.target.value === 'inherit'
                                        ? null
                                        : e.target.value === 'on',
                                  })
                                }
                              >
                                <option value="inherit">沿用供应商默认</option>
                                <option value="on">支持图片</option>
                                <option value="off">仅文本</option>
                              </select>
                            </label>
                            <label className="model-field">
                              上下文窗口 tokens
                              <input
                                aria-label={`模型上下文 ${item.model}`}
                                type="number"
                                min={8000}
                                placeholder={`沿用 ${activeProvider.context_tokens}`}
                                value={item.context_tokens ?? ''}
                                onChange={(e) =>
                                  updateModelVariant(activeProvider.id, item.model, {
                                    context_tokens: e.target.value
                                      ? Number(e.target.value)
                                      : null,
                                  })
                                }
                              />
                            </label>
                            <label className="model-field">
                              输出上限 tokens
                              <input
                                aria-label={`模型输出上限 ${item.model}`}
                                type="number"
                                min={512}
                                placeholder={`沿用 ${activeProvider.output_tokens}`}
                                value={item.output_tokens ?? ''}
                                onChange={(e) =>
                                  updateModelVariant(activeProvider.id, item.model, {
                                    output_tokens: e.target.value
                                      ? Number(e.target.value)
                                      : null,
                                  })
                                }
                              />
                            </label>
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </div>

                <div className="model-add-inline">
                  <input
                    aria-label="新增模型名称"
                    maxLength={200}
                    value={newModelInput}
                    onChange={(e) => setNewModelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        addModelToActive(newModelInput)
                      }
                    }}
                    placeholder="输入模型 ID（如 gpt-5.4 / deepseek-chat），回车添加"
                  />
                  <button
                    type="button"
                    className="model-btn"
                    disabled={!newModelInput.trim() || activeProvider.models.length >= 32}
                    onClick={() => addModelToActive(newModelInput)}
                  >
                    <Plus size={13} />
                    添加模型
                  </button>
                </div>

                {discovered ? (
                  <div className="model-discover-panel" role="region" aria-label="可用模型列表">
                    <div className="model-card-header">
                      <strong>发现 {discovered.length} 个可用模型</strong>
                      <div className="model-row-actions">
                        {activeProvider.auth_mode === 'openai_native' && discovered.length > 0 ? (
                          <button
                            type="button"
                            className="model-btn"
                            onClick={() => setConfirmSyncAll(true)}
                          >
                            一键同步全部（上限 16 个）
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="model-btn"
                          onClick={() => setDiscovered(null)}
                        >
                          收起
                        </button>
                      </div>
                    </div>
                    <input
                      aria-label="筛选可用模型"
                      className="model-discover-search"
                      value={discoverFilter}
                      onChange={(e) => setDiscoverFilter(e.target.value)}
                      placeholder="按关键字搜索模型…"
                    />
                    <div className="model-discover-list">
                      {filteredDiscovered.length === 0 ? (
                        <small className="model-muted-note">未匹配到模型。</small>
                      ) : (
                        filteredDiscovered.map((candidate) => {
                          const enabled = activeProvider.models.some(
                            (m) => m.model === candidate.id,
                          )
                          return (
                            <div key={candidate.id} className="model-discover-item">
                              <span>{candidate.id}</span>
                              <button
                                type="button"
                                className="model-btn"
                                disabled={
                                  enabled
                                    ? activeProvider.models.length <= 1
                                    : activeProvider.models.length >= 32
                                }
                                title={
                                  enabled && activeProvider.models.length <= 1
                                    ? '每个供应商至少保留 1 个模型'
                                    : undefined
                                }
                                onClick={() =>
                                  enabled
                                    ? removeModelFromActive(candidate.id)
                                    : addModelToActive(candidate.id, candidate)
                                }
                              >
                                {enabled ? (
                                  <>
                                    <Check size={12} /> 已添加
                                  </>
                                ) : (
                                  <>
                                    <Plus size={12} /> 添加
                                  </>
                                )}
                              </button>
                            </div>
                          )
                        })
                      )}
                    </div>
                  </div>
                ) : null}

              </section>

              <details className="model-advanced">
                <summary>高级协议与默认参数</summary>
                <div className="model-advanced-body">
                  <label className="model-checkbox-row" style={{ marginBottom: 8 }}>
                    <input
                      type="checkbox"
                      checked={agentModelSelection}
                      onChange={(e) => setAgentModelSelection(e.target.checked)}
                    />
                    <span>允许子智能体选择目录中的模型及推理强度</span>
                  </label>
                  <div className="model-grid-2">
                    <label className="model-field">
                      流式输出
                      <select
                        value={activeProvider.streaming ? 'on' : 'off'}
                        onChange={(e) =>
                          updateProvider(activeProvider.id, (p) => ({
                            ...p,
                            streaming: e.target.value === 'on',
                          }))
                        }
                      >
                        <option value="on">开启</option>
                        <option value="off">关闭（兼容优先）</option>
                      </select>
                    </label>
                    <label className="model-field">
                      流式用量报告
                      <select
                        value={activeProvider.stream_usage ? 'on' : 'off'}
                        onChange={(e) =>
                          updateProvider(activeProvider.id, (p) => ({
                            ...p,
                            stream_usage: e.target.value === 'on',
                          }))
                        }
                      >
                        <option value="off">关闭</option>
                        <option value="on">提供商支持 include_usage</option>
                      </select>
                    </label>
                    <label className="model-field">
                      默认图片输入
                      <select
                        aria-label="模型图片输入"
                        value={activeProvider.supports_images ? 'on' : 'off'}
                        onChange={(e) =>
                          updateProvider(activeProvider.id, (p) => ({
                            ...p,
                            supports_images: e.target.value === 'on',
                          }))
                        }
                      >
                        <option value="off">关闭（文本模型）</option>
                        <option value="on">支持图片附件和截图</option>
                      </select>
                    </label>
                    {activeProvider.protocol === 'chat' ? (
                      <label className="model-field">
                        Chat 输出预算字段
                        <select
                          aria-label="Chat输出预算字段"
                          value={activeProvider.chat_output_tokens_field || 'max_tokens'}
                          onChange={(e) =>
                            updateProvider(activeProvider.id, (p) => ({
                              ...p,
                              chat_output_tokens_field: e.target.value as
                                | 'max_tokens'
                                | 'max_completion_tokens',
                            }))
                          }
                        >
                          <option value="max_tokens">max_tokens（兼容默认）</option>
                          <option value="max_completion_tokens">
                            max_completion_tokens（推理与输出总和）
                          </option>
                        </select>
                      </label>
                    ) : null}
                    <label className="model-field">
                      默认上下文窗口 tokens
                      <input
                        type="number"
                        min={8000}
                        value={activeProvider.context_tokens_draft}
                        onChange={(e) => {
                          const raw = e.target.value
                          const parsed = Number(raw)
                          updateProvider(activeProvider.id, (p) => ({
                            ...p,
                            context_tokens_draft: raw,
                            ...(raw.trim() && Number.isFinite(parsed) ? { context_tokens: parsed } : {}),
                          }))
                        }}
                      />
                    </label>
                    <label className="model-field">
                      默认输出上限 tokens
                      <input
                        type="number"
                        min={512}
                        value={activeProvider.output_tokens_draft}
                        onChange={(e) => {
                          const raw = e.target.value
                          const parsed = Number(raw)
                          updateProvider(activeProvider.id, (p) => ({
                            ...p,
                            output_tokens_draft: raw,
                            ...(raw.trim() && Number.isFinite(parsed) ? { output_tokens: parsed } : {}),
                          }))
                        }}
                      />
                    </label>
                  </div>
                </div>
              </details>
            </div>
          </div>
          </fieldset>
        ) : null}

        {running ? <p className="model-settings-notice">任务正在运行，结束后可以修改。</p> : null}
        {error && activeProvider ? (
          <p className="error-box" role="alert">
            {error}
          </p>
        ) : null}
        {savedNotice ? (
          <p className="model-test-status ok" role="status">
            {savedNotice}
          </p>
        ) : null}
      </div>

      <footer className="model-manager-footer">
        <div className="model-footer-meta">
          {dirty ? <span className="model-badge model-badge--warn">有未保存的更改</span> : null}
          <small className="model-footer-hint">
            Key 仅保存在本机服务端，不回显到网页。保存后新任务立即生效，无需重启。
          </small>
        </div>
        <div className="model-manager-footer-actions">
          {mode === 'dialog' ? (
            <button type="button" className="model-btn" disabled={busy} onClick={requestClose}>
              取消
            </button>
          ) : null}
          <button
            className="model-btn model-btn--primary model-settings-save"
            type="submit"
            disabled={!loaded || busy || running || providers.length === 0}
          >
            {busy ? '正在保存…' : '保存并使用'}
          </button>
        </div>
      </footer>

      <ConfirmDialog
        open={Boolean(confirmRemove)}
        title="移除模型供应商"
        message={
          confirmRemove
            ? `确认移除供应商「${confirmRemove.name || confirmRemove.id}」及其 ${confirmRemove.models.length} 个模型？保存后将正式生效。`
            : ''
        }
        confirmLabel="移除"
        danger
        onCancel={() => setConfirmRemove(null)}
        onConfirm={() => {
          if (confirmRemove) removeProvider(confirmRemove.id)
          setConfirmRemove(null)
        }}
      />

      <ConfirmDialog
        open={confirmSyncAll}
        title="同步全部发现的模型"
        message={`将用发现列表中的前 ${Math.min(16, discovered?.length ?? 0)} 个模型替换当前供应商的模型列表（单次同步上限 16 个），现有模型自定义参数将被覆盖。`}
        confirmLabel="确认同步"
        onCancel={() => setConfirmSyncAll(false)}
        onConfirm={applySyncAll}
      />

      <ConfirmDialog
        open={confirmDiscard}
        title="放弃未保存的更改？"
        message="当前模型配置还有尚未保存的更改，关闭后这些修改将会丢失。"
        confirmLabel="放弃并关闭"
        cancelLabel="继续编辑"
        danger
        onCancel={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false)
          onClose?.()
        }}
      />
    </form>
  )
}

export function ModelSettings({
  running,
  onClose,
  onSaved,
}: {
  running: boolean
  onClose: () => void
  onSaved: (model: ModelInfo) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const requestCloseRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
    return () => {
      if (el?.open) el.close()
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      className="model-settings model-settings--wide"
      aria-labelledby="model-settings-title"
      onCancel={(event) => {
        event.preventDefault()
        if (requestCloseRef.current) requestCloseRef.current()
        else onClose()
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        ) {
          if (requestCloseRef.current) requestCloseRef.current()
          else onClose()
        }
      }}
    >
      <ModelProvidersManager
        mode="dialog"
        running={running}
        onClose={onClose}
        onSaved={onSaved}
        requestCloseRef={requestCloseRef}
      />
    </dialog>
  )
}
