import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  Columns2,
  Folder,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequestDraft,
  Globe,
  History,
  Maximize2,
  MessageSquarePlus,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Square,
  TerminalSquare,
  Trash2,
  Trophy,
  X,
} from 'lucide-react'
import { fetchThread, resolveToolApproval } from '../lib/stream'
import type { ConversationMessage, ModelInfo } from '../types'
import { BrowserPanel } from './BrowserPanel'
import { ErrorBoundary } from './ErrorBoundary'
import { OrchestratorTerminalDrawer } from './OrchestratorTerminalDrawer'
import { OrchestratorWorktrees, type DashboardRunSummary } from './OrchestratorWorktrees'
import '../orchestrator.css'

type OrchestrationMode = 'write_review' | 'dag_parallel' | 'compete' | 'coordinator'
type RunStatus =
  | 'planning'
  | 'awaiting_plan_approval'
  | 'running'
  | 'integrating'
  | 'ready_to_merge'
  | 'completed'
  | 'needs_attention'
  | 'cancelled'

type StageView = 'stream' | 'overview' | 'diff' | 'merge'
type ComposerPopover = null | 'author' | 'reviewer' | 'compete' | 'guardrails' | 'project' | 'steerModel'

interface EngineTarget {
  model?: string | null
  reasoning_effort?: string | null
  engine?: string | null
}

interface OrchestrationPolicy {
  max_concurrency: number
  max_review_rounds: number
  require_plan_approval: boolean
  require_merge_approval: boolean
  default_author: EngineTarget
  default_reviewer?: EngineTarget | null
  competitors: EngineTarget[]
  acceptance_commands: string[]
}

interface DiffStats {
  files: number
  additions: number
  deletions: number
}

interface UsageTotals {
  input_tokens: number
  output_tokens: number
  total_tokens: number
}

interface CheckResult {
  command: string
  passed: boolean
  exit_code: number
  output: string
  duration_ms: number
}

interface PathOverlapWarning {
  task_a: string
  task_b: string
  pattern_a: string
  pattern_b: string
}

interface IntegrationConflict {
  task_id: string
  task_title: string
  files: string[]
  message: string
}

interface IntegrationState {
  worktree_key: string
  base_sha: string
  head_sha?: string | null
  digest: string
  integrated_tasks: string[]
  conflicts: IntegrationConflict[]
  diff_stats: DiffStats
  checks: CheckResult[]
  merged_branch?: string | null
  applied_to_workspace: boolean
  updated_at: string
}

interface OrchestrationRun {
  id: string
  project_id: string
  title: string
  goal: string
  mode: OrchestrationMode
  status: RunStatus
  base_sha: string
  policy: OrchestrationPolicy
  path_overlaps: PathOverlapWarning[]
  integration?: IntegrationState | null
  error?: string | null
  created_at: string
  updated_at: string
}

interface OrchestrationTask {
  id: string
  run_id: string
  key: string
  title: string
  spec: string
  depends_on: string[]
  owned_paths: string[]
  acceptance_commands: string[]
  assigned_author?: EngineTarget | null
  assigned_reviewer?: EngineTarget | null
  status: string
  worktree_key?: string | null
  accepted_dispatch_id?: string | null
  review_round: number
  max_review_rounds: number
  error?: string | null
}

interface OrchestrationDispatch {
  id: string
  run_id: string
  task_id: string
  role: 'planner' | 'author' | 'reviewer'
  attempt: number
  engine: string
  model: string
  workbench_thread_id?: string | null
  workbench_run_id?: string | null
  worktree_key?: string | null
  status: string
  summary?: string | null
  error?: string | null
  diff_stats: DiffStats
  checks: CheckResult[]
  usage: UsageTotals
  started_at?: string | null
  finished_at?: string | null
}

interface ReviewFinding {
  severity: 'blocker' | 'major' | 'minor' | 'nit'
  path: string
  line?: number | null
  comment: string
  suggestion?: string | null
}

interface ReviewArtifact {
  id: string
  run_id: string
  task_id: string
  dispatch_id: string
  round: number
  verdict: 'approved' | 'needs_revision' | 'blocked'
  summary: string
  findings: ReviewFinding[]
  created_at: string
}

interface DiffAnnotation {
  id: string
  run_id: string
  task_id: string
  dispatch_id: string
  path: string
  line?: number | null
  body: string
  resolved: boolean
  created_at: string
}

interface PendingApprovalItem {
  interaction_id: string
  task_id: string
  task_title: string
  dispatch_id: string
  engine: string
  model: string
  kind: string
  payload: {
    approval_id?: string
    tool?: string
    summary?: string
  }
}

interface RunListItem {
  run: OrchestrationRun
  task_counts: {
    total: number
    accepted: number
    running: number
    failed: number
  }
  pending_approvals: number
  usage: UsageTotals
}

interface RunDetail {
  run: OrchestrationRun
  tasks: OrchestrationTask[]
  dispatches: OrchestrationDispatch[]
  reviews: ReviewArtifact[]
  annotations: DiffAnnotation[]
  pending_approvals: PendingApprovalItem[]
  usage: UsageTotals
}

interface PlanDraftItem {
  key: string
  title: string
  spec: string
  depends_on: string[]
  owned_paths: string
  acceptance_commands: string
  author_model: string
  reviewer_model: string
}

interface ParsedDiffLine {
  kind: 'file' | 'hunk' | 'add' | 'del' | 'ctx'
  file: string
  lineNo: number | null
  text: string
}

const MODE_COPY: Record<
  'write_review' | 'dag_parallel' | 'compete',
  { label: string; hint: string }
> = {
  write_review: {
    label: '双引擎写审',
    hint: '主写独立改代码，盲审干净上下文审查并自动打回修订',
  },
  dag_parallel: {
    label: '并行拆单',
    hint: '先拆子任务并确认路径隔离，多 Worktree 同步推进',
  },
  compete: {
    label: '多模型竞跑',
    hint: '同题派给多个模型各自实现，跑同一测试后择优合入',
  },
}

function parseUnifiedDiff(raw: string): ParsedDiffLine[] {
  const out: ParsedDiffLine[] = []
  let currentFile = ''
  let newLine = 0
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/)
      currentFile = m ? m[1] : line
      out.push({ kind: 'file', file: currentFile, lineNo: null, text: currentFile })
      continue
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6)
      continue
    }
    if (line.startsWith('--- ') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file')) {
      continue
    }
    if (line.startsWith('@@')) {
      const m = line.match(/\+(\d+)/)
      newLine = m ? parseInt(m[1], 10) - 1 : 0
      out.push({ kind: 'hunk', file: currentFile, lineNo: null, text: line })
      continue
    }
    if (line.startsWith('+')) {
      newLine += 1
      out.push({ kind: 'add', file: currentFile, lineNo: newLine, text: line })
    } else if (line.startsWith('-')) {
      out.push({ kind: 'del', file: currentFile, lineNo: null, text: line })
    } else if (line.length > 0) {
      newLine += 1
      out.push({ kind: 'ctx', file: currentFile, lineNo: newLine, text: line })
    }
  }
  return out
}

function modeLabel(mode: OrchestrationMode): string {
  switch (mode) {
    case 'write_review':
      return '双引擎写审'
    case 'dag_parallel':
      return '并行拆单'
    case 'compete':
      return '多模型竞跑'
    case 'coordinator':
      return '协调器'
  }
}

function statusPillClass(status: string): string {
  if (['running', 'planning', 'integrating', 'in_review', 'reworking'].includes(status)) {
    return 'orch-pill orch-pill--running'
  }
  if (['completed', 'accepted', 'approved', 'ready_to_merge'].includes(status)) {
    return 'orch-pill orch-pill--ok'
  }
  if (['awaiting_plan_approval', 'needs_attention', 'needs_revision'].includes(status)) {
    return 'orch-pill orch-pill--warn'
  }
  if (['failed', 'cancelled', 'interrupted', 'blocked'].includes(status)) {
    return 'orch-pill orch-pill--err'
  }
  return 'orch-pill'
}

function statusDotClass(status: string): string {
  if (['running', 'planning', 'integrating', 'reworking'].includes(status)) {
    return 'orch-dot orch-dot--running'
  }
  if (['completed', 'accepted', 'ready_to_merge'].includes(status)) {
    return 'orch-dot orch-dot--ok'
  }
  if (['awaiting_plan_approval', 'needs_attention', 'in_review'].includes(status)) {
    return 'orch-dot orch-dot--warn'
  }
  if (['failed', 'cancelled', 'interrupted'].includes(status)) {
    return 'orch-dot orch-dot--err'
  }
  return 'orch-dot'
}

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    planning: '拆单规划中',
    awaiting_plan_approval: '待审计划',
    running: '运行中',
    integrating: '合入预演中',
    ready_to_merge: '待合入',
    completed: '已完成',
    needs_attention: '需介入',
    cancelled: '已中止',
    pending: '待解锁',
    ready: '就绪',
    in_review: '盲审中',
    reworking: '修订中',
    accepted: '已通过',
    approved: '已通过',
    needs_revision: '需修订',
    blocked: '已阻断',
    failed: '失败',
    interrupted: '已中断',
  }
  return map[status] || status
}

function engineBadge(engine: string): { label: string; short: string; cls: string; dot: string } {
  if (engine === 'antigravity_acp' || engine === 'ACP') {
    return { label: 'Antigravity ACP', short: 'ACP', cls: 'orch-pill orch-pill--acp', dot: 'orch-engine-dot orch-engine-dot--acp' }
  }
  if (engine === 'codex_native' || engine === 'Codex') {
    return { label: 'Codex 原生', short: 'Codex', cls: 'orch-pill orch-pill--codex', dot: 'orch-engine-dot orch-engine-dot--codex' }
  }
  return { label: 'Native', short: 'Native', cls: 'orch-pill orch-pill--native', dot: 'orch-engine-dot' }
}

function formatClock(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function shortModelDisplay(value: string): string {
  if (!value) return '默认模型'
  const idx = value.lastIndexOf('/')
  return idx >= 0 ? value.slice(idx + 1) : value
}

function layoutDag(tasks: OrchestrationTask[]) {
  const nodeW = 248
  const nodeH = 122
  const colGap = 56
  const rowGap = 22
  const padX = 20
  const padY = 20

  const byId = new Map(tasks.map((t) => [t.id, t]))
  const depthMemo = new Map<string, number>()

  const getDepth = (id: string, visiting = new Set<string>()): number => {
    if (depthMemo.has(id)) return depthMemo.get(id)!
    if (visiting.has(id)) return 0
    visiting.add(id)
    const t = byId.get(id)
    if (!t || t.depends_on.length === 0) {
      depthMemo.set(id, 0)
      return 0
    }
    const d = Math.max(...t.depends_on.map((dep) => getDepth(dep, visiting) + 1))
    depthMemo.set(id, d)
    return d
  }

  const columns = new Map<number, OrchestrationTask[]>()
  for (const task of tasks) {
    const col = getDepth(task.id)
    const list = columns.get(col) || []
    list.push(task)
    columns.set(col, list)
  }

  const maxCol = Math.max(0, ...columns.keys())
  const maxRows = Math.max(1, ...Array.from(columns.values()).map((c) => c.length))
  const totalHeight = Math.max(210, padY * 2 + maxRows * nodeH + (maxRows - 1) * rowGap)
  const totalWidth = Math.max(620, padX * 2 + (maxCol + 1) * nodeW + maxCol * colGap)

  const positions = new Map<string, { x: number; y: number }>()
  for (let col = 0; col <= maxCol; col++) {
    const items = columns.get(col) || []
    const colHeight = items.length * nodeH + Math.max(0, items.length - 1) * rowGap
    const startY = Math.max(padY, Math.round((totalHeight - colHeight) / 2))
    items.forEach((task, row) => {
      positions.set(task.id, {
        x: padX + col * (nodeW + colGap),
        y: startY + row * (nodeH + rowGap),
      })
    })
  }

  return { positions, nodeW, nodeH, totalWidth, totalHeight }
}

export interface OrchestratorWorkspaceProps {
  projectId: string
  projectName: string
  projects?: Array<{ id: string; name: string }>
  onSelectProject?: (projectId: string) => void
  browserThreadId?: string | null
  onEnsureBrowserThread?: () => Promise<string>
  supportsImages?: boolean
  modelInfo: ModelInfo
  onBackToChat: () => void
}

export function OrchestratorWorkspace({
  projectId,
  projectName,
  projects = [],
  onSelectProject,
  browserThreadId = null,
  onEnsureBrowserThread,
  supportsImages = false,
  modelInfo,
}: OrchestratorWorkspaceProps) {
  const [runs, setRuns] = useState<RunListItem[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [composeMode, setComposeMode] = useState(false)
  const [worktreesMode, setWorktreesMode] = useState(false)
  const [stageView, setStageView] = useState<StageView>('stream')
  const [splitPaneMode, setSplitPaneMode] = useState(false)
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [designModeOpen, setDesignModeOpen] = useState(false)
  const [ensuredBrowserThreadId, setEnsuredBrowserThreadId] = useState<string | null>(null)
  const [designBusy, setDesignBusy] = useState(false)
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false)
  const [openPopover, setOpenPopover] = useState<ComposerPopover>(null)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedDispatchId, setSelectedDispatchId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Inline Composer state
  const [createMode, setCreateMode] = useState<'write_review' | 'dag_parallel' | 'compete'>('write_review')
  const [createGoal, setCreateGoal] = useState('')
  const [authorModel, setAuthorModel] = useState('')
  const [reviewerModel, setReviewerModel] = useState('')
  const [competeModels, setCompeteModels] = useState<string[]>([])
  const [maxConcurrency, setMaxConcurrency] = useState(3)
  const [maxReviewRounds, setMaxReviewRounds] = useState(2)
  const [acceptanceInput, setAcceptanceInput] = useState('')

  // Plan gate drafts
  const [planDrafts, setPlanDrafts] = useState<PlanDraftItem[]>([])

  // Live worker thread transcripts (supports both Single Focus & Split-Pane parallel polling)
  const [liveMessagesByThread, setLiveMessagesByThread] = useState<Record<string, ConversationMessage[]>>({})

  // Diff & inline annotations
  const [diffText, setDiffText] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [annotatingLine, setAnnotatingLine] = useState<{ file: string; line: number } | null>(null)
  const [annotationDraft, setAnnotationDraft] = useState('')

  // Bottom Steer / Re-dispatch dock & per-pane split steer notes
  const [redispatchModel, setRedispatchModel] = useState('')
  const [redispatchNote, setRedispatchNote] = useState('')
  const [paneSteerNotes, setPaneSteerNotes] = useState<Record<string, string>>({})

  // Integration & Safe Merge Confirm dialog
  const [integrationDiffText, setIntegrationDiffText] = useState('')
  const [mergeBranch, setMergeBranch] = useState('')
  const [mergeConfirmOpen, setMergeConfirmOpen] = useState(false)

  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const studioRef = useRef<HTMLDivElement | null>(null)

  const availableModels = useMemo(() => {
    const list: Array<{ value: string; label: string; short: string; engineTag: string }> = []
    if (modelInfo.providers && modelInfo.providers.length > 0) {
      const seen = new Set<string>()
      for (const p of modelInfo.providers) {
        const tag =
          p.auth_mode === 'antigravity_acp'
            ? 'ACP'
            : p.auth_mode === 'openai_native'
              ? 'Codex'
              : p.name
        for (const m of p.models) {
          const val = seen.has(m.model) ? `${p.id}::${m.model}` : m.model
          seen.add(m.model)
          const short = shortModelDisplay(m.model)
          list.push({ value: val, label: `${short} · ${tag}`, short, engineTag: tag })
        }
      }
    } else if (modelInfo.model) {
      const short = shortModelDisplay(modelInfo.model)
      list.push({
        value: modelInfo.model,
        label: modelInfo.model,
        short,
        engineTag: modelInfo.provider || 'Native',
      })
    }
    return list
  }, [modelInfo])

  useEffect(() => {
    if (!authorModel && availableModels.length > 0) {
      setAuthorModel(availableModels[0].value)
    }
    if (!reviewerModel && availableModels.length > 1) {
      const firstTag = availableModels[0]?.engineTag
      const hetero = availableModels.find((m) => m.engineTag !== firstTag) || availableModels[1]
      if (hetero) setReviewerModel(hetero.value)
    }
    if (competeModels.length === 0 && availableModels.length >= 2) {
      const first = availableModels[0]
      const second =
        availableModels.find((m) => m.engineTag !== first.engineTag) || availableModels[1]
      setCompeteModels([first.value, second.value])
    }
  }, [availableModels, authorModel, reviewerModel, competeModels.length])

  // Reset run selection cleanly when user switches project
  useEffect(() => {
    setSelectedRunId(null)
    setDetail(null)
    setComposeMode(false)
    setWorktreesMode(false)
    setEnsuredBrowserThreadId(null)
    setOpenPopover(null)
    setError('')
    setNotice('')
  }, [projectId])

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/orchestrations?project_id=${encodeURIComponent(projectId)}`,
        { cache: 'no-store' },
      )
      if (!res.ok) return
      const data = await res.json()
      const items: RunListItem[] = data.runs || []
      setRuns(items)
      setSelectedRunId((prev) => {
        if (prev && items.some((r) => r.run.id === prev)) return prev
        return items[0]?.run.id || null
      })
    } catch {
      // Ignore transient network errors
    }
  }, [projectId])

  useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  // Fetch active run detail & subscribe to SSE live updates
  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null)
      return
    }
    const controller = new AbortController()
    const loadDetail = async () => {
      try {
        const res = await fetch(`/api/orchestrations/${encodeURIComponent(selectedRunId)}`, {
          signal: controller.signal,
          cache: 'no-store',
        })
        if (!res.ok) return
        const data: RunDetail = await res.json()
        setDetail(data)
      } catch {
        // ignore abort
      }
    }
    void loadDetail()

    let buffer = ''
    void fetch(`/api/orchestrations/${encodeURIComponent(selectedRunId)}/stream`, {
      signal: controller.signal,
      headers: { Accept: 'application/x-ndjson' },
    })
      .then(async (res) => {
        if (!res.ok || !res.body) return
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line) continue
            try {
              const evt = JSON.parse(line)
              const snap = evt.detail || evt.snapshot
              if (snap) {
                setDetail(snap as RunDetail)
                void loadRuns()
              }
            } catch {
              // ignore heartbeat or malformed NDJSON line
            }
          }
        }
      })
      .catch(() => {})

    return () => controller.abort()
  }, [selectedRunId, loadRuns])

  // Auto-open Overview when a run enters Plan Approval Gate
  useEffect(() => {
    if (!detail || detail.run.status !== 'awaiting_plan_approval') return
    setStageView('overview')
    const idToKey = new Map(detail.tasks.map((t) => [t.id, t.key]))
    setPlanDrafts(
      detail.tasks.map((t) => ({
        key: t.key,
        title: t.title,
        spec: t.spec,
        depends_on: t.depends_on.map((d) => idToKey.get(d) || d),
        owned_paths: t.owned_paths.join(', '),
        acceptance_commands: t.acceptance_commands.join('\n'),
        author_model: t.assigned_author?.model || '',
        reviewer_model: t.assigned_reviewer?.model || '',
      })),
    )
  }, [detail?.run.id, detail?.run.status])

  useEffect(() => {
    if (!detail) return
    if (!selectedTaskId || !detail.tasks.some((t) => t.id === selectedTaskId)) {
      setSelectedTaskId(detail.tasks[0]?.id || null)
    }
  }, [detail, selectedTaskId])

  const selectedTask = useMemo(
    () => detail?.tasks.find((t) => t.id === selectedTaskId) || null,
    [detail, selectedTaskId],
  )

  const taskDispatches = useMemo(
    () => (detail?.dispatches || []).filter((d) => !selectedTask || d.task_id === selectedTask.id),
    [detail, selectedTask],
  )

  useEffect(() => {
    if (!taskDispatches.length) {
      setSelectedDispatchId(null)
      return
    }
    if (!selectedDispatchId || !taskDispatches.some((d) => d.id === selectedDispatchId)) {
      const preferred =
        taskDispatches.find((d) => d.id === selectedTask?.accepted_dispatch_id) ||
        [...taskDispatches].reverse().find((d) => d.role === 'author') ||
        taskDispatches[taskDispatches.length - 1]
      setSelectedDispatchId(preferred?.id || null)
    }
  }, [taskDispatches, selectedDispatchId, selectedTask?.accepted_dispatch_id])

  const selectedDispatch = useMemo(
    () => taskDispatches.find((d) => d.id === selectedDispatchId) || taskDispatches[taskDispatches.length - 1] || null,
    [taskDispatches, selectedDispatchId],
  )

  // Load real worker thread transcripts (Single Focus OR Split-Pane parallel polling)
  const watchedThreadIds = useMemo(() => {
    if (stageView !== 'stream' || composeMode || worktreesMode || !detail) return []
    if (splitPaneMode) {
      const ids = new Set<string>()
      for (const task of detail.tasks) {
        const latest =
          detail.dispatches.find((d) => d.id === task.accepted_dispatch_id) ||
          [...detail.dispatches].reverse().find((d) => d.task_id === task.id && d.role === 'author') ||
          [...detail.dispatches].reverse().find((d) => d.task_id === task.id)
        if (latest?.workbench_thread_id) ids.add(latest.workbench_thread_id)
      }
      return Array.from(ids)
    }
    return selectedDispatch?.workbench_thread_id ? [selectedDispatch.workbench_thread_id] : []
  }, [stageView, composeMode, worktreesMode, detail, splitPaneMode, selectedDispatch?.workbench_thread_id])

  const watchedKey = watchedThreadIds.join('|')
  const anyWatchedRunning = Boolean(
    detail &&
      (splitPaneMode
        ? detail.dispatches.some((d) => d.status === 'running')
        : selectedDispatch?.status === 'running'),
  )

  useEffect(() => {
    if (!watchedThreadIds.length) return
    const controller = new AbortController()
    const loadAll = () => {
      for (const tid of watchedThreadIds) {
        fetchThread(tid, controller.signal)
          .then((td) => {
            if (!controller.signal.aborted) {
              const msgs = (td.messages || []).filter((m) => m.role === 'assistant').slice(-6)
              setLiveMessagesByThread((prev) => ({ ...prev, [tid]: msgs }))
            }
          })
          .catch(() => {})
      }
    }
    loadAll()
    const timer = anyWatchedRunning ? window.setInterval(loadAll, 2800) : null
    return () => {
      controller.abort()
      if (timer !== null) window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedKey, anyWatchedRunning, detail?.run.updated_at])

  const liveMessages = selectedDispatch?.workbench_thread_id
    ? liveMessagesByThread[selectedDispatch.workbench_thread_id] || []
    : []

  // Load dispatch diff when viewing Diff tab
  useEffect(() => {
    if (stageView !== 'diff' || !detail || !selectedDispatchId || composeMode) return
    let cancelled = false
    setDiffLoading(true)
    fetch(
      `/api/orchestrations/${encodeURIComponent(detail.run.id)}/dispatches/${encodeURIComponent(selectedDispatchId)}/diff`,
      { cache: 'no-store' },
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setDiffText(data?.diff || '')
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [stageView, detail?.run.id, selectedDispatchId, composeMode])

  // Load integration diff when viewing Merge tab
  useEffect(() => {
    if (stageView !== 'merge' || !detail?.run.integration || composeMode) return
    let cancelled = false
    fetch(`/api/orchestrations/${encodeURIComponent(detail.run.id)}/integrate`, {
      cache: 'no-store',
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && typeof data?.diff === 'string') {
          setIntegrationDiffText(data.diff)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [stageView, detail?.run.id, detail?.run.integration?.digest, composeMode])

  // Dismiss popovers on outside click + global Esc handler
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!openPopover) return
      const target = e.target as HTMLElement | null
      if (target?.closest('.orch-popover') || target?.closest('[data-orch-pop-trigger]')) return
      setOpenPopover(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (mergeConfirmOpen) setMergeConfirmOpen(false)
      else if (historyDrawerOpen) setHistoryDrawerOpen(false)
      else if (openPopover) setOpenPopover(null)
      else if (annotatingLine) setAnnotatingLine(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [mergeConfirmOpen, historyDrawerOpen, openPopover, annotatingLine])

  const submitCreate = async () => {
    if (!createGoal.trim() || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    setOpenPopover(null)
    try {
      const acceptance_commands = acceptanceInput
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
      const competitors =
        createMode === 'compete'
          ? (competeModels.length >= 2
              ? competeModels
              : [authorModel, reviewerModel].filter(Boolean)
            ).map((m) => ({ model: m }))
          : []
      const res = await fetch('/api/orchestrations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: projectId,
          goal: createGoal.trim(),
          mode: createMode,
          policy: {
            max_concurrency: createMode === 'dag_parallel' ? maxConcurrency : 1,
            max_review_rounds: createMode === 'compete' ? 0 : maxReviewRounds,
            require_plan_approval: createMode === 'dag_parallel',
            require_merge_approval: true,
            default_author: authorModel ? { model: authorModel } : {},
            default_reviewer: createMode === 'compete' ? null : reviewerModel ? { model: reviewerModel } : null,
            competitors,
            acceptance_commands,
          },
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '创建编排任务失败')
      setDetail(data as RunDetail)
      setSelectedRunId(data.run.id)
      setComposeMode(false)
      setStageView(createMode === 'dag_parallel' || createMode === 'compete' ? 'overview' : 'stream')
      setCreateGoal('')
      setNotice('已在独立 Worktree 启动新编排')
      await loadRuns()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '创建编排任务失败')
    } finally {
      setBusy(false)
    }
  }

  const savePlanAndStart = async (approveAfter: boolean) => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    try {
      const tasksPayload = planDrafts.map((d) => ({
        key: d.key.trim(),
        title: d.title.trim(),
        spec: d.spec.trim(),
        depends_on: d.depends_on,
        owned_paths: d.owned_paths
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        acceptance_commands: d.acceptance_commands
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        assigned_author: d.author_model ? { model: d.author_model } : null,
        assigned_reviewer: d.reviewer_model ? { model: d.reviewer_model } : null,
      }))
      const putRes = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/plan`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tasks: tasksPayload }),
        },
      )
      const putData = await putRes.json()
      if (!putRes.ok) throw new Error(putData.detail || '保存计划失败')
      setDetail(putData as RunDetail)

      if (approveAfter) {
        const appRes = await fetch(
          `/api/orchestrations/${encodeURIComponent(detail.run.id)}/approve-plan`,
          { method: 'POST' },
        )
        const appData = await appRes.json()
        if (!appRes.ok) throw new Error(appData.detail || '启动编排失败')
        setDetail(appData as RunDetail)
      }
      setNotice(approveAfter ? '计划已批准，多 Worktree 并发开始执行' : '拆单计划修改已保存')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  const cancelCurrentRun = async () => {
    if (!detail || busy) return
    setBusy(true)
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/cancel`,
        { method: 'POST' },
      )
      if (res.ok) setDetail((await res.json()) as RunDetail)
    } finally {
      setBusy(false)
    }
  }

  const triggerRedispatch = async (
    includeAnnotations: boolean,
    overrideTaskId?: string,
    overrideNote?: string,
  ) => {
    const targetTaskId = overrideTaskId || selectedTask?.id
    if (!detail || !targetTaskId || busy) return
    const effectiveNote = (overrideNote !== undefined ? overrideNote : redispatchNote).trim()
    setBusy(true)
    setError('')
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/tasks/${encodeURIComponent(targetTaskId)}/dispatch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            author: !overrideTaskId && redispatchModel ? { model: redispatchModel } : undefined,
            note: effectiveNote || undefined,
            include_annotations: includeAnnotations,
          }),
        },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '派发修订失败')
      setDetail(data as RunDetail)
      if (overrideTaskId) {
        setPaneSteerNotes((prev) => ({ ...prev, [overrideTaskId]: '' }))
      } else {
        setRedispatchNote('')
      }
      setOpenPopover(null)
      setStageView('stream')
      setNotice('已向目标 Worker 派发定向修订')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '派发修订失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleDesignMode = async () => {
    if (designModeOpen) {
      setDesignModeOpen(false)
      return
    }
    setDesignModeOpen(true)
    if (!browserThreadId && !ensuredBrowserThreadId && onEnsureBrowserThread) {
      setDesignBusy(true)
      try {
        const tid = await onEnsureBrowserThread()
        setEnsuredBrowserThreadId(tid)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '初始化 Design Mode 预览会话失败')
      } finally {
        setDesignBusy(false)
      }
    }
  }

  const handleDesignReference = (text: string) => {
    const clean = text.trim()
    if (!clean) return
    if (showingComposer || worktreesMode) {
      setWorktreesMode(false)
      setComposeMode(true)
      setCreateGoal((prev) => (prev.trim() ? `${prev.trim()}\n\n${clean}` : clean))
      setNotice('已将 Design Mode 页面元素/截图上下文注入编排目标')
      setTimeout(() => composerRef.current?.focus(), 0)
    } else if (splitPaneMode && selectedTaskId) {
      setPaneSteerNotes((prev) => ({
        ...prev,
        [selectedTaskId]: prev[selectedTaskId]?.trim()
          ? `${prev[selectedTaskId].trim()}\n${clean}`
          : clean,
      }))
      setNotice('已将 Design Mode 上下文注入当前分屏 Worker 插话框')
    } else {
      setRedispatchNote((prev) => (prev.trim() ? `${prev.trim()}\n${clean}` : clean))
      setStageView('stream')
      setNotice('已将 Design Mode 页面上下文注入当前 Worker 修订框')
    }
  }

  const activeBrowserThreadId = browserThreadId || ensuredBrowserThreadId

  const dashboardRuns = useMemo<DashboardRunSummary[]>(
    () =>
      runs.map((item) => ({
        id: item.run.id,
        title: item.run.title,
        modeLabel: modeLabel(item.run.mode),
        status: item.run.status,
        statusLabel: statusLabel(item.run.status),
        dotClass: statusDotClass(item.run.status),
        pillClass: statusPillClass(item.run.status),
        baseSha: item.run.base_sha,
        acceptedTasks: item.task_counts.accepted,
        totalTasks: item.task_counts.total,
        pendingApprovals: item.pending_approvals,
        totalTokens: item.usage.total_tokens,
      })),
    [runs],
  )

  const selectCompeteWinner = async (taskId: string, dispatchId: string) => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/tasks/${encodeURIComponent(taskId)}/select`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dispatch_id: dispatchId }),
        },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '选定胜出方案失败')
      setDetail(data as RunDetail)
      setStageView('merge')
      setNotice('已选定胜出方案并完成合入预演')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  const submitAnnotation = async () => {
    if (!detail || !selectedDispatchId || !annotatingLine || !annotationDraft.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/dispatches/${encodeURIComponent(selectedDispatchId)}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: annotatingLine.file,
            line: annotatingLine.line,
            body: annotationDraft.trim(),
          }),
        },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '保存行级批注失败')
      setAnnotatingLine(null)
      setAnnotationDraft('')
      setDetail((prev) =>
        prev ? { ...prev, annotations: [...prev.annotations, data as DiffAnnotation] } : prev,
      )
      setNotice('已添加行级代码批注')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '保存批注失败')
    } finally {
      setBusy(false)
    }
  }

  const triggerIntegrate = async () => {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/integrate`,
        { method: 'POST' },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '集成预演失败')
      setIntegrationDiffText(data.diff || '')
      setStageView('merge')
      setNotice('合入预演完成，可导出分支或安全合入主工作区')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '集成预演失败')
    } finally {
      setBusy(false)
    }
  }

  const triggerMerge = async (strategy: 'workspace' | 'branch') => {
    if (!detail?.run.integration || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/merge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            strategy,
            digest: detail.run.integration.digest,
            branch: strategy === 'branch' ? mergeBranch.trim() || undefined : undefined,
          }),
        },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '合入失败')
      setMergeConfirmOpen(false)
      setNotice(
        strategy === 'branch'
          ? `已导出本地分支：${data.integration?.merged_branch}`
          : '已通过摘要校验并安全合入主工作区',
      )
      await loadRuns()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '合入失败')
    } finally {
      setBusy(false)
    }
  }

  const handleApproval = async (approvalId: string, approved: boolean, scope: 'once' | 'run') => {
    setBusy(true)
    try {
      await resolveToolApproval(approvalId, approved, scope)
      setNotice(approved ? '已放行权限请求，Worker 继续执行' : '已拒绝该权限请求')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '审批处理失败')
    } finally {
      setBusy(false)
    }
  }

  const parsedDiff = useMemo(() => parseUnifiedDiff(diffText), [diffText])
  const unresolvedTaskAnnotations = useMemo(
    () =>
      (detail?.annotations || []).filter(
        (a) => selectedTask && a.task_id === selectedTask.id && !a.resolved,
      ),
    [detail?.annotations, selectedTask],
  )
  const taskReviews = useMemo(
    () => (detail?.reviews || []).filter((r) => selectedTask && r.task_id === selectedTask.id),
    [detail?.reviews, selectedTask],
  )
  const dagLayout = useMemo(() => layoutDag(detail?.tasks || []), [detail?.tasks])

  const showingComposer = composeMode || !detail
  const activeAuthorInfo = availableModels.find((m) => m.value === authorModel)
  const activeReviewerInfo = availableModels.find((m) => m.value === reviewerModel)

  const openComposer = () => {
    setComposeMode(true)
    setWorktreesMode(false)
    setHistoryDrawerOpen(false)
    setOpenPopover(null)
    setError('')
    setTimeout(() => composerRef.current?.focus(), 0)
  }

  return (
    <div className="orch-studio" ref={studioRef}>
      {/* Unified Single-Row Topbar (Zero Double Sidebar / Zero Duplicate Titlebar) */}
      <header className="orch-topbar">
        <div className="orch-topbar-left">
          <button
            type="button"
            className="orch-switcher-pill"
            title="打开编排历史记录"
            onClick={() => setHistoryDrawerOpen(true)}
          >
            {showingComposer || worktreesMode ? (
              <History size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            ) : (
              <span className={statusDotClass(detail.run.status)} />
            )}
            <span className="orch-truncate">
              {showingComposer || worktreesMode ? `编排记录 (${runs.length})` : detail.run.title}
            </span>
            <ChevronDown size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          </button>

          <button
            type="button"
            className="orch-btn orch-btn--sm"
            aria-pressed={worktreesMode}
            onClick={() => {
              setWorktreesMode((v) => !v)
              setOpenPopover(null)
            }}
          >
            <FolderGit2 size={13} />
            Worktree 看板
          </button>

          {!showingComposer && !worktreesMode ? (
            <span className="orch-pill orch-tabular">
              {detail.usage.total_tokens.toLocaleString()} tok ·{' '}
              {detail.tasks.filter((t) => t.status === 'accepted').length}/{detail.tasks.length}
            </span>
          ) : null}
        </div>

        {!showingComposer && !worktreesMode ? (
          <div className="orch-topbar-center">
            <div className="orch-seg" role="tablist" aria-label="工作台视图">
              {(
                [
                  ['stream', '实时流', taskDispatches.length + taskReviews.length],
                  ['overview', '拓扑与总览', detail.tasks.length],
                  ['diff', '代码 Diff', unresolvedTaskAnnotations.length],
                  ['merge', '合入预演', 0],
                ] as const
              ).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={stageView === id}
                  className="orch-seg-btn"
                  onClick={() => setStageView(id)}
                >
                  <span>{label}</span>
                  {count > 0 ? <span className="orch-seg-count orch-tabular">{count}</span> : null}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="orch-topbar-right">
          <button
            type="button"
            className="orch-btn orch-btn--sm"
            aria-pressed={terminalOpen}
            title="切换内嵌 PTY 终端"
            onClick={() => setTerminalOpen((v) => !v)}
          >
            <TerminalSquare size={13} />
            终端
          </button>

          <button
            type="button"
            className="orch-btn orch-btn--sm"
            aria-pressed={designModeOpen}
            title="打开 Design Mode 内嵌浏览器预览（支持选取页面元素/截图注入指令）"
            onClick={() => void toggleDesignMode()}
          >
            <Globe size={13} />
            Design Mode
          </button>

          {showingComposer || worktreesMode ? (
            <>
              {detail ? (
                <button
                  type="button"
                  className="orch-btn orch-btn--sm"
                  onClick={() => {
                    setComposeMode(false)
                    setWorktreesMode(false)
                  }}
                >
                  返回当前运行
                </button>
              ) : null}
              <div className="orch-project-wrap">
                <button
                  type="button"
                  className="orch-btn orch-btn--sm"
                  data-orch-pop-trigger
                  disabled={projects.length <= 1 || !onSelectProject}
                  title={`当前编排项目：${projectName}`}
                  onClick={() => setOpenPopover((p) => (p === 'project' ? null : 'project'))}
                >
                  <Folder size={13} />
                  <span className="orch-truncate" style={{ maxWidth: 140 }}>
                    {projectName}
                  </span>
                  {projects.length > 1 && onSelectProject ? <ChevronDown size={12} /> : null}
                </button>
                {openPopover === 'project' && projects.length > 1 && onSelectProject ? (
                  <div className="orch-popover orch-popover--below" role="dialog" aria-label="切换项目">
                    <div className="orch-popover-head">切换编排项目</div>
                    {projects.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className="orch-popover-item"
                        aria-selected={p.id === projectId}
                        onClick={() => {
                          onSelectProject(p.id)
                          setOpenPopover(null)
                        }}
                      >
                        <span className="orch-truncate">{p.name}</span>
                        {p.id === projectId ? <Check size={13} /> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <button type="button" className="orch-btn orch-btn--sm" onClick={openComposer}>
                <Plus size={13} />
                新建
              </button>
              {['running', 'planning', 'integrating'].includes(detail.run.status) ? (
                <button
                  type="button"
                  className="orch-btn orch-btn--danger orch-btn--sm"
                  disabled={busy}
                  onClick={() => void cancelCurrentRun()}
                >
                  <Square size={10} />
                  中止
                </button>
              ) : null}
              <button
                type="button"
                className="orch-btn orch-btn--primary orch-btn--sm"
                disabled={busy}
                onClick={() => void triggerIntegrate()}
              >
                <GitMerge size={13} />
                合入预演
              </button>
            </>
          )}
        </div>
      </header>

      {/* Main Split Container (Left: Orchestrator Stage + PTY Terminal | Right: Design Mode Browser) */}
      <div className="orch-workspace-split">
        <div className="orch-workspace-main">
          {worktreesMode ? (
            <div className="orch-stage-body">
              <OrchestratorWorktrees
                projectName={projectName}
                runs={dashboardRuns}
                onOpenRun={(runId, splitMode, view = 'stream') => {
                  setSelectedRunId(runId)
                  setWorktreesMode(false)
                  setComposeMode(false)
                  setSplitPaneMode(splitMode)
                  setStageView(view)
                }}
                onNewRun={openComposer}
                onOpenTerminal={() => setTerminalOpen(true)}
              />
            </div>
          ) : showingComposer ? (
        <div className="orch-compose-canvas">
          <div className="orch-compose-col">
            <div className="orch-compose-hero">
              <svg
                className="orch-compose-emblem"
                width="32"
                height="32"
                viewBox="0 0 32 32"
                fill="none"
                aria-hidden="true"
              >
                <circle cx="8" cy="16" r="3.2" stroke="currentColor" strokeWidth="1.6" />
                <circle cx="24" cy="9" r="3.2" stroke="currentColor" strokeWidth="1.6" />
                <circle cx="24" cy="23" r="3.2" stroke="currentColor" strokeWidth="1.6" />
                <path
                  d="M11.2 14.8L20.8 10.2M11.2 17.2L20.8 21.8"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
              <h2>多 Agent 协作编排</h2>
              <p>在独立 Git Worktree 沙箱中并行编写与异构盲审，确认合入前主工作区零写入。</p>
            </div>

            {error ? (
              <div className="orch-callout orch-callout--err" style={{ width: '100%' }}>
                {error}
              </div>
            ) : null}

            <div className="orch-compose-card">
              {/* Floating Popovers for Custom Engine / Compete / Guardrails Selection */}
              {openPopover === 'author' || openPopover === 'reviewer' ? (
                <div className="orch-popover" role="dialog" aria-label="选择引擎与模型">
                  <div className="orch-popover-head">
                    {openPopover === 'author' ? '选择主写引擎与模型' : '选择异构只读盲审模型'}
                  </div>
                  {openPopover === 'reviewer' ? (
                    <button
                      type="button"
                      className="orch-popover-item"
                      aria-selected={!reviewerModel}
                      onClick={() => {
                        setReviewerModel('')
                        setOpenPopover(null)
                      }}
                    >
                      <span>不开启盲审</span>
                      {!reviewerModel ? <Check size={13} /> : null}
                    </button>
                  ) : null}
                  {availableModels.map((m) => {
                    const selected =
                      openPopover === 'author' ? authorModel === m.value : reviewerModel === m.value
                    const eb = engineBadge(m.engineTag)
                    return (
                      <button
                        key={m.value}
                        type="button"
                        className="orch-popover-item"
                        aria-selected={selected}
                        onClick={() => {
                          if (openPopover === 'author') setAuthorModel(m.value)
                          else setReviewerModel(m.value)
                          setOpenPopover(null)
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span className={eb.dot} />
                          <span className="orch-truncate">{m.short}</span>
                        </span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{m.engineTag}</span>
                          {selected ? <Check size={13} /> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : null}

              {openPopover === 'compete' ? (
                <div className="orch-popover" role="dialog" aria-label="选择竞跑模型">
                  <div className="orch-popover-head">选择参与多模型竞跑的候选模型（至少 2 个）</div>
                  {availableModels.map((m) => {
                    const checked = competeModels.includes(m.value)
                    const eb = engineBadge(m.engineTag)
                    return (
                      <button
                        key={m.value}
                        type="button"
                        className="orch-popover-item"
                        aria-selected={checked}
                        onClick={() =>
                          setCompeteModels((prev) =>
                            checked ? prev.filter((x) => x !== m.value) : [...prev, m.value],
                          )
                        }
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span className={eb.dot} />
                          <span className="orch-truncate">{m.short}</span>
                        </span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{m.engineTag}</span>
                          {checked ? <Check size={13} /> : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : null}

              {openPopover === 'guardrails' ? (
                <div className="orch-popover orch-popover--right" role="dialog" aria-label="隔离与验收护栏">
                  <div className="orch-popover-head">隔离与验收护栏</div>
                  {createMode === 'dag_parallel' ? (
                    <label className="orch-popover-field">
                      <span>最大并行 Worktree（1–6）</span>
                      <input
                        type="number"
                        min={1}
                        max={6}
                        value={maxConcurrency}
                        onChange={(e) => setMaxConcurrency(Number(e.target.value) || 3)}
                      />
                    </label>
                  ) : null}
                  {createMode !== 'compete' ? (
                    <label className="orch-popover-field">
                      <span>最大盲审打回轮次</span>
                      <input
                        type="number"
                        min={0}
                        max={5}
                        value={maxReviewRounds}
                        onChange={(e) => setMaxReviewRounds(Number(e.target.value) || 2)}
                      />
                    </label>
                  ) : null}
                  <label className="orch-popover-stack">
                    <span>自动验收命令（可选，每行一条）</span>
                    <textarea
                      value={acceptanceInput}
                      onChange={(e) => setAcceptanceInput(e.target.value)}
                      placeholder="npm run build"
                    />
                  </label>
                </div>
              ) : null}

              {/* Quiet Inline Mode Strip */}
              <div className="orch-mode-strip">
                <div className="orch-mode-pills" role="radiogroup" aria-label="协作模式">
                  {(['write_review', 'dag_parallel', 'compete'] as const).map((id) => (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={createMode === id}
                      className="orch-mode-pill"
                      onClick={() => {
                        setCreateMode(id)
                        setOpenPopover(null)
                      }}
                    >
                      {MODE_COPY[id].label}
                    </button>
                  ))}
                </div>
                <span className="orch-mode-hint orch-truncate">{MODE_COPY[createMode].hint}</span>
              </div>

              <textarea
                ref={composerRef}
                className="orch-compose-textarea"
                value={createGoal}
                onChange={(e) => setCreateGoal(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    void submitCreate()
                  }
                }}
                placeholder="描述你要实现的功能、边界条件或验收标准…（⌘Enter 启动）"
              />

              <div className="orch-compose-toolbar">
                <div className="orch-compose-left">
                  {createMode === 'compete' ? (
                    <button
                      type="button"
                      className="orch-engine-pill"
                      data-orch-pop-trigger
                      onClick={() => setOpenPopover((p) => (p === 'compete' ? null : 'compete'))}
                    >
                      <span className="orch-engine-role">竞跑模型</span>
                      <span className="orch-truncate orch-tabular">
                        已选 {competeModels.length} 个
                      </span>
                      <ChevronDown size={12} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="orch-engine-pill"
                        data-orch-pop-trigger
                        title={activeAuthorInfo ? `${activeAuthorInfo.short} (${activeAuthorInfo.engineTag})` : '默认模型'}
                        onClick={() => setOpenPopover((p) => (p === 'author' ? null : 'author'))}
                      >
                        <span className="orch-engine-role">主写</span>
                        <span className={engineBadge(activeAuthorInfo?.engineTag || 'Native').dot} />
                        <span className="orch-truncate">
                          {activeAuthorInfo?.short || shortModelDisplay(authorModel)}
                        </span>
                      </button>

                      <button
                        type="button"
                        className="orch-engine-pill"
                        data-orch-pop-trigger
                        title={
                          reviewerModel
                            ? `${activeReviewerInfo?.short || reviewerModel} (${activeReviewerInfo?.engineTag || 'ACP'})`
                            : '不开启盲审'
                        }
                        onClick={() => setOpenPopover((p) => (p === 'reviewer' ? null : 'reviewer'))}
                      >
                        <span className="orch-engine-role">盲审</span>
                        {reviewerModel ? (
                          <span className={engineBadge(activeReviewerInfo?.engineTag || 'ACP').dot} />
                        ) : null}
                        <span className="orch-truncate">
                          {reviewerModel
                            ? activeReviewerInfo?.short || shortModelDisplay(reviewerModel)
                            : '已关闭'}
                        </span>
                      </button>
                    </>
                  )}
                </div>

                <div className="orch-compose-right">
                  <button
                    type="button"
                    className="orch-btn orch-btn--sm"
                    data-orch-pop-trigger
                    aria-pressed={openPopover === 'guardrails'}
                    onClick={() => setOpenPopover((p) => (p === 'guardrails' ? null : 'guardrails'))}
                  >
                    <SlidersHorizontal size={12} />
                    护栏
                  </button>
                  <button
                    type="button"
                    className="orch-launch-btn"
                    disabled={busy || !createGoal.trim()}
                    onClick={() => void submitCreate()}
                  >
                    <span>{createMode === 'dag_parallel' ? '生成拆单计划' : '开始编排'}</span>
                    <ArrowUp size={13} />
                  </button>
                </div>
              </div>
            </div>

            <div className="orch-suggestions">
              <button
                type="button"
                className="orch-suggestion-chip"
                onClick={() => {
                  setCreateMode('write_review')
                  setCreateGoal('补全关键边界单测并修复并发状态竞态，不要改动无关模块接口')
                  composerRef.current?.focus()
                }}
              >
                补齐边界单测与并发修复
              </button>
              <button
                type="button"
                className="orch-suggestion-chip"
                onClick={() => {
                  setCreateMode('dag_parallel')
                  setCreateGoal('按后端接口、状态管理与前端交互拆分为互不重叠的子任务并行实现')
                  composerRef.current?.focus()
                }}
              >
                前后端并行拆单实现
              </button>
              <button
                type="button"
                className="orch-suggestion-chip"
                onClick={() => {
                  setCreateMode('compete')
                  setCreateGoal('用多个模型分别重构核心缓存与调度路径，运行同一套验证后择优合入')
                  composerRef.current?.focus()
                }}
              >
                多模型竞跑择优
              </button>
            </div>

            {runs.length > 0 ? (
              <div className="orch-recent-strip">
                <div className="orch-recent-head">
                  <span>近期编排（点击直接进入工作台）</span>
                  <span className="orch-tabular">项目：{projectName}</span>
                </div>
                {runs.slice(0, 3).map((item) => (
                  <button
                    key={item.run.id}
                    type="button"
                    className="orch-recent-row"
                    onClick={() => {
                      setSelectedRunId(item.run.id)
                      setComposeMode(false)
                      setStageView('stream')
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                      <span className={statusDotClass(item.run.status)} />
                      <span className="orch-truncate" style={{ fontWeight: 500 }}>
                        {item.run.title}
                      </span>
                      <span className="orch-pill orch-pill--xs orch-tabular">
                        {modeLabel(item.run.mode)} · {item.task_counts.accepted}/{item.task_counts.total}
                      </span>
                    </span>
                    <span className="orch-tabular" style={{ fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}>
                      {item.usage.total_tokens.toLocaleString()} tok ›
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        /* ====================================================================
           VIEW B: Active Mission Control (Horizontal Worker Strip + Full Stage)
           ==================================================================== */
        <>
          {detail.tasks.length > 0 && (stageView === 'stream' || stageView === 'diff') ? (
            <div className="orch-worker-bar">
              <div className="orch-worker-tabs-scroll" role="tablist" aria-label="子 Worker 切换">
                {detail.tasks.map((task) => {
                  const latestAuthor = [...detail.dispatches]
                    .reverse()
                    .find((d) => d.task_id === task.id && d.role === 'author')
                  const eb = latestAuthor ? engineBadge(latestAuthor.engine) : null
                  const isSelected = selectedTaskId === task.id
                  return (
                    <button
                      key={task.id}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className="orch-worker-tab"
                      title={task.title}
                      onClick={() => setSelectedTaskId(task.id)}
                    >
                      <span className={statusDotClass(task.status)} />
                      <span>{task.title}</span>
                      {eb ? <span className={`${eb.cls} orch-pill--xs`}>{eb.short}</span> : null}
                      <span className="orch-tabular" style={{ fontSize: 12, color: 'var(--muted)' }}>
                        {latestAuthor && latestAuthor.diff_stats.files > 0
                          ? `+${latestAuthor.diff_stats.additions}/-${latestAuthor.diff_stats.deletions}`
                          : statusLabel(task.status)}
                      </span>
                    </button>
                  )
                })}
              </div>

              {stageView === 'stream' ? (
                <div className="orch-seg" role="group" aria-label="实况排布模式">
                  <button
                    type="button"
                    className="orch-seg-btn"
                    aria-selected={!splitPaneMode}
                    onClick={() => setSplitPaneMode(false)}
                  >
                    <Maximize2 size={12} />
                    单聚焦
                  </button>
                  <button
                    type="button"
                    className="orch-seg-btn"
                    aria-selected={splitPaneMode}
                    onClick={() => setSplitPaneMode(true)}
                  >
                    <Columns2 size={12} />
                    并排分屏 ({detail.tasks.length})
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="orch-stage-body">
            {/* Pending Approvals Strip */}
            {detail.pending_approvals.length > 0 ? (
              <section className="orch-callout orch-callout--warn" aria-label="等待执行确认">
                {detail.pending_approvals.map((item) => {
                  const aid = item.payload.approval_id || item.interaction_id
                  const eb = engineBadge(item.engine)
                  return (
                    <div key={item.interaction_id} className="orch-row-between">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="orch-row-meta">
                          <span className="orch-pill orch-pill--warn">
                            <ShieldAlert size={12} />
                            等待执行确认
                          </span>
                          <strong style={{ color: 'var(--text)' }}>{item.task_title}</strong>
                          <span className={`${eb.cls} orch-pill--xs`}>{item.model}</span>
                        </div>
                        <div className="orch-approval-cmd">
                          {item.payload.summary || item.payload.tool || item.kind}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="orch-btn orch-btn--primary orch-btn--sm"
                          disabled={busy}
                          onClick={() => void handleApproval(aid, true, 'once')}
                        >
                          允许本次
                        </button>
                        <button
                          type="button"
                          className="orch-btn orch-btn--sm"
                          disabled={busy}
                          onClick={() => void handleApproval(aid, true, 'run')}
                        >
                          本轮放行
                        </button>
                        <button
                          type="button"
                          className="orch-btn orch-btn--danger orch-btn--sm"
                          disabled={busy}
                          onClick={() => void handleApproval(aid, false, 'once')}
                        >
                          拒绝
                        </button>
                      </div>
                    </div>
                  )
                })}
              </section>
            ) : null}

            {/* Inline Contextual Error */}
            {error || detail.run.error ? (
              <div className="orch-callout orch-callout--err">
                <div className="orch-row-between">
                  <span>{error || detail.run.error}</span>
                  {selectedTask ? (
                    <button
                      type="button"
                      className="orch-btn orch-btn--sm"
                      disabled={busy}
                      onClick={() => void triggerRedispatch(false)}
                    >
                      <RefreshCw size={12} />
                      重试当前任务
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Path Overlap Warning */}
            {detail.run.path_overlaps.length > 0 ? (
              <div className="orch-callout orch-callout--warn">
                <div className="orch-row-meta">
                  <AlertTriangle size={14} />
                  <strong style={{ color: 'var(--text)' }}>
                    检测到 {detail.run.path_overlaps.length} 处并行路径重叠风险
                  </strong>
                  {detail.run.path_overlaps.map((w, idx) => (
                    <code key={idx}>
                      {w.pattern_a} ∩ {w.pattern_b}
                    </code>
                  ))}
                </div>
              </div>
            ) : null}

            {/* VIEW 1: LIVE STREAM (Single Focus OR Orca Split-Pane Parallel Monitoring) */}
            {stageView === 'stream' && splitPaneMode ? (
              <div className="orch-split-grid">
                {detail.tasks.map((task) => {
                  const disps = detail.dispatches.filter((d) => d.task_id === task.id)
                  const revs = detail.reviews.filter((r) => r.task_id === task.id)
                  const latestAuthor =
                    disps.find((d) => d.id === task.accepted_dispatch_id) ||
                    [...disps].reverse().find((d) => d.role === 'author') ||
                    disps[disps.length - 1] ||
                    null
                  const eb = latestAuthor ? engineBadge(latestAuthor.engine) : null
                  const paneMsgs = latestAuthor?.workbench_thread_id
                    ? liveMessagesByThread[latestAuthor.workbench_thread_id] || []
                    : []
                  const paneNote = paneSteerNotes[task.id] || ''
                  return (
                    <section
                      key={task.id}
                      className={`orch-split-pane${selectedTaskId === task.id ? ' orch-split-pane--active' : ''}`}
                      onClick={() => setSelectedTaskId(task.id)}
                    >
                      <header className="orch-split-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                          <span className={statusDotClass(task.status)} />
                          <strong className="orch-truncate" title={task.title}>
                            {task.title}
                          </strong>
                          {eb ? <span className={`${eb.cls} orch-pill--xs`}>{eb.short}</span> : null}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          {latestAuthor && latestAuthor.diff_stats.files > 0 ? (
                            <button
                              type="button"
                              className="orch-btn orch-btn--ghost orch-btn--sm orch-tabular"
                              onClick={(e) => {
                                e.stopPropagation()
                                setSelectedTaskId(task.id)
                                setSelectedDispatchId(latestAuthor.id)
                                setStageView('diff')
                              }}
                            >
                              +{latestAuthor.diff_stats.additions}/-{latestAuthor.diff_stats.deletions}
                            </button>
                          ) : (
                            <span className={statusPillClass(task.status)}>{statusLabel(task.status)}</span>
                          )}
                          <button
                            type="button"
                            className="orch-btn orch-btn--ghost orch-btn--sm"
                            title="聚焦此 Worker"
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedTaskId(task.id)
                              setSplitPaneMode(false)
                            }}
                          >
                            <Maximize2 size={12} />
                          </button>
                        </div>
                      </header>

                      <div className="orch-split-scroll">
                        {disps.length === 0 ? (
                          <div className="orch-row-meta">
                            <span className="orch-dot orch-dot--running" />
                            <span>等待 Worker 启动…</span>
                          </div>
                        ) : (
                          disps.map((d) => (
                            <div key={d.id} className="orch-stream-card">
                              <div className="orch-row-between">
                                <span className="orch-row-meta" style={{ color: 'var(--text)', fontWeight: 500 }}>
                                  {d.role === 'reviewer' ? '盲审' : `Author #${d.attempt}`} · {shortModelDisplay(d.model)}
                                </span>
                                <span className="orch-row-meta orch-tabular">
                                  {d.usage.total_tokens.toLocaleString()} tok
                                </span>
                              </div>
                              {d.summary ? <p className="orch-stream-text">{d.summary}</p> : null}
                              {d.error ? (
                                <div style={{ color: 'var(--status-danger)', fontSize: 12 }}>{d.error}</div>
                              ) : null}
                              {d.checks.map((c, idx) => (
                                <div key={idx} className="orch-tool-row">
                                  <span className="orch-truncate">$ {c.command}</span>
                                  <span className={`orch-pill orch-pill--xs ${c.passed ? 'orch-pill--ok' : 'orch-pill--err'}`}>
                                    {c.passed ? 'PASS' : 'FAIL'}
                                  </span>
                                </div>
                              ))}
                            </div>
                          ))
                        )}

                        {paneMsgs.map((msg) => (
                          <div key={String(msg.id)} className="orch-stream-card orch-stream-card--live">
                            <div className="orch-row-meta orch-tabular">
                              <span className="orch-pill orch-pill--running orch-pill--xs">实时输出</span>
                              <span>{formatClock(msg.created_at)}</span>
                            </div>
                            <p className="orch-stream-text">{msg.content}</p>
                          </div>
                        ))}

                        {revs.map((rev) => (
                          <div key={rev.id} className="orch-stream-card orch-stream-card--review">
                            <div className="orch-row-between">
                              <strong style={{ fontSize: 12.5 }}>第 {rev.round} 轮盲审</strong>
                              <span className={statusPillClass(rev.verdict)}>{statusLabel(rev.verdict)}</span>
                            </div>
                            <p className="orch-stream-text">{rev.summary}</p>
                          </div>
                        ))}
                      </div>

                      <form
                        className="orch-split-steer"
                        onSubmit={(e) => {
                          e.preventDefault()
                          if (!paneNote.trim()) return
                          void triggerRedispatch(true, task.id, paneNote)
                        }}
                      >
                        <input
                          value={paneNote}
                          onChange={(e) =>
                            setPaneSteerNotes((prev) => ({ ...prev, [task.id]: e.target.value }))
                          }
                          placeholder="向此 Worker 插话纠偏…"
                        />
                        <button
                          type="submit"
                          className="orch-btn orch-btn--ink orch-btn--sm"
                          disabled={busy || !paneNote.trim()}
                        >
                          <Send size={11} />
                        </button>
                      </form>
                    </section>
                  )
                })}
              </div>
            ) : stageView === 'stream' ? (
              <div className="orch-stream-wrap">
                {selectedTask ? (
                  <div className="orch-row-between" style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
                    <div className="orch-row-meta">
                      <strong style={{ fontSize: 15, color: 'var(--text)' }}>{selectedTask.title}</strong>
                      <span className={statusPillClass(selectedTask.status)}>
                        {statusLabel(selectedTask.status)}
                      </span>
                    </div>
                    <span className="orch-row-meta orch-tabular">
                      {selectedTask.worktree_key ? <code>{selectedTask.worktree_key}</code> : null}
                      <span>base {detail.run.base_sha.slice(0, 8)}</span>
                    </span>
                  </div>
                ) : null}

                {taskDispatches.length === 0 && taskReviews.length === 0 ? (
                  <div className="orch-stream-card">
                    <div className="orch-row-meta">
                      <span className="orch-dot orch-dot--running" />
                      <strong style={{ color: 'var(--text)' }}>等待 Worker 启动执行…</strong>
                    </div>
                    <p className="orch-stream-text" style={{ color: 'var(--secondary)' }}>
                      {selectedTask?.spec || detail.run.goal}
                    </p>
                  </div>
                ) : null}

                {taskDispatches.map((d) => {
                  const eb = engineBadge(d.engine)
                  const isSelected = selectedDispatch?.id === d.id
                  return (
                    <article
                      key={d.id}
                      className={`orch-stream-card${d.status === 'running' ? ' orch-stream-card--live' : ''}`}
                      onClick={() => setSelectedDispatchId(d.id)}
                    >
                      <div className="orch-row-between">
                        <div className="orch-row-meta">
                          <strong style={{ color: 'var(--text)' }}>
                            {d.role === 'reviewer'
                              ? `盲审 · ${shortModelDisplay(d.model)}`
                              : `Author #${d.attempt} · ${shortModelDisplay(d.model)}`}
                          </strong>
                          <span className={`${eb.cls} orch-pill--xs`}>{eb.short}</span>
                          <span className={statusPillClass(d.status)}>{statusLabel(d.status)}</span>
                        </div>
                        <span className="orch-row-meta orch-tabular">
                          <span>
                            +{d.diff_stats.additions}/-{d.diff_stats.deletions}
                          </span>
                          <span>·</span>
                          <span>{d.usage.total_tokens.toLocaleString()} tok</span>
                          {formatClock(d.started_at) ? <span>· {formatClock(d.started_at)}</span> : null}
                        </span>
                      </div>

                      {d.summary ? <p className="orch-stream-text">{d.summary}</p> : null}
                      {d.error ? (
                        <div style={{ color: 'var(--status-danger)', fontSize: 12.5 }}>{d.error}</div>
                      ) : null}

                      {d.checks.map((c, idx) => (
                        <div key={idx} className="orch-tool-row">
                          <span className="orch-truncate">$ {c.command}</span>
                          <span className={`orch-pill orch-pill--xs ${c.passed ? 'orch-pill--ok' : 'orch-pill--err'}`}>
                            {c.passed ? 'PASS' : 'FAIL'}
                          </span>
                        </div>
                      ))}

                      {isSelected && d.diff_stats.files > 0 ? (
                        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="orch-btn orch-btn--sm"
                            onClick={(e) => {
                              e.stopPropagation()
                              setSelectedDispatchId(d.id)
                              setStageView('diff')
                            }}
                          >
                            查看代码 Diff ({d.diff_stats.files} 文件)
                            <ArrowRight size={12} />
                          </button>
                        </div>
                      ) : null}
                    </article>
                  )
                })}

                {liveMessages.map((msg) => (
                  <article key={String(msg.id)} className="orch-stream-card orch-stream-card--live">
                    <div className="orch-row-between">
                      <div className="orch-row-meta">
                        <strong style={{ color: 'var(--text)' }}>
                          Worker 实时输出 · {shortModelDisplay(selectedDispatch?.model || 'Agent')}
                        </strong>
                        <span className="orch-pill orch-pill--running orch-pill--xs">实时流</span>
                      </div>
                      <span className="orch-row-meta orch-tabular">{formatClock(msg.created_at)}</span>
                    </div>
                    <p className="orch-stream-text">{msg.content}</p>
                  </article>
                ))}

                {taskReviews.map((rev) => (
                  <article key={rev.id} className="orch-stream-card orch-stream-card--review">
                    <div className="orch-row-between">
                      <div className="orch-row-meta">
                        <strong style={{ color: 'var(--text)' }}>第 {rev.round} 轮只读盲审</strong>
                        <span className={statusPillClass(rev.verdict)}>{statusLabel(rev.verdict)}</span>
                      </div>
                      <span className="orch-row-meta orch-tabular">{formatClock(rev.created_at)}</span>
                    </div>
                    <p className="orch-stream-text">{rev.summary}</p>
                    {rev.findings.length > 0 ? (
                      <div className="orch-finding-list">
                        {rev.findings.map((f, idx) => (
                          <div key={idx} className="orch-finding-item">
                            <div className="orch-row-between">
                              <div className="orch-row-meta">
                                <span
                                  className={`orch-pill orch-pill--xs ${
                                    f.severity === 'blocker' ? 'orch-pill--err' : 'orch-pill--warn'
                                  }`}
                                >
                                  {f.severity}
                                </span>
                                <code>
                                  {f.path}
                                  {f.line ? `:${f.line}` : ''}
                                </code>
                              </div>
                              <button
                                type="button"
                                className="orch-btn orch-btn--sm"
                                onClick={() => setStageView('diff')}
                              >
                                跳转 Diff 批注
                                <ArrowRight size={12} />
                              </button>
                            </div>
                            <div style={{ color: 'var(--text)' }}>{f.comment}</div>
                            {f.suggestion ? <div>建议：{f.suggestion}</div> : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            ) : stageView === 'diff' ? (
              /* VIEW 2: FULL-WIDTH DIFF ANNOTATOR */
              <div className="orch-diff-wrap">
                <div className="orch-row-between">
                  <div className="orch-row-meta">
                    <span>点击任意代码行左侧「+」添加行级批注，打包发回当前 Worker 定向修订</span>
                    {taskDispatches.length > 1 ? (
                      <select
                        aria-label="切换 Dispatch 版本"
                        value={selectedDispatchId || ''}
                        onChange={(e) => setSelectedDispatchId(e.target.value)}
                        style={{
                          height: 28,
                          borderRadius: 7,
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--text)',
                          padding: '0 8px',
                          fontSize: 12,
                        }}
                      >
                        {taskDispatches.map((d) => (
                          <option key={d.id} value={d.id}>
                            #{d.attempt} · {shortModelDisplay(d.model)} (+{d.diff_stats.additions}/-{d.diff_stats.deletions})
                          </option>
                        ))}
                      </select>
                    ) : null}
                  </div>
                  {unresolvedTaskAnnotations.length > 0 ? (
                    <button
                      type="button"
                      className="orch-btn orch-btn--primary orch-btn--sm"
                      disabled={busy}
                      onClick={() => void triggerRedispatch(true)}
                    >
                      <MessageSquarePlus size={13} />
                      携带 {unresolvedTaskAnnotations.length} 条批注退回修订
                    </button>
                  ) : (
                    <span className="orch-pill orch-pill--ok">无未处理批注</span>
                  )}
                </div>

                {diffLoading ? (
                  <div className="orch-card" style={{ color: 'var(--muted)' }}>
                    正在从独立 Worktree 索引读取代码 Diff…
                  </div>
                ) : parsedDiff.length === 0 ? (
                  <div className="orch-card" style={{ color: 'var(--muted)' }}>
                    当前 Dispatch 尚未产生文件改动。
                  </div>
                ) : (
                  <section className="orch-diff-surface">
                    {parsedDiff.map((row, idx) => {
                      if (row.kind === 'file') {
                        return (
                          <div key={idx} className="orch-diff-file">
                            {row.text}
                          </div>
                        )
                      }
                      const lineAnns =
                        row.lineNo !== null
                          ? detail.annotations.filter(
                              (a) =>
                                a.dispatch_id === selectedDispatchId &&
                                a.path === row.file &&
                                a.line === row.lineNo,
                            )
                          : []
                      const isAddingHere =
                        annotatingLine &&
                        row.lineNo !== null &&
                        annotatingLine.file === row.file &&
                        annotatingLine.line === row.lineNo
                      return (
                        <div key={idx}>
                          <div
                            className={`orch-diff-line ${row.kind}`}
                            onClick={() => {
                              if (row.lineNo !== null) {
                                setAnnotatingLine({ file: row.file, line: row.lineNo })
                                setAnnotationDraft('')
                              }
                            }}
                          >
                            <button
                              type="button"
                              className="orch-diff-plus"
                              hidden={row.lineNo === null}
                              aria-label={`在第 ${row.lineNo} 行添加批注`}
                            >
                              +
                            </button>
                            <span className="orch-diff-ln orch-tabular">{row.lineNo ?? ''}</span>
                            <span className="orch-diff-text">{row.text}</span>
                          </div>
                          {lineAnns.map((ann) => (
                            <div key={ann.id} className="orch-inline-note">
                              <div className="orch-row-between">
                                <code>
                                  {ann.path}:{ann.line}
                                </code>
                                <span
                                  className={`orch-pill orch-pill--xs ${
                                    ann.resolved ? 'orch-pill--ok' : 'orch-pill--warn'
                                  }`}
                                >
                                  {ann.resolved ? '已发回修订' : '待修订'}
                                </span>
                              </div>
                              <div style={{ fontSize: 13 }}>{ann.body}</div>
                            </div>
                          ))}
                          {isAddingHere ? (
                            <div className="orch-inline-note">
                              <div className="orch-row-between">
                                <strong>
                                  在第 {annotatingLine.line} 行添加修订意见（{annotatingLine.file}）
                                </strong>
                                <button
                                  type="button"
                                  className="orch-btn orch-btn--ghost orch-btn--sm"
                                  onClick={() => setAnnotatingLine(null)}
                                >
                                  取消
                                </button>
                              </div>
                              <textarea
                                value={annotationDraft}
                                onChange={(e) => setAnnotationDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                    e.preventDefault()
                                    void submitAnnotation()
                                  }
                                }}
                                placeholder="写下针对这一行的修改要求…"
                                autoFocus
                              />
                              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                                <button
                                  type="button"
                                  className="orch-btn orch-btn--primary orch-btn--sm"
                                  disabled={busy || !annotationDraft.trim()}
                                  onClick={() => void submitAnnotation()}
                                >
                                  保存批注
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </section>
                )}
              </div>
            ) : stageView === 'overview' ? (
              /* VIEW 3: OVERVIEW (Plan Gate / Compete Matrix / 3-Step / Interactive SVG DAG) */
              <div className="orch-overview-wrap">
                {detail.run.status === 'awaiting_plan_approval' ? (
                  <section className="orch-card">
                    <div className="orch-row-between">
                      <div>
                        <strong style={{ fontSize: 15 }}>并行拆单计划确认</strong>
                        <div className="orch-row-meta" style={{ marginTop: 3 }}>
                          批准前可调整子任务规格、负责路径（owned_paths）、依赖顺序与模型分工。
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="orch-btn orch-btn--sm"
                          onClick={() =>
                            setPlanDrafts((prev) => [
                              ...prev,
                              {
                                key: `task-${prev.length + 1}`,
                                title: '新子任务',
                                spec: '',
                                depends_on: [],
                                owned_paths: '',
                                acceptance_commands: '',
                                author_model: authorModel,
                                reviewer_model: reviewerModel,
                              },
                            ])
                          }
                        >
                          <Plus size={12} />
                          添加子任务
                        </button>
                        <button
                          type="button"
                          className="orch-btn orch-btn--sm"
                          disabled={busy}
                          onClick={() => void savePlanAndStart(false)}
                        >
                          保存修改
                        </button>
                        <button
                          type="button"
                          className="orch-btn orch-btn--primary orch-btn--sm"
                          disabled={busy}
                          onClick={() => void savePlanAndStart(true)}
                        >
                          <Play size={12} />
                          批准并启动
                        </button>
                      </div>
                    </div>

                    {planDrafts.map((draft, idx) => (
                      <div key={idx} className="orch-plan-item">
                        <div className="orch-form-grid">
                          <label className="orch-field">
                            任务标识 (key)
                            <input
                              value={draft.key}
                              onChange={(e) =>
                                setPlanDrafts((prev) =>
                                  prev.map((x, i) => (i === idx ? { ...x, key: e.target.value } : x)),
                                )
                              }
                            />
                          </label>
                          <label className="orch-field">
                            标题
                            <input
                              value={draft.title}
                              onChange={(e) =>
                                setPlanDrafts((prev) =>
                                  prev.map((x, i) => (i === idx ? { ...x, title: e.target.value } : x)),
                                )
                              }
                            />
                          </label>
                        </div>
                        <label className="orch-field">
                          实现规格
                          <textarea
                            value={draft.spec}
                            onChange={(e) =>
                              setPlanDrafts((prev) =>
                                prev.map((x, i) => (i === idx ? { ...x, spec: e.target.value } : x)),
                              )
                            }
                          />
                        </label>
                        <div className="orch-form-grid">
                          <label className="orch-field">
                            负责路径 owned_paths（逗号分隔）
                            <input
                              value={draft.owned_paths}
                              onChange={(e) =>
                                setPlanDrafts((prev) =>
                                  prev.map((x, i) =>
                                    i === idx ? { ...x, owned_paths: e.target.value } : x,
                                  ),
                                )
                              }
                            />
                          </label>
                          <label className="orch-field">
                            前置依赖 key（逗号分隔）
                            <input
                              value={draft.depends_on.join(', ')}
                              onChange={(e) =>
                                setPlanDrafts((prev) =>
                                  prev.map((x, i) =>
                                    i === idx
                                      ? {
                                          ...x,
                                          depends_on: e.target.value
                                            .split(',')
                                            .map((s) => s.trim())
                                            .filter(Boolean),
                                        }
                                      : x,
                                  ),
                                )
                              }
                            />
                          </label>
                        </div>
                        <div className="orch-form-grid">
                          <label className="orch-field">
                            主写模型
                            <select
                              value={draft.author_model}
                              onChange={(e) =>
                                setPlanDrafts((prev) =>
                                  prev.map((x, i) =>
                                    i === idx ? { ...x, author_model: e.target.value } : x,
                                  ),
                                )
                              }
                            >
                              <option value="">继承默认</option>
                              {availableModels.map((m) => (
                                <option key={m.value} value={m.value}>
                                  {m.label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="orch-field">
                            盲审模型（只读）
                            <select
                              value={draft.reviewer_model}
                              onChange={(e) =>
                                setPlanDrafts((prev) =>
                                  prev.map((x, i) =>
                                    i === idx ? { ...x, reviewer_model: e.target.value } : x,
                                  ),
                                )
                              }
                            >
                              <option value="">不开启盲审</option>
                              {availableModels.map((m) => (
                                <option key={m.value} value={m.value}>
                                  {m.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        {planDrafts.length > 1 ? (
                          <div>
                            <button
                              type="button"
                              className="orch-btn orch-btn--danger orch-btn--sm"
                              onClick={() =>
                                setPlanDrafts((prev) => prev.filter((_, i) => i !== idx))
                              }
                            >
                              <Trash2 size={12} />
                              移除子任务
                            </button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </section>
                ) : detail.run.mode === 'compete' && selectedTask ? (
                  <section className="orch-card">
                    <div>
                      <strong style={{ fontSize: 15, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Trophy size={15} />
                        多模型竞跑对比矩阵
                      </strong>
                      <div className="orch-row-meta" style={{ marginTop: 3 }}>
                        点击卡片查看候选 Diff 与行级批注，确认后点击「选定此方案」进入合入预演。
                      </div>
                    </div>
                    <div className="orch-compete-grid">
                      {taskDispatches
                        .filter((d) => d.role === 'author')
                        .map((d) => {
                          const eb = engineBadge(d.engine)
                          const isWinner = selectedTask.accepted_dispatch_id === d.id
                          return (
                            <article
                              key={d.id}
                              className={`orch-candidate-card${isWinner ? ' winner' : selectedDispatchId === d.id ? ' selected' : ''}`}
                              onClick={() => {
                                setSelectedDispatchId(d.id)
                                setStageView('diff')
                              }}
                            >
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                <div className="orch-row-between">
                                  <span className={`${eb.cls} orch-pill--xs`}>{eb.short}</span>
                                  <span className={statusPillClass(d.status)}>{statusLabel(d.status)}</span>
                                </div>
                                <strong style={{ fontSize: 14.5 }}>{shortModelDisplay(d.model)}</strong>
                                <p style={{ margin: 0, fontSize: 12.5, color: 'var(--secondary)' }}>
                                  {d.summary || d.error || '正在独立 Worktree 执行…'}
                                </p>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                <div className="orch-stat-grid orch-tabular">
                                  <div>
                                    <small>代码变更</small>
                                    <strong>
                                      +{d.diff_stats.additions}/-{d.diff_stats.deletions}
                                    </strong>
                                  </div>
                                  <div>
                                    <small>文件</small>
                                    <strong>{d.diff_stats.files}</strong>
                                  </div>
                                  <div>
                                    <small>Token</small>
                                    <strong>{d.usage.total_tokens.toLocaleString()}</strong>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className={`orch-btn${isWinner ? ' orch-btn--primary' : ''}`}
                                  disabled={busy || d.status !== 'completed'}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    void selectCompeteWinner(selectedTask.id, d.id)
                                  }}
                                >
                                  <CheckCircle2 size={13} />
                                  {isWinner ? '已选定胜出方案' : '选定此方案进入合入'}
                                </button>
                              </div>
                            </article>
                          )
                        })}
                    </div>
                  </section>
                ) : detail.run.mode === 'write_review' && detail.tasks[0] ? (
                  (() => {
                    const t = detail.tasks[0]
                    const latestAuthor = [...detail.dispatches]
                      .reverse()
                      .find((d) => d.task_id === t.id && d.role === 'author')
                    const latestRev = [...detail.reviews].reverse().find((r) => r.task_id === t.id)
                    return (
                      <section className="orch-card">
                        <div className="orch-row-between">
                          <div>
                            <div className="orch-row-meta">双引擎写审闭环</div>
                            <strong style={{ fontSize: 15 }}>{t.title}</strong>
                          </div>
                          <span className={statusPillClass(t.status)}>{statusLabel(t.status)}</span>
                        </div>
                        <div className="orch-pipeline-grid">
                          <button
                            type="button"
                            className="orch-stage-box"
                            onClick={() => {
                              setSelectedTaskId(t.id)
                              setStageView('diff')
                            }}
                          >
                            <span className="orch-row-meta">1. 主写实现</span>
                            <strong>{shortModelDisplay(latestAuthor?.model || t.assigned_author?.model || '默认模型')}</strong>
                            <span className="orch-row-meta orch-tabular">
                              {latestAuthor
                                ? `+${latestAuthor.diff_stats.additions}/-${latestAuthor.diff_stats.deletions} · ${latestAuthor.diff_stats.files} 文件`
                                : '等待执行'}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="orch-stage-box"
                            onClick={() => {
                              setSelectedTaskId(t.id)
                              setStageView('stream')
                            }}
                          >
                            <span className="orch-row-meta">2. 只读盲审</span>
                            <strong>{t.assigned_reviewer?.model ? shortModelDisplay(t.assigned_reviewer.model) : '未启用'}</strong>
                            <span className="orch-row-meta orch-tabular">
                              {latestRev
                                ? `第 ${t.review_round}/${t.max_review_rounds} 轮 · ${statusLabel(latestRev.verdict)}`
                                : t.assigned_reviewer
                                  ? `第 ${t.review_round}/${t.max_review_rounds} 轮`
                                  : '跳过盲审'}
                            </span>
                          </button>
                          <button
                            type="button"
                            className={`orch-stage-box${detail.run.integration && detail.run.integration.conflicts.length === 0 ? ' orch-stage-box--ok' : ''}`}
                            onClick={() => setStageView('merge')}
                          >
                            <span className="orch-row-meta">3. 沙箱合入预演</span>
                            <strong>
                              {detail.run.integration
                                ? detail.run.integration.conflicts.length === 0
                                  ? '零冲突 · 待确认合入'
                                  : '存在冲突待处理'
                                : '等待验收完成'}
                            </strong>
                            <span className="orch-row-meta">主工作区保持洁净</span>
                          </button>
                        </div>
                      </section>
                    )
                  })()
                ) : (
                  <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div className="orch-row-between">
                      <div>
                        <strong style={{ fontSize: 15 }}>并行拆单拓扑图（DAG）</strong>
                        <div className="orch-row-meta" style={{ marginTop: 2 }}>
                          点击任意节点直接进入该 Worker 的实时流与代码 Diff。
                        </div>
                      </div>
                      {detail.run.path_overlaps.length === 0 ? (
                        <span className="orch-pill orch-pill--ok">路径隔离校验：无文件重叠</span>
                      ) : null}
                    </div>
                    <div className="orch-dag-viewport">
                      <div
                        className="orch-dag-stage"
                        style={{ width: dagLayout.totalWidth, height: dagLayout.totalHeight }}
                      >
                        <svg className="orch-dag-svg">
                          {detail.tasks.flatMap((t) =>
                            t.depends_on.map((depId) => {
                              const from = dagLayout.positions.get(depId)
                              const to = dagLayout.positions.get(t.id)
                              if (!from || !to) return null
                              const x1 = from.x + dagLayout.nodeW
                              const y1 = from.y + dagLayout.nodeH / 2
                              const x2 = to.x
                              const y2 = to.y + dagLayout.nodeH / 2
                              const mx = (x1 + x2) / 2
                              const cls = ['running', 'in_review', 'reworking'].includes(t.status)
                                ? 'orch-dag-edge orch-dag-edge--active'
                                : t.status === 'accepted'
                                  ? 'orch-dag-edge orch-dag-edge--done'
                                  : 'orch-dag-edge'
                              return (
                                <path
                                  key={`${depId}->${t.id}`}
                                  d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                                  className={cls}
                                />
                              )
                            }),
                          )}
                        </svg>

                        {detail.tasks.map((task) => {
                          const pos = dagLayout.positions.get(task.id) || { x: 20, y: 20 }
                          const latestAuthor = [...detail.dispatches]
                            .reverse()
                            .find((d) => d.task_id === task.id && d.role === 'author')
                          const eb = latestAuthor ? engineBadge(latestAuthor.engine) : null
                          const pendingAnns = detail.annotations.filter(
                            (a) => a.task_id === task.id && !a.resolved,
                          ).length
                          const selected = selectedTaskId === task.id
                          return (
                            <div
                              key={task.id}
                              className={`orch-dag-node${selected ? ' selected' : ''}`}
                              style={{
                                left: pos.x,
                                top: pos.y,
                                width: dagLayout.nodeW,
                                height: dagLayout.nodeH,
                              }}
                              onClick={() => {
                                setSelectedTaskId(task.id)
                                setStageView('stream')
                              }}
                            >
                              <div className="orch-row-between">
                                <span className={statusPillClass(task.status)}>
                                  {statusLabel(task.status)}
                                </span>
                                {eb ? (
                                  <span className={`${eb.cls} orch-pill--xs`}>
                                    {shortModelDisplay(latestAuthor?.model || eb.short)}
                                  </span>
                                ) : (
                                  <span className="orch-pill orch-pill--xs">
                                    {shortModelDisplay(task.assigned_author?.model || '默认')}
                                  </span>
                                )}
                              </div>
                              <div className="orch-dag-node-title orch-truncate" title={task.title}>
                                {task.title}
                              </div>
                              <div className="orch-dag-node-foot orch-tabular">
                                <span>
                                  {latestAuthor
                                    ? `+${latestAuthor.diff_stats.additions}/-${latestAuthor.diff_stats.deletions}`
                                    : '待执行'}
                                </span>
                                {pendingAnns > 0 ? (
                                  <span style={{ color: 'var(--status-warn)' }}>
                                    {pendingAnns} 批注
                                  </span>
                                ) : (
                                  <span>
                                    {latestAuthor
                                      ? `${latestAuthor.usage.total_tokens.toLocaleString()} tok`
                                      : '0 tok'}
                                  </span>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </section>
                )}
              </div>
            ) : (
              /* VIEW 4: INTEGRATION & SAFE MERGE */
              <div className="orch-overview-wrap">
                <section className="orch-card">
                  <div className="orch-row-between">
                    <div>
                      <strong style={{ fontSize: 15 }}>Integration 沙箱合入预演</strong>
                      <div className="orch-row-meta" style={{ marginTop: 3 }}>
                        所有子任务在独立 Integration Worktree 演练三方合并；主工作区在确认前保持零写入。
                      </div>
                    </div>
                    <button
                      type="button"
                      className="orch-btn orch-btn--sm"
                      disabled={busy}
                      onClick={() => void triggerIntegrate()}
                    >
                      <RefreshCw size={12} />
                      重新预演
                    </button>
                  </div>

                  {!detail.run.integration ? (
                    <div className="orch-row-meta" style={{ lineHeight: 1.6 }}>
                      待任务验收完成后将自动演练合并，也可随时点击右上角「重新预演」查看综合 Diff。
                    </div>
                  ) : (
                    <>
                      <div className="orch-stat-grid orch-tabular">
                        <div>
                          <small>已合入任务</small>
                          <strong>
                            {detail.run.integration.integrated_tasks.length} / {detail.tasks.length}
                          </strong>
                        </div>
                        <div>
                          <small>总变更量</small>
                          <strong>
                            +{detail.run.integration.diff_stats.additions}/-
                            {detail.run.integration.diff_stats.deletions} ({detail.run.integration.diff_stats.files} 文件)
                          </strong>
                        </div>
                        <div>
                          <small>冲突检查</small>
                          <strong
                            style={{
                              color:
                                detail.run.integration.conflicts.length === 0
                                  ? 'var(--status-ok)'
                                  : 'var(--status-danger)',
                            }}
                          >
                            {detail.run.integration.conflicts.length === 0
                              ? '零合并冲突'
                              : `${detail.run.integration.conflicts.length} 处冲突`}
                          </strong>
                        </div>
                      </div>

                      {detail.run.integration.conflicts.length > 0 ? (
                        <div className="orch-callout orch-callout--err">
                          集成冲突：
                          {detail.run.integration.conflicts
                            .map((c) => `${c.task_title} (${c.files.join(', ') || c.message})`)
                            .join('；')}
                        </div>
                      ) : null}

                      {detail.run.integration.checks.map((c, idx) => (
                        <div key={idx} className="orch-tool-row">
                          <span className="orch-truncate">$ {c.command}</span>
                          <span className={`orch-pill orch-pill--xs ${c.passed ? 'orch-pill--ok' : 'orch-pill--err'}`}>
                            {c.passed ? 'PASS' : 'FAIL'}
                          </span>
                        </div>
                      ))}

                      <div className="orch-row-meta">
                        {detail.run.integration.merged_branch ? (
                          <span className="orch-pill orch-pill--ok">
                            已导出分支：{detail.run.integration.merged_branch}
                          </span>
                        ) : null}
                        {detail.run.integration.applied_to_workspace ? (
                          <span className="orch-pill orch-pill--ok">已安全合入主工作区</span>
                        ) : null}
                      </div>

                      <label className="orch-field">
                        导出本地 Git 分支名（可选）
                        <input
                          value={mergeBranch}
                          onChange={(e) => setMergeBranch(e.target.value)}
                          placeholder={`orch/${detail.run.id}`}
                        />
                      </label>

                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="orch-btn orch-btn--primary"
                          disabled={busy || detail.run.integration.conflicts.length > 0}
                          onClick={() => void triggerMerge('branch')}
                        >
                          <GitBranch size={13} />
                          导出为独立 Git 分支
                        </button>
                        <button
                          type="button"
                          className="orch-btn orch-btn--ink"
                          disabled={busy || detail.run.integration.conflicts.length > 0}
                          onClick={() => setMergeConfirmOpen(true)}
                        >
                          <GitPullRequestDraft size={13} />
                          安全合入主工作区
                        </button>
                      </div>
                    </>
                  )}
                </section>

                {integrationDiffText ? (
                  <section className="orch-diff-surface">
                    {parseUnifiedDiff(integrationDiffText).map((row, idx) =>
                      row.kind === 'file' ? (
                        <div key={idx} className="orch-diff-file">
                          {row.text}
                        </div>
                      ) : (
                        <div key={idx} className={`orch-diff-line ${row.kind}`}>
                          <span className="orch-diff-plus" aria-hidden="true" />
                          <span className="orch-diff-ln orch-tabular">{row.lineNo ?? ''}</span>
                          <span className="orch-diff-text">{row.text}</span>
                        </div>
                      ),
                    )}
                  </section>
                ) : null}
              </div>
            )}
          </div>

          {/* Sticky Bottom Steer / Re-dispatch Dock (Single-Focus Stream View) */}
          {stageView === 'stream' && !splitPaneMode && selectedTask ? (
            <div className="orch-steer-dock">
              <form
                className="orch-steer-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void triggerRedispatch(true)
                }}
              >
                {openPopover === 'steerModel' ? (
                  <div className="orch-popover orch-popover--right" role="dialog" aria-label="切换重派模型">
                    <div className="orch-popover-head">切换新一轮修订模型</div>
                    <button
                      type="button"
                      className="orch-popover-item"
                      aria-selected={!redispatchModel}
                      onClick={() => {
                        setRedispatchModel('')
                        setOpenPopover(null)
                      }}
                    >
                      <span>沿用当前模型（{shortModelDisplay(selectedTask.assigned_author?.model || '默认')}）</span>
                      {!redispatchModel ? <Check size={13} /> : null}
                    </button>
                    {availableModels.map((m) => (
                      <button
                        key={m.value}
                        type="button"
                        className="orch-popover-item"
                        aria-selected={redispatchModel === m.value}
                        onClick={() => {
                          setRedispatchModel(m.value)
                          setOpenPopover(null)
                        }}
                      >
                        <span className="orch-truncate">{m.short}</span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{m.engineTag}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                <input
                  className="orch-steer-input"
                  value={redispatchNote}
                  onChange={(e) => setRedispatchNote(e.target.value)}
                  placeholder={
                    unresolvedTaskAnnotations.length > 0
                      ? `向当前 Worker 补充要求，或直接发送（将附带 ${unresolvedTaskAnnotations.length} 条批注）…`
                      : '向当前 Worker 插话纠偏，或切换模型发起新一轮修订…'
                  }
                />
                <button
                  type="button"
                  className="orch-btn orch-btn--sm"
                  data-orch-pop-trigger
                  onClick={() => setOpenPopover((p) => (p === 'steerModel' ? null : 'steerModel'))}
                >
                  <span className="orch-truncate" style={{ maxWidth: 130 }}>
                    {redispatchModel ? `换 ${shortModelDisplay(redispatchModel)}` : '改派模型'}
                  </span>
                </button>
                <button
                  type="submit"
                  className="orch-btn orch-btn--ink orch-btn--sm"
                  disabled={
                    busy ||
                    (!redispatchNote.trim() &&
                      !redispatchModel &&
                      unresolvedTaskAnnotations.length === 0)
                  }
                >
                  <Send size={12} />
                  发送修订
                </button>
              </form>
            </div>
          ) : null}

          <footer className="orch-foot-bar">
            <div className="orch-row-meta">
              <span>独立 Git Worktree 沙箱</span>
              <span>·</span>
              <span>
                主工作区：
                <strong style={{ color: 'var(--status-ok)', fontWeight: 600 }}>
                  {detail.run.integration?.applied_to_workspace ? '已确认合入' : '洁净未写入'}
                </strong>
              </span>
            </div>
            {notice ? <span style={{ color: 'var(--status-info)', fontWeight: 500 }}>{notice}</span> : null}
          </footer>
        </>
      )}

          {/* Collapsible Embedded Worktree PTY Terminal Drawer */}
          {terminalOpen ? (
            <OrchestratorTerminalDrawer
              projectId={projectId}
              threadId={selectedDispatch?.workbench_thread_id || null}
              title={
                selectedTask?.worktree_key
                  ? `终端 · ${selectedTask.worktree_key}`
                  : `终端 · ${projectName}`
              }
              onClose={() => setTerminalOpen(false)}
            />
          ) : null}
        </div>

        {/* Right-Side Orca Design Mode: Embedded Live Browser Preview + Element/Screenshot Context */}
        {designModeOpen ? (
          <aside className="orch-design-pane" aria-label="Design Mode 实时预览">
            <header className="orch-design-head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                <Globe size={14} />
                Design Mode · 实时预览
              </span>
              <button
                type="button"
                className="orch-btn orch-btn--ghost orch-btn--sm"
                aria-label="关闭 Design Mode"
                onClick={() => setDesignModeOpen(false)}
              >
                <X size={14} />
              </button>
            </header>
            <div className="orch-design-tip">
              打开本地预览页后，使用下方工具栏的「引用选区 / 截屏引用」可直接将页面元素与截图注入编排指令或 Worker 修订框。
            </div>
            <div className="orch-design-body">
              {designBusy ? (
                <div className="orch-term-loading">正在初始化项目预览会话…</div>
              ) : activeBrowserThreadId ? (
                <ErrorBoundary label="Design Mode 预览" compact>
                  <BrowserPanel
                    key={`${projectId}:${activeBrowserThreadId}`}
                    visible
                    threadId={activeBrowserThreadId}
                    workspaceId={projectId}
                    running={false}
                    supportsImages={supportsImages}
                    onClose={() => setDesignModeOpen(false)}
                    onInputBusy={() => {}}
                    onReference={(text) => handleDesignReference(text)}
                  />
                </ErrorBoundary>
              ) : (
                <div className="orch-term-loading">
                  未检测到可用预览会话，请先在左侧任一项目发起一次对话或点击上方重试。
                </div>
              )}
            </div>
          </aside>
        ) : null}
      </div>

      {/* Slide-over History Drawer (Replaces Permanent 288px Double Sidebar) */}
      {historyDrawerOpen ? (
        <div
          className="orch-scrim"
          onClick={(e) => {
            if (e.target === e.currentTarget) setHistoryDrawerOpen(false)
          }}
        >
          <aside className="orch-drawer" role="dialog" aria-modal="true" aria-label="编排历史记录">
            <div className="orch-drawer-head">
              <strong style={{ fontSize: 13.5 }}>编排记录（{projectName}）</strong>
              <div style={{ display: 'flex', gap: 6 }}>
                <button type="button" className="orch-btn orch-btn--sm" onClick={openComposer}>
                  <Plus size={12} />
                  新建
                </button>
                <button
                  type="button"
                  className="orch-btn orch-btn--ghost orch-btn--sm"
                  aria-label="关闭历史记录"
                  onClick={() => setHistoryDrawerOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="orch-drawer-list">
              {runs.length === 0 ? (
                <div style={{ padding: '18px 10px', fontSize: 12.5, color: 'var(--muted)' }}>
                  当前项目暂无编排记录。关闭后直接在中间输入框描述任务即可启动。
                </div>
              ) : (
                runs.map((item) => (
                  <button
                    key={item.run.id}
                    type="button"
                    className="orch-recent-row"
                    onClick={() => {
                      setSelectedRunId(item.run.id)
                      setComposeMode(false)
                      setStageView('stream')
                      setHistoryDrawerOpen(false)
                      setError('')
                      setNotice('')
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                        <span className={statusDotClass(item.run.status)} />
                        <span className="orch-truncate" style={{ fontWeight: 500 }}>
                          {item.run.title}
                        </span>
                      </div>
                      <div className="orch-row-meta orch-tabular">
                        <span>
                          {modeLabel(item.run.mode)} · {item.task_counts.accepted}/{item.task_counts.total}
                        </span>
                        <span>·</span>
                        <span>{item.usage.total_tokens.toLocaleString()} tok</span>
                      </div>
                    </div>
                    {item.pending_approvals > 0 ? (
                      <span className="orch-pill orch-pill--warn orch-pill--xs">
                        待审 {item.pending_approvals}
                      </span>
                    ) : null}
                  </button>
                ))
              )}
            </div>
          </aside>
        </div>
      ) : null}

      {/* Safe Merge Confirmation Modal */}
      {mergeConfirmOpen ? (
        <div
          className="orch-scrim orch-scrim--center"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMergeConfirmOpen(false)
          }}
        >
          <div
            className="orch-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="orchMergeConfirmTitle"
          >
            <div className="orch-modal-head">
              <strong id="orchMergeConfirmTitle" style={{ fontSize: 15 }}>
                确认合入主工作区
              </strong>
              <button
                type="button"
                className="orch-btn orch-btn--ghost orch-btn--sm"
                aria-label="关闭确认框"
                onClick={() => setMergeConfirmOpen(false)}
              >
                <X size={14} />
              </button>
            </div>
            <div className="orch-modal-body">
              将把 Integration Worktree 中已通过摘要校验的零冲突改动写入当前主工作区。你也可以改选导出到独立 Git 分支再手动合并。按 Esc 可取消。
            </div>
            <div className="orch-modal-foot">
              <button
                type="button"
                className="orch-btn orch-btn--sm"
                onClick={() => setMergeConfirmOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="orch-btn orch-btn--primary orch-btn--sm"
                disabled={busy}
                onClick={() => void triggerMerge('workspace')}
              >
                确认合入
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
