import type { ModelProviderInfo, OpenAiAuthSource, ProviderAuthMode } from '../types'

export interface ProviderPreset {
  id: string
  name: string
  description: string
  auth_mode?: ProviderAuthMode
  openai_auth_source?: OpenAiAuthSource | null
  base_url: string
  protocol: 'chat' | 'responses'
  streaming: boolean
  stream_usage: boolean
  supports_images: boolean
  chat_output_tokens_field: 'max_tokens' | 'max_completion_tokens'
  context_tokens: number
  output_tokens: number
  requires_key: boolean
  suggested_models: string[]
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'antigravity-acp',
    name: 'Antigravity 本机账号（ACP）',
    description: '复用本机 Antigravity 客户端 / agy CLI 登录态与订阅额度，免 Gemini API Key',
    auth_mode: 'antigravity_acp',
    openai_auth_source: null,
    base_url: '',
    protocol: 'responses',
    streaming: true,
    stream_usage: true,
    supports_images: true,
    chat_output_tokens_field: 'max_completion_tokens',
    context_tokens: 1000000,
    output_tokens: 65536,
    requires_key: false,
    suggested_models: [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ],
  },
  {
    id: 'openai-codex',
    name: 'OpenAI 账号（Codex 原生）',
    description: '登录 ChatGPT / OpenAI 账号或复用本机 ~/.codex 登录态，免 API Key',
    auth_mode: 'openai_native',
    openai_auth_source: 'workbench_isolated',
    base_url: '',
    protocol: 'responses',
    streaming: true,
    stream_usage: true,
    supports_images: true,
    chat_output_tokens_field: 'max_completion_tokens',
    context_tokens: 272000,
    output_tokens: 32768,
    requires_key: false,
    suggested_models: [],
  },
  {
    id: 'openai',
    name: 'OpenAI（API Key）',
    description: '官方 Responses 接口，使用 OpenAI API Key 按量计费',
    base_url: 'https://api.openai.com/v1',
    protocol: 'responses',
    streaming: true,
    stream_usage: true,
    supports_images: true,
    chat_output_tokens_field: 'max_completion_tokens',
    context_tokens: 128000,
    output_tokens: 16384,
    requires_key: true,
    suggested_models: ['gpt-5.4', 'gpt-5.4-mini'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    description: '统一聚合网关（Claude / Gemini / GPT / DeepSeek）',
    base_url: 'https://openrouter.ai/api/v1',
    protocol: 'chat',
    streaming: true,
    stream_usage: true,
    supports_images: true,
    chat_output_tokens_field: 'max_tokens',
    context_tokens: 128000,
    output_tokens: 8192,
    requires_key: true,
    suggested_models: [],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    description: 'DeepSeek 官方 Chat Completions 接口',
    base_url: 'https://api.deepseek.com/v1',
    protocol: 'chat',
    streaming: true,
    stream_usage: true,
    supports_images: false,
    chat_output_tokens_field: 'max_tokens',
    context_tokens: 64000,
    output_tokens: 8192,
    requires_key: true,
    suggested_models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'ollama',
    name: '本地 Ollama',
    description: '本机免密钥模型服务（127.0.0.1:11434）',
    base_url: 'http://127.0.0.1:11434/v1',
    protocol: 'chat',
    streaming: true,
    stream_usage: false,
    supports_images: false,
    chat_output_tokens_field: 'max_tokens',
    context_tokens: 32000,
    output_tokens: 8192,
    requires_key: false,
    suggested_models: [],
  },
  {
    id: 'lmstudio',
    name: '本地 LM Studio',
    description: '本机免密钥模型服务（127.0.0.1:1234）',
    base_url: 'http://127.0.0.1:1234/v1',
    protocol: 'chat',
    streaming: true,
    stream_usage: false,
    supports_images: false,
    chat_output_tokens_field: 'max_tokens',
    context_tokens: 32000,
    output_tokens: 8192,
    requires_key: false,
    suggested_models: [],
  },
  {
    id: 'custom',
    name: '自定义兼容网关',
    description: '自建中转站、Azure/代理或任意 OpenAI 兼容服务',
    base_url: '',
    protocol: 'chat',
    streaming: true,
    stream_usage: false,
    supports_images: false,
    chat_output_tokens_field: 'max_tokens',
    context_tokens: 64000,
    output_tokens: 8192,
    requires_key: true,
    suggested_models: [],
  },
]

export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
] as const

export function createProviderFromPreset(
  preset: ProviderPreset,
  existingIds: Set<string>,
): ModelProviderInfo {
  let id = preset.id
  let suffix = 2
  while (existingIds.has(id)) {
    id = `${preset.id}-${suffix++}`
  }
  return {
    id,
    name: suffix > 2 ? `${preset.name} ${suffix - 1}` : preset.name,
    preset: preset.id,
    auth_mode: preset.auth_mode || 'api_key',
    openai_auth_source: preset.openai_auth_source ?? null,
    base_url: preset.base_url,
    has_api_key: false,
    protocol: preset.protocol,
    streaming: preset.streaming,
    stream_usage: preset.stream_usage,
    supports_images: preset.supports_images,
    reasoning_effort: null,
    chat_output_tokens_field: preset.chat_output_tokens_field,
    context_tokens: preset.context_tokens,
    output_tokens: preset.output_tokens,
    models: preset.suggested_models.map((model) => ({ model, reasoning_effort: null })),
  }
}
