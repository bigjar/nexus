import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Archive,
  Check,
  Columns2,
  Eye,
  FolderGit2,
  GitBranch,
  GitMerge,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { formatError } from '../lib/errors'
import { ConfirmDialog } from './InteractionSurface'

interface WorktreeItem {
  id: string
  root: string
  status: string
  branch?: string
  project_id?: string
}

interface PendingOp {
  id: string
  binding_id: string
  status: string
  error?: string
  snapshot?: unknown
}

interface WorktreePreview {
  id: string
  root: string
  status: string
  source: string
  diff: string
  digest: string
  setup: string[][]
  source_clean: boolean
  source_unchanged: boolean
  head?: string
  recovery?: {
    digest: string
    can_archive?: boolean
    can_restore?: boolean
    effect?: string
    snapshot?: { ignored_count?: number; commit?: string }
  }
}

export interface DashboardRunSummary {
  id: string
  title: string
  modeLabel: string
  status: string
  statusLabel: string
  dotClass: string
  pillClass: string
  baseSha: string
  acceptedTasks: number
  totalTasks: number
  pendingApprovals: number
  totalTokens: number
}

interface OrchestratorWorktreesProps {
  projectName: string
  runs: DashboardRunSummary[]
  onOpenRun: (runId: string, splitMode: boolean, view?: 'stream' | 'diff' | 'merge') => void
  onNewRun: () => void
  onOpenTerminal: () => void
}

async function worktreeApi(path: string, init?: RequestInit) {
  const response = await fetch('/api/runtime/worktrees' + path, init)
  const result = await response.json()
  if (!response.ok) throw new Error(result.detail ?? 'Worktree 操作失败')
  return result
}

function worktreeStatusLabel(status: string): string {
  const map: Record<string, string> = {
    active: '活跃',
    ready: '就绪',
    archived: '已归档',
    removed: '已清理',
    dirty: '有改动',
  }
  return map[status] || status
}

function worktreeStatusPill(status: string): string {
  if (status === 'active' || status === 'ready') return 'orch-pill orch-pill--ok orch-pill--xs'
  if (status === 'archived') return 'orch-pill orch-pill--warn orch-pill--xs'
  if (status === 'removed') return 'orch-pill orch-pill--xs'
  return 'orch-pill orch-pill--running orch-pill--xs'
}

function shortRootName(root: string): string {
  const parts = root.replace(/\/+$/, '').split('/')
  return parts.slice(-2).join('/') || root
}

export function OrchestratorWorktrees({
  projectName,
  runs,
  onOpenRun,
  onNewRun,
  onOpenTerminal,
}: OrchestratorWorktreesProps) {
  const [items, setItems] = useState<WorktreeItem[]>([])
  const [operations, setOperations] = useState<PendingOp[]>([])
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<WorktreePreview | null>(null)
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null)
  const [reviewed, setReviewed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [reconcilingOp, setReconcilingOp] = useState<PendingOp | null>(null)
  const previewSeq = useRef(0)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await worktreeApi('')
      setItems((data.worktrees || []) as WorktreeItem[])
      setOperations((data.operations || []) as PendingOp[])
    } catch (caught) {
      setError(formatError(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const loadPreview = async (id: string) => {
    const seq = ++previewSeq.current
    setReviewed(false)
    setPreview(null)
    setError('')
    setMessage('')
    setPreviewLoadingId(id)
    try {
      const data = await worktreeApi('/' + encodeURIComponent(id))
      if (seq === previewSeq.current) setPreview(data as WorktreePreview)
    } catch (caught) {
      if (seq === previewSeq.current) setError(formatError(caught))
    } finally {
      if (seq === previewSeq.current) setPreviewLoadingId(null)
    }
  }

  const runAction = async (action: string) => {
    if (!preview) return
    setBusy(true)
    setMessage('')
    setError('')
    try {
      const result = await worktreeApi('/' + encodeURIComponent(preview.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          digest:
            action === 'archive' || action === 'restore'
              ? preview.recovery?.digest
              : preview.digest,
          operation_id: crypto.randomUUID(),
        }),
      })
      setMessage(`操作完成：${worktreeStatusLabel(result.status || action)}`)
      setPreview(null)
      setReviewed(false)
      await refresh()
    } catch (caught) {
      setError(formatError(caught))
      setReviewed(false)
    } finally {
      setBusy(false)
    }
  }

  const reconcile = async (op: PendingOp) => {
    setReconcilingOp(null)
    setBusy(true)
    setMessage('')
    setError('')
    try {
      await worktreeApi('/' + encodeURIComponent(op.binding_id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reconcile', operation_id: op.id, reviewed: true }),
      })
      await refresh()
      setMessage(`已核对并同步操作 ${op.id} 的目录状态`)
    } catch (caught) {
      setError(formatError(caught))
    } finally {
      setBusy(false)
    }
  }

  const pendingOps = operations.filter((o) => o.status === 'unknown' || o.status === 'executing')
  const activeItems = items.filter((w) => w.status !== 'removed')

  return (
    <div className="orch-dashboard-wrap">
      {/* Header Row */}
      <div className="orch-row-between">
        <div>
          <strong style={{ fontSize: 16 }}>Worktree 项目看板（{projectName}）</strong>
          <div className="orch-row-meta" style={{ marginTop: 2 }}>
            集中监控所有活跃多 Agent 编排沙箱与托管 Git Worktree，一键进入并排分屏、Diff 预览或归档清理。
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="orch-btn orch-btn--sm" onClick={onOpenTerminal}>
            打开终端
          </button>
          <button
            type="button"
            className="orch-btn orch-btn--sm"
            disabled={loading || busy}
            onClick={() => void refresh()}
          >
            <RefreshCw size={12} />
            刷新
          </button>
          <button type="button" className="orch-btn orch-btn--primary orch-btn--sm" onClick={onNewRun}>
            <Plus size={12} />
            新建编排
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="orch-stat-grid orch-tabular">
        <div>
          <small>编排任务</small>
          <strong>{runs.length}</strong>
        </div>
        <div>
          <small>活跃托管 Worktree</small>
          <strong>{activeItems.length}</strong>
        </div>
        <div>
          <small>待核对快照操作</small>
          <strong style={{ color: pendingOps.length > 0 ? 'var(--status-warn)' : 'var(--status-ok)' }}>
            {pendingOps.length}
          </strong>
        </div>
      </div>

      {error ? (
        <div className="orch-callout orch-callout--err" role="alert">
          {error}
        </div>
      ) : null}
      {message ? (
        <div className="orch-callout" role="status">
          <span style={{ color: 'var(--status-ok)', fontSize: 13 }}>{message}</span>
        </div>
      ) : null}

      {/* Pending Reconcile Operations */}
      {pendingOps.length > 0 ? (
        <section className="orch-callout orch-callout--warn">
          {pendingOps.map((op) => (
            <div key={op.id} className="orch-row-between">
              <div className="orch-row-meta">
                <strong style={{ color: 'var(--text)' }}>需核对快照操作</strong>
                <code>{op.id}</code>
                <span>状态：{op.status}</span>
              </div>
              <button
                type="button"
                className="orch-btn orch-btn--sm"
                disabled={busy}
                onClick={() => setReconcilingOp(op)}
              >
                核对并同步状态
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {/* Section 1: Active Orchestration Worktrees */}
      <section className="orch-dash-section">
        <div className="orch-dash-section-head">
          <h3>多 Agent 编排沙箱</h3>
          <span className="orch-tabular">{runs.length} 项</span>
        </div>
        {runs.length === 0 ? (
          <div className="orch-dash-empty">
            <span>当前项目还没有多 Agent 编排记录。</span>
            <button type="button" className="orch-btn orch-btn--sm" onClick={onNewRun}>
              发起第一次编排
            </button>
          </div>
        ) : (
          <div className="orch-wt-grid">
            {runs.map((run) => (
              <article key={run.id} className="orch-wt-card">
                <div className="orch-row-between">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                    <span className={run.dotClass} />
                    <strong className="orch-truncate" title={run.title}>
                      {run.title}
                    </strong>
                  </div>
                  <span className={run.pillClass}>{run.statusLabel}</span>
                </div>
                <div className="orch-row-meta orch-tabular">
                  <span>{run.modeLabel}</span>
                  <span>·</span>
                  <span>
                    子任务 {run.acceptedTasks}/{run.totalTasks}
                  </span>
                  <span>·</span>
                  <span>{run.totalTokens.toLocaleString()} tok</span>
                  <span>·</span>
                  <code>base {run.baseSha.slice(0, 7)}</code>
                </div>
                {run.pendingApprovals > 0 ? (
                  <div className="orch-row-meta">
                    <span className="orch-pill orch-pill--warn orch-pill--xs">
                      {run.pendingApprovals} 项权限待确认
                    </span>
                  </div>
                ) : null}
                <div className="orch-wt-actions">
                  <button
                    type="button"
                    className="orch-btn orch-btn--sm"
                    onClick={() => onOpenRun(run.id, false, 'stream')}
                  >
                    <Play size={12} />
                    实时流
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn--sm"
                    onClick={() => onOpenRun(run.id, true, 'stream')}
                  >
                    <Columns2 size={12} />
                    并排分屏
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn--sm"
                    onClick={() => onOpenRun(run.id, false, 'diff')}
                  >
                    Diff
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn--sm"
                    onClick={() => onOpenRun(run.id, false, 'merge')}
                  >
                    <GitMerge size={12} />
                    合入
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Section 2: Managed Runtime Git Worktrees */}
      <section className="orch-dash-section">
        <div className="orch-dash-section-head">
          <h3>托管 Git Worktree 目录</h3>
          <span className="orch-tabular">{items.length} 个目录</span>
        </div>
        {loading && items.length === 0 ? (
          <div className="orch-dash-empty">正在扫描托管 Worktree…</div>
        ) : items.length === 0 ? (
          <div className="orch-dash-empty">
            <span>暂无独立托管 Git Worktree（启动隔离任务后将自动显示在此）。</span>
          </div>
        ) : (
          <div className="orch-wt-grid">
            {items.map((item) => (
              <article key={item.id} className="orch-wt-card">
                <div className="orch-row-between">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                    <FolderGit2 size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                    <strong className="orch-truncate" title={item.root}>
                      {shortRootName(item.root)}
                    </strong>
                  </div>
                  <span className={worktreeStatusPill(item.status)}>
                    {worktreeStatusLabel(item.status)}
                  </span>
                </div>
                <div className="orch-row-meta">
                  <code className="orch-truncate" title={item.root}>
                    {item.root}
                  </code>
                </div>
                <div className="orch-wt-actions">
                  <button
                    type="button"
                    className="orch-btn orch-btn--sm"
                    disabled={busy || item.status === 'removed' || previewLoadingId === item.id}
                    onClick={() => void loadPreview(item.id)}
                  >
                    <Eye size={12} />
                    {previewLoadingId === item.id ? '读取差异…' : '预览差异与操作'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Worktree Preview & Safe Action Panel */}
      {preview ? (
        <section className="orch-card" aria-label="Worktree 差异预览">
          <div className="orch-row-between">
            <div>
              <strong style={{ fontSize: 14.5 }}>Worktree 差异与安全操作</strong>
              <div className="orch-row-meta" style={{ marginTop: 3 }}>
                <span>源目录：{preview.source}</span>
                {preview.head ? <code>HEAD {preview.head.slice(0, 8)}</code> : null}
                <span
                  className={
                    preview.source_clean && preview.source_unchanged
                      ? 'orch-pill orch-pill--ok orch-pill--xs'
                      : 'orch-pill orch-pill--warn orch-pill--xs'
                  }
                >
                  {preview.status === 'archived'
                    ? '已归档，可快照恢复'
                    : preview.source_clean && preview.source_unchanged
                      ? '源目录洁净 · 可核对合入'
                      : '源目录有变更'}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="orch-btn orch-btn--ghost orch-btn--sm"
              aria-label="关闭差异预览"
              onClick={() => setPreview(null)}
            >
              <X size={14} />
            </button>
          </div>

          {preview.recovery ? (
            <div className="orch-row-meta">
              <span>
                {preview.recovery.effect || `恢复快照：${preview.recovery.snapshot?.commit || ''}`}
                {preview.recovery.snapshot?.ignored_count
                  ? ` · ${preview.recovery.snapshot.ignored_count} 个忽略文件需先另行保存`
                  : ''}
              </span>
            </div>
          ) : null}

          <pre className="orch-wt-diff-pre">{preview.diff || '当前目录无文件差异'}</pre>

          <label className="orch-wt-confirm-check">
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => setReviewed(e.target.checked)}
            />
            <span>已核对上述差异与影响范围，允许执行 Worktree 操作</span>
          </label>

          <div className="orch-wt-actions">
            {preview.status === 'archived' ? (
              <button
                type="button"
                className="orch-btn orch-btn--primary orch-btn--sm"
                disabled={busy || !reviewed || preview.recovery?.can_restore !== true}
                onClick={() => void runAction('restore')}
              >
                <RotateCcw size={12} />
                恢复快照
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="orch-btn orch-btn--primary orch-btn--sm"
                  disabled={busy || !reviewed}
                  onClick={() => void runAction('apply')}
                >
                  <GitBranch size={12} />
                  合入源目录
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn--sm"
                  disabled={busy || !reviewed || !preview.setup.length}
                  onClick={() => void runAction('initialize')}
                >
                  <Check size={12} />
                  执行初始化
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn--sm"
                  disabled={busy || !reviewed || preview.recovery?.can_archive !== true}
                  onClick={() => void runAction('archive')}
                >
                  <Archive size={12} />
                  快照归档
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn--danger orch-btn--sm"
                  disabled={busy || !reviewed}
                  onClick={() => void runAction('remove')}
                >
                  <Trash2 size={12} />
                  清理空净目录
                </button>
              </>
            )}
          </div>
        </section>
      ) : null}

      <ConfirmDialog
        open={Boolean(reconcilingOp)}
        title="核对并同步目录状态？"
        message={
          reconcilingOp
            ? `确认已核对目录与快照操作 ${reconcilingOp.id}？此操作仅核对并同步状态，不会重放归档或恢复。`
            : ''
        }
        confirmLabel="确认同步"
        busy={busy}
        onCancel={() => setReconcilingOp(null)}
        onConfirm={() => {
          if (reconcilingOp) void reconcile(reconcilingOp)
        }}
      />
    </div>
  )
}
