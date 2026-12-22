import {useEffect, useState} from 'react'
import {Activity, AlertTriangle, Clock, Cpu, Download, FileCode, RefreshCw, Send, Server} from 'lucide-react'
import type {
  DiagnosticsResponseDto,
  ObservabilitySummaryDto,
  RunMetricSummaryDto,
  TelemetrySettingsDto,
  TraceSpanDto,
} from '../generated/contracts'
import {formatError} from '../lib/errors'
import './ObservabilityPanel.css'

function validateOtlpUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return '请填写有效的 HTTP(S) OTLP Endpoint 地址。'
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'OTLP Endpoint 必须以 http:// 或 https:// 开头。'
    }
    return ''
  } catch {
    return 'OTLP Endpoint URL 格式无效，例如 http://127.0.0.1:4318/v1/traces。'
  }
}

type RunTraceResponse = {
  metric: RunMetricSummaryDto
  spans: TraceSpanDto[]
  tool_breakdown: Record<string, {calls: number; errors: number; total_ms: number}>
}

function fmtMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value < 1000) return `${Math.round(value)} ms`
  return `${(value / 1000).toFixed(2)} s`
}

function fmtPct(rate: number): string {
  return `${(Math.max(0, Math.min(1, rate)) * 100).toFixed(1)}%`
}

function downloadBlob(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], {type}))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const OUTCOME_LABELS: Record<string, string> = {
  completed: '正常完成',
  delivery_attention: '交付待核对',
  budget_exhausted: '预算耗尽',
  cancelled: '已取消',
  interrupted: '运行中断',
  permission_denied: '权限拒绝',
  provider_error: '供应商异常',
  tool_failure: '工具失败',
  failed: '运行失败',
}

const SPAN_KIND_LABELS: Record<string, string> = {
  run: '总运行',
  model: '模型调用',
  tool: '工具执行',
  subagent: '子智能体',
  hook: '插件 Hook',
  delivery: '交付校验',
}

export function ObservabilityPanel({visible = true}: {visible?: boolean}) {
  const [days, setDays] = useState(30)
  const [summary, setSummary] = useState<ObservabilitySummaryDto | null>(null)
  const [runs, setRuns] = useState<RunMetricSummaryDto[]>([])
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResponseDto | null>(null)
  const [telemetry, setTelemetry] = useState<TelemetrySettingsDto | null>(null)
  const [selectedRunId, setSelectedRunId] = useState<string>('')
  const [trace, setTrace] = useState<RunTraceResponse | null>(null)
  const [traceLoading, setTraceLoading] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)

  // OTLP form state
  const [otlpEnabled, setOtlpEnabled] = useState(false)
  const [otlpEndpoint, setOtlpEndpoint] = useState('')
  const [serviceName, setServiceName] = useState('nexus-workbench')
  const [includePrompts, setIncludePrompts] = useState(false)
  const [savingOtlp, setSavingOtlp] = useState(false)
  const [testingOtlp, setTestingOtlp] = useState(false)
  const [otlpFeedback, setOtlpFeedback] = useState<{ok: boolean; text: string} | null>(null)
  const [exportingByRun, setExportingByRun] = useState<Record<string, 'jsonl' | 'eval'>>({})

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void Promise.all([
      fetch(`/api/observability/summary?days=${days}`, {signal: controller.signal}).then(async r => {
        const v = await r.json()
        if (!r.ok) throw new Error(v.detail || '读取观测总览失败')
        return v as ObservabilitySummaryDto
      }),
      fetch('/api/observability/runs?limit=25', {signal: controller.signal}).then(async r => {
        const v = await r.json()
        if (!r.ok) throw new Error(v.detail || '读取运行指标失败')
        return (v.runs || []) as RunMetricSummaryDto[]
      }),
      fetch('/api/diagnostics', {signal: controller.signal}).then(async r => {
        const v = await r.json()
        if (!r.ok) throw new Error(v.detail || '读取运行时诊断失败')
        return v as DiagnosticsResponseDto
      }),
      fetch('/api/observability/settings', {signal: controller.signal}).then(async r => {
        const v = await r.json()
        if (!r.ok) throw new Error(v.detail || '读取遥测配置失败')
        return v as TelemetrySettingsDto
      }),
    ])
      .then(([sum, recentRuns, diag, tel]) => {
        if (controller.signal.aborted) return
        setSummary(sum)
        setRuns(recentRuns)
        setDiagnostics(diag)
        setTelemetry(tel)
        setOtlpEnabled(tel.otlp_enabled)
        setOtlpEndpoint(tel.otlp_endpoint)
        setServiceName(tel.service_name || 'nexus-workbench')
        setIncludePrompts(tel.include_prompts)
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [visible, days, revision])

  useEffect(() => {
    if (!visible || !selectedRunId) {
      setTrace(null)
      return
    }
    const controller = new AbortController()
    setTraceLoading(true)
    void fetch(`/api/observability/runs/${encodeURIComponent(selectedRunId)}/trace`, {
      signal: controller.signal,
    })
      .then(async r => {
        const v = await r.json()
        if (!r.ok) throw new Error(v.detail || '读取轨迹失败')
        if (!controller.signal.aborted) setTrace(v as RunTraceResponse)
      })
      .catch(err => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!controller.signal.aborted) setTraceLoading(false)
      })
    return () => controller.abort()
  }, [visible, selectedRunId])

  const exportJsonl = async (runId: string) => {
    if (exportingByRun[runId]) return
    setExportingByRun(prev => ({...prev, [runId]: 'jsonl'}))
    setError('')
    setNotice('')
    try {
      const res = await fetch(`/api/observability/runs/${encodeURIComponent(runId)}/export.jsonl`)
      const text = await res.text()
      if (!res.ok) throw new Error(text || '导出 JSONL 失败')
      downloadBlob(`nexus-trace-${runId.slice(-12)}.jsonl`, text, 'application/x-ndjson')
      setNotice(`已导出运行 ${runId.slice(-8)} 的 JSONL 轨迹`)
    } catch (err) {
      setError(formatError(err))
    } finally {
      setExportingByRun(prev => {
        const next = {...prev}
        delete next[runId]
        return next
      })
    }
  }

  const exportSanitizedEval = async (runId: string) => {
    if (exportingByRun[runId]) return
    setExportingByRun(prev => ({...prev, [runId]: 'eval'}))
    setError('')
    setNotice('')
    try {
      const res = await fetch(`/api/observability/runs/${encodeURIComponent(runId)}/export-eval`, {
        method: 'POST',
      })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.detail || '导出脱敏评测用例失败')
      downloadBlob(
        `eval-${runId.slice(-12)}.json`,
        JSON.stringify(payload, null, 2),
        'application/json',
      )
      setNotice(`已导出脱敏评测用例（已过滤密钥与本机路径），可直接放入 workbench/evals/ 运行`)
    } catch (err) {
      setError(formatError(err))
    } finally {
      setExportingByRun(prev => {
        const next = {...prev}
        delete next[runId]
        return next
      })
    }
  }

  const saveTelemetry = async () => {
    setOtlpFeedback(null)
    setError('')
    const endpoint = otlpEndpoint.trim()
    if (otlpEnabled || endpoint) {
      const invalid = validateOtlpUrl(endpoint)
      if (invalid) {
        setOtlpFeedback({ok: false, text: invalid})
        return
      }
    }
    setSavingOtlp(true)
    try {
      const res = await fetch('/api/observability/settings', {
        method: 'PUT',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          otlp_enabled: otlpEnabled,
          otlp_endpoint: endpoint,
          service_name: serviceName.trim() || 'nexus-workbench',
          include_prompts: includePrompts,
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '保存遥测设置失败')
      setTelemetry(data as TelemetrySettingsDto)
      setOtlpEndpoint(endpoint)
      setOtlpFeedback({ok: true, text: '遥测导出配置已保存'})
    } catch (err) {
      setOtlpFeedback({ok: false, text: formatError(err)})
    } finally {
      setSavingOtlp(false)
    }
  }

  const testTelemetry = async () => {
    setOtlpFeedback(null)
    setError('')
    const endpoint = otlpEndpoint.trim()
    const invalid = validateOtlpUrl(endpoint)
    if (invalid) {
      setOtlpFeedback({ok: false, text: invalid})
      return
    }
    setTestingOtlp(true)
    try {
      const res = await fetch('/api/observability/settings/test', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({
          otlp_endpoint: endpoint,
          service_name: serviceName.trim() || 'nexus-workbench',
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '测试 OTLP 连接失败')
      const ok = Boolean(data.ok)
      setOtlpFeedback({ok, text: data.message || (ok ? 'OTLP 连接成功' : 'OTLP 连接失败')})
    } catch (err) {
      setOtlpFeedback({ok: false, text: formatError(err)})
    } finally {
      setTestingOtlp(false)
    }
  }

  const waterfallTotalMs = Math.max(
    1,
    trace?.metric.total_ms || 0,
    ...(trace?.spans.map(s => s.start_ms + s.duration_ms) || [1]),
  )

  return (
    <div className="obs-panel" aria-label="可观测性与运行诊断">
      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>运行可观测性总览</h2>
            <p>基于本机 SQLite 轨迹自动统计成功率、TTFT、端到端耗时、模型对比与工具失败分布。</p>
          </div>
          <div className="obs-toolbar">
            <select
              aria-label="统计时间窗口"
              value={days}
              onChange={e => setDays(Number(e.target.value))}
            >
              <option value={7}>最近 7 天</option>
              <option value={30}>最近 30 天</option>
              <option value={90}>最近 90 天</option>
            </select>
            <button
              type="button"
              className="settings-button settings-button--toolbar"
              disabled={loading}
              onClick={() => setRevision(v => v + 1)}
            >
              <RefreshCw size={13} />
              刷新指标
            </button>
          </div>
        </header>

        {error ? (
          <p className="settings-error" role="alert">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="settings-feedback" role="status">
            {notice}
          </p>
        ) : null}

        {loading && !summary ? (
          <p className="obs-empty" role="status">
            正在加载运行可观测性指标…
          </p>
        ) : summary ? (
          <>
            <div className="obs-kpi-grid" role="region" aria-label="关键运行指标">
              <div className="obs-kpi-card">
                <span className="obs-kpi-label">
                  <Activity size={13} /> 成功率（{summary.completed_runs}/{summary.total_runs}）
                </span>
                <strong>{fmtPct(summary.success_rate)}</strong>
                <small>
                  失败 {summary.failed_runs} · 取消 {summary.cancelled_runs} · 待核对{' '}
                  {summary.needs_attention_runs}
                </small>
              </div>
              <div className="obs-kpi-card">
                <span className="obs-kpi-label">
                  <Clock size={13} /> 首字延迟 TTFT（P50 / P95）
                </span>
                <strong>
                  {fmtMs(summary.ttft_p50_ms)} / {fmtMs(summary.ttft_p95_ms)}
                </strong>
                <small>
                  端到端 P50 {fmtMs(summary.duration_p50_ms)} · P95 {fmtMs(summary.duration_p95_ms)}
                </small>
              </div>
              <div className="obs-kpi-card">
                <span className="obs-kpi-label">
                  <AlertTriangle size={13} /> 工具错误率
                </span>
                <strong>{fmtPct(summary.tool_error_rate)}</strong>
                <small>
                  共 {summary.total_tool_calls} 次调用 · {summary.total_tool_errors} 次失败
                </small>
              </div>
              <div className="obs-kpi-card">
                <span className="obs-kpi-label">
                  <Cpu size={13} /> 累计 Token（次均 {summary.avg_tokens_per_run.toLocaleString()}）
                </span>
                <strong>{summary.total_tokens.toLocaleString()}</strong>
                <small>
                  输入 {summary.input_tokens.toLocaleString()} · 输出{' '}
                  {summary.output_tokens.toLocaleString()} · 模型调用 {summary.total_model_calls}
                </small>
              </div>
            </div>

            {summary.by_model.length > 0 ? (
              <div className="obs-card">
                <h3>按模型 / 协议对比</h3>
                <div className="obs-table-wrap">
                  <table className="obs-table">
                    <thead>
                      <tr>
                        <th>模型</th>
                        <th>协议</th>
                        <th>运行数</th>
                        <th>成功率</th>
                        <th>TTFT P50</th>
                        <th>总耗时 P95</th>
                        <th>工具错误率</th>
                        <th>Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.by_model.map(m => (
                        <tr key={`${m.provider}:${m.model}`}>
                          <td>
                            <code>{m.model}</code>
                            {m.provider ? <small className="obs-muted"> ({m.provider})</small> : null}
                          </td>
                          <td>{m.protocol || '—'}</td>
                          <td>{m.runs}</td>
                          <td>{fmtPct(m.success_rate)}</td>
                          <td>{fmtMs(m.ttft_p50_ms)}</td>
                          <td>{fmtMs(m.duration_p95_ms)}</td>
                          <td>{fmtPct(m.tool_error_rate)}</td>
                          <td>{m.total_tokens.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {summary.top_tools.length > 0 ? (
              <div className="obs-card">
                <h3>工具调用与失败排行</h3>
                <div className="obs-table-wrap">
                  <table className="obs-table">
                    <thead>
                      <tr>
                        <th>工具</th>
                        <th>调用次数</th>
                        <th>失败次数</th>
                        <th>错误率</th>
                        <th>平均耗时</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.top_tools.map(t => (
                        <tr key={t.tool}>
                          <td>
                            <code>{t.tool}</code>
                          </td>
                          <td>{t.calls}</td>
                          <td>{t.errors}</td>
                          <td>{fmtPct(t.error_rate)}</td>
                          <td>{fmtMs(t.avg_ms)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </section>

      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>最近运行轨迹与耗时瀑布图</h2>
            <p>点击任一运行查看模型/工具/子智能体耗时分布，或一键导出 JSONL 轨迹与脱敏评测用例。</p>
          </div>
        </header>
        {loading && !summary ? (
          <p className="obs-empty" role="status">
            正在加载运行轨迹…
          </p>
        ) : runs.length === 0 ? (
          <p className="obs-empty">暂无已完成的运行记录。</p>
        ) : (
          <div className="obs-card">
            <div className="obs-table-wrap">
              <table className="obs-table">
                <thead>
                  <tr>
                    <th>运行 ID</th>
                    <th>模型</th>
                    <th>结果</th>
                    <th>TTFT</th>
                    <th>总耗时</th>
                    <th>工具（错/总）</th>
                    <th>Tokens</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map(run => (
                    <tr
                      key={run.run_id}
                      className={selectedRunId === run.run_id ? 'obs-row-selected' : ''}
                    >
                      <td>
                        <button
                          type="button"
                          className="obs-link-btn"
                          onClick={() =>
                            setSelectedRunId(prev => (prev === run.run_id ? '' : run.run_id))
                          }
                        >
                          <code>{run.run_id.slice(-8)}</code>
                        </button>
                      </td>
                      <td>
                        <code>{run.model || '—'}</code>
                      </td>
                      <td>
                        <span className={`obs-badge obs-badge--${run.status}`}>
                          {OUTCOME_LABELS[run.outcome_category] || run.outcome_category}
                        </span>
                      </td>
                      <td>{fmtMs(run.ttft_ms)}</td>
                      <td>{fmtMs(run.total_ms)}</td>
                      <td>
                        {run.tool_error_count}/{run.tool_calls}
                      </td>
                      <td>{run.total_tokens.toLocaleString()}</td>
                      <td>
                        <div className="obs-actions">
                          <button
                            type="button"
                            className="settings-button settings-button--toolbar"
                            title="导出 JSONL 原始轨迹"
                            disabled={Boolean(exportingByRun[run.run_id])}
                            onClick={() => void exportJsonl(run.run_id)}
                          >
                            <Download size={12} />{' '}
                            {exportingByRun[run.run_id] === 'jsonl' ? '导出中…' : 'JSONL'}
                          </button>
                          <button
                            type="button"
                            className="settings-button settings-button--toolbar"
                            title="导出脱敏评测用例（自动过滤密钥和路径）"
                            disabled={Boolean(exportingByRun[run.run_id])}
                            onClick={() => void exportSanitizedEval(run.run_id)}
                          >
                            <FileCode size={12} />{' '}
                            {exportingByRun[run.run_id] === 'eval' ? '导出中…' : '评测用例'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {selectedRunId ? (
              <div className="obs-waterfall" role="region" aria-label="运行耗时瀑布图">
                <div className="obs-waterfall-header">
                  <strong>轨迹瀑布图 · {selectedRunId.slice(-12)}</strong>
                  {trace ? (
                    <span className="obs-muted">
                      总耗时 {fmtMs(trace.metric.total_ms)} · TTFT {fmtMs(trace.metric.ttft_ms)} ·
                      交付状态 {trace.metric.delivery_status}
                    </span>
                  ) : null}
                </div>
                {traceLoading ? <p className="obs-empty">正在加载轨迹…</p> : null}
                {trace && !traceLoading ? (
                  <div className="obs-span-list">
                    {trace.spans.map(span => {
                      const leftPct = Math.min(100, (span.start_ms / waterfallTotalMs) * 100)
                      const widthPct = Math.max(
                        1.5,
                        Math.min(100 - leftPct, (Math.max(span.duration_ms, 1) / waterfallTotalMs) * 100),
                      )
                      return (
                        <div className="obs-span-row" key={span.id}>
                          <div className="obs-span-meta">
                            <span className={`obs-span-tag obs-span-tag--${span.kind}`}>
                              {SPAN_KIND_LABELS[span.kind] || span.kind}
                            </span>
                            <span className="obs-span-name" title={span.detail || span.name}>
                              {span.name}
                            </span>
                          </div>
                          <div className="obs-span-track">
                            <div
                              className={`obs-span-bar obs-span-bar--${span.kind} ${span.status === 'error' || span.status === 'failed' ? 'obs-span-bar--error' : ''}`}
                              style={{left: `${leftPct}%`, width: `${widthPct}%`}}
                              title={`${span.name}: +${span.start_ms}ms, 耗时 ${span.duration_ms}ms (${span.status})`}
                            />
                          </div>
                          <span className="obs-span-dur">{fmtMs(span.duration_ms)}</span>
                        </div>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </section>

      {diagnostics ? (
        <section className="settings-section">
          <header className="settings-section-header">
            <div>
              <h2>宿主运行时诊断</h2>
              <p>实时读取本地 Rust 宿主 `/api/diagnostics`：事件总线、SQLite 连接池与内核池状态。</p>
            </div>
          </header>
          <div className="obs-kpi-grid" role="region" aria-label="宿主运行时诊断">
            <div className="obs-kpi-card">
              <span className="obs-kpi-label">
                <Server size={13} /> 进程运行时间
              </span>
              <strong>{diagnostics.uptime_secs} s</strong>
              <small>当前活跃运行：{diagnostics.active_runs}</small>
            </div>
            <div className="obs-kpi-card">
              <span className="obs-kpi-label">事件总线 EventBus</span>
              <strong>{diagnostics.event_bus.published_run_events.toLocaleString()}</strong>
              <small>
                全局事件 {diagnostics.event_bus.published_global_events} · 订阅{' '}
                {diagnostics.event_bus.global_subscribers}
              </small>
            </div>
            <div className="obs-kpi-card">
              <span className="obs-kpi-label">SQLite 存储（v{diagnostics.store.schema_version}）</span>
              <strong>
                读 {diagnostics.store.read_ops} / 写 {diagnostics.store.write_ops}
              </strong>
              <small>
                读连接池 {diagnostics.store.reader_pool_size} · 慢写(&gt;100ms){' '}
                {diagnostics.store.slow_writes}
              </small>
            </div>
            {diagnostics.inspect_pool ? (
              <div className="obs-kpi-card">
                <span className="obs-kpi-label">App-Server Inspect 池</span>
                <strong>
                  命中 {diagnostics.inspect_pool.hits} / 未中 {diagnostics.inspect_pool.misses}
                </strong>
                <small>
                  失效 {diagnostics.inspect_pool.invalidations} ·{' '}
                  {diagnostics.inspect_pool.warm ? '已预热' : '冷态'}
                </small>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="settings-section">
        <header className="settings-section-header">
          <div>
            <h2>可选 OTLP 遥测导出（OpenTelemetry）</h2>
            <p>
              默认关闭以保护本机隐私；开启后在每次运行结束时向指定 OTLP/HTTP JSON 端点（如
              Jaeger、OTel Collector、Langfuse）异步发送链路 Span。
            </p>
          </div>
        </header>
        <div className="settings-row-group">
          <div className="settings-row">
            <div className="settings-row-label">
              <div>启用 OTLP/HTTP 链路导出</div>
              <small>仅在运行结束时异步上报，失败不阻塞正常对话</small>
            </div>
            <div className="settings-row-control">
              <input
                type="checkbox"
                aria-label="启用 OTLP 导出"
                checked={otlpEnabled}
                onChange={e => setOtlpEnabled(e.target.checked)}
              />
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              <div>OTLP Traces Endpoint</div>
              <small>例如 http://127.0.0.1:4318/v1/traces</small>
            </div>
            <div className="settings-row-control obs-input-wide">
              <input
                type="url"
                aria-label="OTLP Endpoint"
                placeholder="http://127.0.0.1:4318/v1/traces"
                value={otlpEndpoint}
                onChange={e => setOtlpEndpoint(e.target.value)}
              />
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              <div>Service Name</div>
              <small>上报到 OTLP resource 的 service.name</small>
            </div>
            <div className="settings-row-control obs-input-wide">
              <input
                type="text"
                aria-label="OTLP 服务名称"
                value={serviceName}
                onChange={e => setServiceName(e.target.value)}
              />
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              <div>包含提示词摘要（默认关闭）</div>
              <small>关闭时仅上报耗时、状态、Token 与工具名，绝不外发对话正文</small>
            </div>
            <div className="settings-row-control">
              <input
                type="checkbox"
                aria-label="OTLP 包含提示词摘要"
                checked={includePrompts}
                onChange={e => setIncludePrompts(e.target.checked)}
              />
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-label">
              <div>导出状态</div>
              <small>
                {telemetry
                  ? `已导出 ${telemetry.exported_runs} 次 · 失败 ${telemetry.failed_exports} 次${telemetry.last_export_status ? ` · 最近：${telemetry.last_export_status}` : ''}${telemetry.last_export_error ? `（${telemetry.last_export_error}）` : ''}`
                  : '正在读取…'}
              </small>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                className="settings-button settings-button--toolbar"
                disabled={testingOtlp || !otlpEndpoint.trim()}
                onClick={() => void testTelemetry()}
              >
                <Send size={12} /> 测试连接
              </button>
              <button
                type="button"
                className="settings-button settings-button--toolbar"
                disabled={savingOtlp}
                onClick={() => void saveTelemetry()}
              >
                保存遥测配置
              </button>
            </div>
          </div>
        </div>
        {otlpFeedback ? (
          <p
            className={otlpFeedback.ok ? 'settings-feedback obs-feedback--ok' : 'settings-error obs-feedback--error'}
            role={otlpFeedback.ok ? 'status' : 'alert'}
          >
            {otlpFeedback.text}
          </p>
        ) : null}
      </section>
    </div>
  )
}
