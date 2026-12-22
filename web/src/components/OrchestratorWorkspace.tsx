import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  GitBranch,
  GitMerge,
  GitPullRequestDraft,
  Menu,
  MessageSquarePlus,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  Trash2,
  Trophy,
  X,
} from 'lucide-react'
import { fetchThread, resolveToolApproval } from '../lib/stream'
import type { ConversationMessage, ModelInfo } from '../types'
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

type StageView = 'stream' | 'diff' | 'overview' | 'merge'

interface EngineTarget {
  model?: string | null
  reasoning_effort?: string | null
  label?: string | null
}

interface DiffStats {
  files: number
  additions: number
  deletions: number
}

interface CheckResult {
  command: string
  passed: boolean
  exit_code: number
  output_tail: string
  duration_ms: number
}

interface IntegrationConflict {
  task_id: string
  task_title: string
  message: string
  files: string[]
}

interface IntegrationSummary {
  worktree_key: string
  base_sha: string
  head_sha: string
  digest: string
  diff_stats: DiffStats
  integrated_tasks: string[]
  conflicts: IntegrationConflict[]
  checks: CheckResult[]
  merged_branch?: string | null
  applied_to_workspace: boolean
  updated_at: string
}

interface PathOverlapWarning {
  task_a: string
  task_b: string
  pattern_a: string
  pattern_b: string
}

interface OrchestrationRun {
  id: string
  project_id: string
  workspace_source: string
  title: string
  goal: string
  mode: OrchestrationMode
  status: RunStatus
  base_sha: string
  policy: {
    max_concurrency: number
    max_review_rounds: number
    task_timeout_secs: number
    require_plan_approval: boolean
    require_merge_approval: boolean
    default_author: EngineTarget
    default_reviewer?: EngineTarget | null
    competitors: EngineTarget[]
    acceptance_commands: string[]
  }
  path_overlaps: PathOverlapWarning[]
  integration?: IntegrationSummary | null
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
  kind: string
  depends_on: string[]
  owned_paths: string[]
  acceptance_commands: string[]
  status: string
  review_round: number
  max_review_rounds: number
  active_dispatch_id?: string | null
  accepted_dispatch_id?: string | null
  worktree_key?: string | null
  assigned_author: EngineTarget
  assigned_reviewer?: EngineTarget | null
  error?: string | null
}

interface OrchestrationDispatch {
  id: string
  run_id: string
  task_id: string
  role: 'planner' | 'author' | 'reviewer' | 'conflict_resolver'
  attempt: number
  engine: string
  model: string
  reasoning_effort?: string | null
  permission_mode: string
  workbench_thread_id: string
  workbench_run_id?: string | null
  worktree_key: string
  status: string
  diff_digest?: string | null
  diff_stats: DiffStats
  usage: { input_tokens: number; output_tokens: number; total_tokens: number }
  checks: CheckResult[]
  summary?: string | null
  error?: string | null
  started_at: string
  finished_at?: string | null
}

interface ReviewFinding {
  path: string
  line?: number | null
  severity: string
  category: string
  comment: string
  suggestion?: string | null
}

interface ReviewArtifact {
  id: string
  run_id: string
  task_id: string
  target_dispatch_id: string
  reviewer_dispatch_id: string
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
  line: number
  hunk_id?: string | null
  body: string
  resolved: boolean
  created_at: string
}

interface PendingApprovalItem {
  interaction_id: string
  kind: string
  payload: {
    approval_id?: string
    tool?: string
    summary?: string
    risk?: string
  }
  workbench_run_id: string
  dispatch_id: string
  task_id: string
  task_title: string
  engine: string
  model: string
}

interface RunListItem {
  run: OrchestrationRun
  task_counts: { total: number; accepted: number; running: number; failed: number }
  pending_approvals: number
  usage: { total_tokens: number; by_engine: Record<string, number> }
}

interface RunDetail {
  run: OrchestrationRun
  tasks: OrchestrationTask[]
  dispatches: OrchestrationDispatch[]
  reviews: ReviewArtifact[]
  annotations: DiffAnnotation[]
  pending_approvals: PendingApprovalItem[]
  usage: { total_tokens: number; by_engine: Record<string, number> }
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
  file: string
  lineNo: number | null
  kind: 'file' | 'hunk' | 'add' | 'del' | 'ctx'
  text: string
}

function parseUnifiedDiff(raw: string): ParsedDiffLine[] {
  const out: ParsedDiffLine[] = []
  let currentFile = ''
  let newLine = 0
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/)
      currentFile = m ? m[1] : line
      out.push({ file: currentFile, lineNo: null, kind: 'file', text: currentFile })
    } else if (line.startsWith('@@ ')) {
      const m = line.match(/\+(\d+)/)
      newLine = m ? Number(m[1]) : 1
      out.push({ file: currentFile, lineNo: null, kind: 'hunk', text: line })
    } else if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('index ')) {
      continue
    } else if (line.startsWith('+')) {
      out.push({ file: currentFile, lineNo: newLine++, kind: 'add', text: line })
    } else if (line.startsWith('-')) {
      out.push({ file: currentFile, lineNo: null, kind: 'del', text: line })
    } else if (currentFile) {
      out.push({ file: currentFile, lineNo: newLine++, kind: 'ctx', text: line })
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
      return '主控编排'
  }
}

function statusPillClass(status: string): string {
  if (['running', 'planning', 'integrating', 'in_review', 'reworking'].includes(status)) {
    return 'orch-pill orch-pill--running'
  }
  if (['completed', 'accepted', 'ready_to_merge', 'approved'].includes(status)) {
    return 'orch-pill orch-pill--ok'
  }
  if (['awaiting_plan_approval', 'needs_attention', 'needs_revision'].includes(status)) {
    return 'orch-pill orch-pill--warn'
  }
  if (['failed', 'cancelled', 'blocked', 'interrupted'].includes(status)) {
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

function engineBadge(engine: string): { label: string; short: string; cls: string } {
  if (engine === 'antigravity_acp') {
    return { label: 'Antigravity ACP', short: 'ACP', cls: 'orch-pill orch-pill--acp' }
  }
  if (engine === 'codex_native') {
    return { label: 'Codex 原生', short: 'Codex', cls: 'orch-pill orch-pill--codex' }
  }
  return { label: 'Codex API', short: 'Codex', cls: 'orch-pill orch-pill--codex' }
}

function formatClock(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function summarizeWorkerActivity(
  task: OrchestrationTask,
  dispatches: OrchestrationDispatch[],
  reviews: ReviewArtifact[],
): string {
  if (task.error) return task.error
  const latestRev = [...reviews].reverse().find((r) => r.task_id === task.id)
  const latestDisp = [...dispatches]
    .reverse()
    .find((d) => d.task_id === task.id && d.role === 'author')
  if (task.status === 'in_review') {
    return `第 ${Math.max(1, task.review_round)} 轮只读盲审进行中…`
  }
  if (latestRev && latestRev.verdict !== 'approved' && task.status !== 'accepted') {
    return `盲审发现 ${latestRev.findings.length || 1} 处待修订`
  }
  if (latestDisp) {
    if (latestDisp.status === 'running') {
      return latestDisp.summary || `正在独立 Worktree 编写改动…`
    }
    if (latestDisp.diff_stats.files > 0) {
      return `+${latestDisp.diff_stats.additions}/-${latestDisp.diff_stats.deletions} · ${latestDisp.diff_stats.files} 文件`
    }
    if (latestDisp.summary) return latestDisp.summary
  }
  return statusLabel(task.status)
}

function layoutDag(tasks: OrchestrationTask[]) {
  const nodeW = 248
  const nodeH = 128
  const colGap = 58
  const rowGap = 24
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
  const totalHeight = Math.max(220, padY * 2 + maxRows * nodeH + (maxRows - 1) * rowGap)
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
  modelInfo: ModelInfo
  onBackToChat: () => void
}

export function OrchestratorWorkspace({
  projectId,
  projectName,
  modelInfo,
  onBackToChat,
}: OrchestratorWorkspaceProps) {
  const [runs, setRuns] = useState<RunListItem[]>([])
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [composeMode, setComposeMode] = useState(false)
  const [stageView, setStageView] = useState<StageView>('stream')
  const [mobileRailOpen, setMobileRailOpen] = useState(false)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedDispatchId, setSelectedDispatchId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Inline Composer state
  const [createMode, setCreateMode] = useState<OrchestrationMode>('write_review')
  const [createGoal, setCreateGoal] = useState('')
  const [authorModel, setAuthorModel] = useState('')
  const [reviewerModel, setReviewerModel] = useState('')
  const [competeModels, setCompeteModels] = useState<string[]>([])
  const [advOpen, setAdvOpen] = useState(false)
  const [maxConcurrency, setMaxConcurrency] = useState(3)
  const [maxReviewRounds, setMaxReviewRounds] = useState(2)
  const [acceptanceInput, setAcceptanceInput] = useState('')

  // Plan gate drafts
  const [planDrafts, setPlanDrafts] = useState<PlanDraftItem[]>([])

  // Live worker thread transcript
  const [liveMessages, setLiveMessages] = useState<ConversationMessage[]>([])

  // Diff & inline annotations
  const [diffText, setDiffText] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [annotatingLine, setAnnotatingLine] = useState<{ file: string; line: number } | null>(null)
  const [annotationDraft, setAnnotationDraft] = useState('')

  // Bottom Steer / Re-dispatch dock
  const [redispatchModel, setRedispatchModel] = useState('')
  const [redispatchNote, setRedispatchNote] = useState('')

  // Integration & Safe Merge Confirm dialog
  const [integrationDiffText, setIntegrationDiffText] = useState('')
  const [mergeBranch, setMergeBranch] = useState('')
  const [mergeConfirmOpen, setMergeConfirmOpen] = useState(false)

  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  const availableModels = useMemo(() => {
    const list: Array<{ value: string; label: string; engineTag: string }> = []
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
          list.push({ value: val, label: `${m.model} · ${tag}`, engineTag: tag })
        }
      }
    } else if (modelInfo.model) {
      list.push({ value: modelInfo.model, label: modelInfo.model, engineTag: modelInfo.provider })
    }
    return list
  }, [modelInfo])

  useEffect(() => {
    if (!authorModel && availableModels[0]) {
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

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/orchestrations?project_id=${encodeURIComponent(projectId)}`,
        { cache: 'no-store' },
      )
      if (!res.ok) return
      const data = await res.json()
      const items = (data.runs || []) as RunListItem[]
      setRuns(items)
      setSelectedRunId((prev) => {
        if (prev && items.some((i) => i.run.id === prev)) return prev
        return items[0]?.run.id || null
      })
    } catch {
      // Ignore transient network errors
    }
  }, [projectId])

  useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  useEffect(() => {
    if (!selectedRunId) {
      setDetail(null)
      return
    }
    const controller = new AbortController()
    const runStream = async () => {
      try {
        const res = await fetch(
          `/api/orchestrations/${encodeURIComponent(selectedRunId)}/stream`,
          { signal: controller.signal, cache: 'no-store' },
        )
        if (!res.ok || !res.body) return
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const lines = buf.split('\n')
          buf = lines.pop() || ''
          for (const line of lines) {
            if (!line.trim()) continue
            const msg = JSON.parse(line)
            if (msg.kind === 'snapshot' && msg.detail) {
              setDetail(msg.detail as RunDetail)
              void loadRuns()
            }
          }
        }
      } catch {
        // Stream aborted
      }
    }
    void runStream()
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

  // Load real worker thread transcript for Live Stream view
  useEffect(() => {
    const threadId = selectedDispatch?.workbench_thread_id
    if (stageView !== 'stream' || !threadId || composeMode) {
      setLiveMessages([])
      return
    }
    const controller = new AbortController()
    const load = () => {
      fetchThread(threadId, controller.signal)
        .then((td) => {
          if (!controller.signal.aborted) {
            setLiveMessages((td.messages || []).filter((m) => m.role === 'assistant').slice(-6))
          }
        })
        .catch(() => {})
    }
    load()
    const timer =
      selectedDispatch.status === 'running' ? window.setInterval(load, 2800) : null
    return () => {
      controller.abort()
      if (timer !== null) window.clearInterval(timer)
    }
  }, [stageView, selectedDispatch?.workbench_thread_id, selectedDispatch?.status, detail?.run.updated_at, composeMode])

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

  // Global Esc handler for overlays & inline editors
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (mergeConfirmOpen) {
        setMergeConfirmOpen(false)
      } else if (annotatingLine) {
        setAnnotatingLine(null)
      } else if (mobileRailOpen) {
        setMobileRailOpen(false)
      } else if (advOpen) {
        setAdvOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mergeConfirmOpen, annotatingLine, mobileRailOpen, advOpen])

  const submitCreate = async () => {
    if (!createGoal.trim() || busy) return
    setBusy(true)
    setError('')
    setNotice('')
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

  const triggerRedispatch = async (includeAnnotations: boolean) => {
    if (!detail || !selectedTask || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await fetch(
        `/api/orchestrations/${encodeURIComponent(detail.run.id)}/tasks/${encodeURIComponent(selectedTask.id)}/dispatch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            author: redispatchModel ? { model: redispatchModel } : undefined,
            note: redispatchNote.trim() || undefined,
            include_annotations: includeAnnotations,
          }),
        },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '派发修订失败')
      setDetail(data as RunDetail)
      setRedispatchNote('')
      setStageView('stream')
      setNotice('已向当前 Worker 派发定向修订')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '派发修订失败')
    } finally {
      setBusy(false)
    }
  }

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

  const openComposer = () => {
    setComposeMode(true)
    setMobileRailOpen(false)
    setError('')
    setTimeout(() => composerRef.current?.focus(), 0)
  }

  return (
    <div className="orch-shell">
      {mobileRailOpen ? (
        <div className="orch-drawer-backdrop" onClick={() => setMobileRailOpen(false)} />
      ) : null}

      {/* Left Fleet Tree Rail (Run -> Nested Workers) */}
      <aside
        className={`orch-rail${mobileRailOpen ? ' open' : ''}`}
        aria-label="多 Agent 编排与子 Worker 树"
      >
        <div className="orch-rail-head">
          <div className="orch-rail-title">
            <span className="orch-dot orch-dot--accent" />
            <span className="orch-truncate">多 Agent 编排</span>
          </div>
          <button type="button" className="orch-btn orch-btn--sm" onClick={openComposer}>
            <Plus size={13} />
            新建
          </button>
        </div>

        <div className="orch-fleet-scroll">
          {runs.length === 0 ? (
            <div className="orch-fleet-empty">
              暂无编排记录。直接在右侧输入框描述目标即可在独立 Worktree 启动协作。
            </div>
          ) : (
            runs.map((item) => {
              const isSelectedRun = !showingComposer && selectedRunId === item.run.id
              const isRunOverviewActive = isSelectedRun && (stageView === 'overview' || stageView === 'merge')
              const workers = isSelectedRun && detail ? detail.tasks : []
              return (
                <div key={item.run.id} className="orch-fleet-group">
                  <button
                    type="button"
                    className={`orch-run-item${isRunOverviewActive ? ' active' : ''}`}
                    title={item.run.title}
                    onClick={() => {
                      setSelectedRunId(item.run.id)
                      setComposeMode(false)
                      setStageView('overview')
                      setMobileRailOpen(false)
                      setError('')
                      setNotice('')
                    }}
                  >
                    <span className={statusDotClass(item.run.status)} />
                    <div className="orch-run-item-body">
                      <div className="orch-run-title orch-truncate">{item.run.title}</div>
                      <div className="orch-row-meta orch-tabular" style={{ justifyContent: 'space-between' }}>
                        <span>
                          {modeLabel(item.run.mode)} · {item.task_counts.accepted}/{item.task_counts.total}
                        </span>
                        {item.pending_approvals > 0 ? (
                          <span className="orch-pill orch-pill--warn orch-pill--xs">
                            待审 {item.pending_approvals}
                          </span>
                        ) : (
                          <span>{item.usage.total_tokens.toLocaleString()} tok</span>
                        )}
                      </div>
                    </div>
                  </button>

                  {workers.length > 0 ? (
                    <div className="orch-fleet-workers">
                      {workers.map((task) => {
                        const latestAuthor = [...(detail?.dispatches || [])]
                          .reverse()
                          .find((d) => d.task_id === task.id && d.role === 'author')
                        const eb = latestAuthor ? engineBadge(latestAuthor.engine) : null
                        const isWorkerActive =
                          isSelectedRun &&
                          selectedTaskId === task.id &&
                          (stageView === 'stream' || stageView === 'diff')
                        return (
                          <button
                            key={task.id}
                            type="button"
                            className={`orch-worker-row${isWorkerActive ? ' active' : ''}`}
                            title={task.title}
                            onClick={() => {
                              setSelectedTaskId(task.id)
                              setComposeMode(false)
                              if (stageView === 'overview' || stageView === 'merge') {
                                setStageView('stream')
                              }
                              setMobileRailOpen(false)
                            }}
                          >
                            <span className={statusDotClass(task.status)} />
                            <div className="orch-run-item-body">
                              <div className="orch-worker-title-row">
                                <span className="orch-worker-name orch-truncate">{task.title}</span>
                                {eb ? (
                                  <span className={`${eb.cls} orch-pill--xs`}>{eb.short}</span>
                                ) : null}
                              </div>
                              <div className="orch-worker-activity orch-truncate">
                                {summarizeWorkerActivity(
                                  task,
                                  detail?.dispatches || [],
                                  detail?.reviews || [],
                                )}
                              </div>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })
          )}
        </div>

        <div className="orch-rail-foot">
          <span className="orch-truncate" title={projectName}>
            {projectName}
          </span>
          <span className="orch-tabular">Codex · ACP</span>
        </div>
      </aside>

      {/* Main Stage (Inline Composer OR Full-Width Worker Workspace) */}
      <main className="orch-main">
        {showingComposer ? (
          <>
            <header className="orch-main-head">
              <div className="orch-main-title">
                <button
                  type="button"
                  className="orch-btn orch-btn--ghost orch-mobile-menu-btn"
                  aria-label="展开任务树"
                  onClick={() => setMobileRailOpen(true)}
                >
                  <Menu size={16} />
                </button>
                <h3 className="orch-truncate">
                  {detail ? '新建多 Agent 编排' : `多 Agent 编排工作台（${projectName}）`}
                </h3>
              </div>
              <div className="orch-main-actions">
                {detail ? (
                  <button
                    type="button"
                    className="orch-btn orch-btn--ghost"
                    onClick={() => setComposeMode(false)}
                  >
                    返回当前运行
                  </button>
                ) : null}
                <button type="button" className="orch-btn orch-btn--ghost" onClick={onBackToChat}>
                  返回对话
                </button>
              </div>
            </header>

            <div className="orch-main-body">
              <div className="orch-composer-stage">
                <div className="orch-composer-hero">
                  <h2>把复杂任务交给独立 Worktree 中的多 Agent 协作</h2>
                  <p>所有修改都在隔离沙箱中完成并预演合并；在你点击确认前，主工作区保持零写入。</p>
                </div>

                {error ? (
                  <div className="orch-callout orch-callout--err" style={{ margin: 0 }}>
                    {error}
                  </div>
                ) : null}

                <div className="orch-mode-grid" role="radiogroup" aria-label="选择协作模式">
                  {(
                    [
                      {
                        id: 'write_review',
                        title: '双引擎写审',
                        desc: 'A 独立写代码，B 干净上下文只读盲审并自动打回修订',
                      },
                      {
                        id: 'dag_parallel',
                        title: '并行拆单',
                        desc: '先拆子任务并确认路径隔离，多 Worktree 同时推进',
                      },
                      {
                        id: 'compete',
                        title: '多模型竞跑',
                        desc: '同题派给多个模型各自实现，跑同一测试后择优合入',
                      },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`orch-mode-card${createMode === m.id ? ' active' : ''}`}
                      onClick={() => setCreateMode(m.id)}
                    >
                      <strong>{m.title}</strong>
                      <small>{m.desc}</small>
                    </button>
                  ))}
                </div>

                <div className="orch-composer-box">
                  <textarea
                    ref={composerRef}
                    className="orch-composer-textarea"
                    value={createGoal}
                    onChange={(e) => setCreateGoal(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault()
                        void submitCreate()
                      }
                    }}
                    placeholder="直接描述你要实现的功能、边界条件或验收标准…（Cmd/Ctrl + Enter 启动）"
                  />

                  <div className="orch-composer-toolbar">
                    <div className="orch-composer-pickers">
                      {createMode === 'compete' ? (
                        availableModels.map((m) => {
                          const checked = competeModels.includes(m.value)
                          return (
                            <button
                              key={m.value}
                              type="button"
                              className={`orch-compete-chip${checked ? ' active' : ''}`}
                              onClick={() =>
                                setCompeteModels((prev) =>
                                  checked
                                    ? prev.filter((x) => x !== m.value)
                                    : [...prev, m.value],
                                )
                              }
                            >
                              {checked ? <Check size={12} /> : <Plus size={12} />}
                              {m.label}
                            </button>
                          )
                        })
                      ) : (
                        <>
                          <label className="orch-inline-select">
                            <span>主写</span>
                            <select
                              value={authorModel}
                              onChange={(e) => setAuthorModel(e.target.value)}
                            >
                              <option value="">默认模型</option>
                              {availableModels.map((m) => (
                                <option key={m.value} value={m.value}>
                                  {m.label}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="orch-inline-select">
                            <span>盲审</span>
                            <select
                              value={reviewerModel}
                              onChange={(e) => setReviewerModel(e.target.value)}
                            >
                              <option value="">不开启盲审</option>
                              {availableModels.map((m) => (
                                <option key={m.value} value={m.value}>
                                  {m.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        </>
                      )}
                    </div>

                    <div className="orch-main-actions">
                      <button
                        type="button"
                        className="orch-btn orch-btn--ghost orch-btn--sm"
                        onClick={() => setAdvOpen((v) => !v)}
                      >
                        高级护栏
                        {advOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      </button>
                      <button
                        type="button"
                        className="orch-btn orch-btn--primary"
                        disabled={busy || !createGoal.trim()}
                        onClick={() => void submitCreate()}
                      >
                        <Play size={12} />
                        {createMode === 'dag_parallel' ? '生成拆单计划' : '开始编排'}
                      </button>
                    </div>
                  </div>
                </div>

                {advOpen ? (
                  <div className="orch-adv-panel">
                    {createMode === 'dag_parallel' ? (
                      <label className="orch-field">
                        最大并行 Worktree 数（1–6）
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
                      <label className="orch-field">
                        最大盲审打回轮次（防烧额度）
                        <input
                          type="number"
                          min={0}
                          max={5}
                          value={maxReviewRounds}
                          onChange={(e) => setMaxReviewRounds(Number(e.target.value) || 2)}
                        />
                      </label>
                    ) : null}
                    <label className="orch-field orch-field--full">
                      自动验收命令（可选，每行一条）
                      <textarea
                        value={acceptanceInput}
                        onChange={(e) => setAcceptanceInput(e.target.value)}
                        placeholder="cargo test -p codex-workbench"
                      />
                    </label>
                  </div>
                ) : null}

                <div className="orch-composer-hints">
                  <div className="orch-quick-prompts">
                    <span>试试示例：</span>
                    <button
                      type="button"
                      className="orch-quick-chip"
                      onClick={() => {
                        setCreateGoal('补全关键边界单测并修复并发状态竞态，不要改动无关模块接口')
                        composerRef.current?.focus()
                      }}
                    >
                      补齐边界单测与并发修复
                    </button>
                    <button
                      type="button"
                      className="orch-quick-chip"
                      onClick={() => {
                        setCreateMode('dag_parallel')
                        setCreateGoal('按后端接口、状态管理与前端交互拆分为互不重叠的子任务并行实现')
                        composerRef.current?.focus()
                      }}
                    >
                      前后端并行拆单实现
                    </button>
                  </div>
                  <span>默认护栏：自动隔离 · 合入前人工确认</span>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            {/* Active Workspace Header */}
            <header className="orch-main-head">
              <div className="orch-main-title">
                <button
                  type="button"
                  className="orch-btn orch-btn--ghost orch-mobile-menu-btn"
                  aria-label="展开任务树"
                  onClick={() => setMobileRailOpen(true)}
                >
                  <Menu size={16} />
                </button>
                <h3
                  className="orch-truncate"
                  title={
                    stageView === 'overview' || stageView === 'merge'
                      ? detail.run.title
                      : selectedTask?.title || detail.run.title
                  }
                >
                  {stageView === 'overview' || stageView === 'merge'
                    ? detail.run.title
                    : selectedTask?.title || detail.run.title}
                </h3>
                <span
                  className={statusPillClass(
                    stageView === 'overview' || stageView === 'merge'
                      ? detail.run.status
                      : selectedTask?.status || detail.run.status,
                  )}
                >
                  {statusLabel(
                    stageView === 'overview' || stageView === 'merge'
                      ? detail.run.status
                      : selectedTask?.status || detail.run.status,
                  )}
                </span>
              </div>

              <div className="orch-main-actions">
                <span className="orch-telemetry orch-tabular">
                  <span>{detail.usage.total_tokens.toLocaleString()} tok</span>
                </span>
                {['running', 'planning', 'integrating'].includes(detail.run.status) ? (
                  <button
                    type="button"
                    className="orch-btn orch-btn--danger orch-btn--sm"
                    disabled={busy}
                    onClick={() => void cancelCurrentRun()}
                  >
                    <Square size={11} />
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
                <button
                  type="button"
                  className="orch-btn orch-btn--ghost orch-btn--sm"
                  onClick={onBackToChat}
                >
                  返回对话
                </button>
              </div>
            </header>

            {/* Full-Width 4-View Switcher Subbar */}
            <div className="orch-subbar">
              <div className="orch-seg-tabs" role="tablist" aria-label="工作区视图">
                {(
                  [
                    ['stream', '实时进展', taskDispatches.length + taskReviews.length],
                    ['diff', '代码 Diff', unresolvedTaskAnnotations.length],
                    ['overview', '编排总览', detail.tasks.length],
                    ['merge', '合入预演', 0],
                  ] as const
                ).map(([id, label, count]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={stageView === id}
                    className={`orch-seg-tab${stageView === id ? ' active' : ''}`}
                    onClick={() => setStageView(id)}
                  >
                    <span>{label}</span>
                    {count > 0 ? <span className="orch-seg-count orch-tabular">{count}</span> : null}
                  </button>
                ))}
              </div>

              <div className="orch-worktree-meta">
                {selectedTask?.worktree_key ? <code>{selectedTask.worktree_key}</code> : null}
                {selectedDispatch ? (
                  <span className="orch-tabular">
                    +{selectedDispatch.diff_stats.additions}/-{selectedDispatch.diff_stats.deletions}
                  </span>
                ) : (
                  <span className="orch-tabular">base {detail.run.base_sha.slice(0, 8)}</span>
                )}
              </div>
            </div>

            {/* Unified Floating Approval Strip */}
            {detail.pending_approvals.length > 0 ? (
              <section className="orch-callout orch-callout--warn" aria-label="等待执行确认">
                {detail.pending_approvals.map((item) => {
                  const aid = item.payload.approval_id || item.interaction_id
                  const eb = engineBadge(item.engine)
                  return (
                    <div key={item.interaction_id} className="orch-approval-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="orch-row-meta">
                          <span className="orch-pill orch-pill--warn">
                            <ShieldAlert size={12} />
                            等待执行确认
                          </span>
                          <strong style={{ color: 'var(--text)' }}>{item.task_title}</strong>
                          <span className={eb.cls}>{item.model}</span>
                        </div>
                        <div className="orch-approval-cmd">
                          {item.payload.summary || item.payload.tool || item.kind}
                        </div>
                      </div>
                      <div className="orch-main-actions">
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

            {/* Inline Contextual Error Banner */}
            {error || detail.run.error ? (
              <div className="orch-callout orch-callout--err">
                <div className="orch-approval-row">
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

            {/* Main Canvas Scroll Body */}
            <div className="orch-main-body">
              {detail.run.path_overlaps.length > 0 ? (
                <div className="orch-callout orch-callout--warn" style={{ margin: 0 }}>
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

              {/* VIEW 1: LIVE STREAM */}
              {stageView === 'stream' ? (
                <div className="orch-stream-wrap">
                  {taskDispatches.length === 0 && taskReviews.length === 0 ? (
                    <div className="orch-stream-card">
                      <div className="orch-stream-who">
                        <span className="orch-dot orch-dot--running" style={{ marginTop: 0 }} />
                        <span>等待 Worker 启动执行…</span>
                      </div>
                      <p className="orch-stream-text" style={{ color: 'var(--orch-ink-soft)' }}>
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
                        <div className="orch-stream-head">
                          <div className="orch-stream-who">
                            <span>
                              {d.role === 'reviewer'
                                ? `盲审 · ${d.model}`
                                : `Author #${d.attempt} · ${d.model}`}
                            </span>
                            <span className={eb.cls}>{eb.label}</span>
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

                  {/* Live Worker Thread Transcript Messages */}
                  {liveMessages.map((msg) => (
                    <article key={String(msg.id)} className="orch-stream-card orch-stream-card--live">
                      <div className="orch-stream-head">
                        <div className="orch-stream-who">
                          <span>Worker 实时输出 · {selectedDispatch?.model || 'Agent'}</span>
                          <span className="orch-pill orch-pill--running orch-pill--xs">线程日志</span>
                        </div>
                        <span className="orch-row-meta orch-tabular">
                          {formatClock(msg.created_at)}
                        </span>
                      </div>
                      <p className="orch-stream-text">{msg.content}</p>
                    </article>
                  ))}

                  {/* Blind Review Verdict Cards */}
                  {taskReviews.map((rev) => (
                    <article key={rev.id} className="orch-stream-card orch-stream-card--review">
                      <div className="orch-stream-head">
                        <div className="orch-stream-who">
                          <span>第 {rev.round} 轮只读盲审</span>
                          <span className={statusPillClass(rev.verdict)}>{statusLabel(rev.verdict)}</span>
                        </div>
                        <span className="orch-row-meta orch-tabular">
                          {formatClock(rev.created_at)}
                        </span>
                      </div>
                      <p className="orch-stream-text">{rev.summary}</p>
                      {rev.findings.length > 0 ? (
                        <div className="orch-finding-list">
                          {rev.findings.map((f, idx) => (
                            <div key={idx} className="orch-finding-item">
                              <div className="orch-approval-row">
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
                              <div>{f.comment}</div>
                              {f.suggestion ? (
                                <div style={{ color: 'var(--orch-ink-soft)' }}>建议：{f.suggestion}</div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  ))}
                </div>
              ) : stageView === 'diff' ? (
                /* VIEW 2: FIRST-CLASS FULL-WIDTH DIFF ANNOTATOR */
                <>
                  <div className="orch-diff-toolbar">
                    <div className="orch-row-meta">
                      <span>点击任意代码行左侧「+」直接留行级批注，打包发回当前 Agent 定向修改</span>
                      {taskDispatches.length > 1 ? (
                        <label className="orch-inline-select" style={{ minHeight: 28 }}>
                          <span>版本</span>
                          <select
                            value={selectedDispatchId || ''}
                            onChange={(e) => setSelectedDispatchId(e.target.value)}
                          >
                            {taskDispatches.map((d) => (
                              <option key={d.id} value={d.id}>
                                #{d.attempt} · {d.model} (+{d.diff_stats.additions}/-{d.diff_stats.deletions})
                              </option>
                            ))}
                          </select>
                        </label>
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
                        携带 {unresolvedTaskAnnotations.length} 条批注退回修改
                      </button>
                    ) : (
                      <span className="orch-pill orch-pill--ok">无未处理批注</span>
                    )}
                  </div>

                  {diffLoading ? (
                    <div className="orch-card" style={{ color: 'var(--orch-ink-soft)' }}>
                      正在从独立 Worktree 索引读取代码 Diff…
                    </div>
                  ) : parsedDiff.length === 0 ? (
                    <div className="orch-card" style={{ color: 'var(--orch-ink-soft)' }}>
                      当前 Dispatch 尚未产生文件改动。
                    </div>
                  ) : (
                    <section className="orch-diff-surface">
                      <div className="orch-diff-code">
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
                                <span style={{ flex: 1 }}>{row.text}</span>
                              </div>
                              {lineAnns.map((ann) => (
                                <div key={ann.id} className="orch-inline-note">
                                  <div className="orch-approval-row">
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
                                  <div className="orch-approval-row">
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
                      </div>
                    </section>
                  )}
                </>
              ) : stageView === 'overview' ? (
                /* VIEW 3: RUN OVERVIEW (Plan Gate / Compete Matrix / 3-Stage / SVG DAG) */
                detail.run.status === 'awaiting_plan_approval' ? (
                  <section className="orch-card">
                    <div className="orch-approval-row">
                      <div>
                        <strong style={{ fontSize: 15 }}>并行拆单计划确认</strong>
                        <div className="orch-row-meta" style={{ marginTop: 3 }}>
                          批准前可调整子任务规格、负责路径（owned_paths）、依赖顺序与模型分工。
                        </div>
                      </div>
                      <div className="orch-main-actions">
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
                                  prev.map((x, i) =>
                                    i === idx ? { ...x, title: e.target.value } : x,
                                  ),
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
                  <section style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 960 }}>
                    <div>
                      <strong style={{ fontSize: 15, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Trophy size={15} />
                        多模型竞跑对比矩阵
                      </strong>
                      <div className="orch-row-meta" style={{ marginTop: 3 }}>
                        点击卡片查看该候选 Diff 与行级批注，确认后点击「选定此方案」进入合入预演。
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
                                <div className="orch-approval-row">
                                  <span className={eb.cls}>{eb.label}</span>
                                  <span className={statusPillClass(d.status)}>
                                    {statusLabel(d.status)}
                                  </span>
                                </div>
                                <strong style={{ fontSize: 15 }}>{d.model}</strong>
                                <p className="orch-task-spec">{d.summary || d.error || '正在独立 Worktree 执行…'}</p>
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
                      <section className="orch-card" style={{ maxWidth: 920 }}>
                        <div className="orch-approval-row">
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
                            <strong>{latestAuthor?.model || t.assigned_author?.model || '默认模型'}</strong>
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
                            <strong>{t.assigned_reviewer?.model || '未启用'}</strong>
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
                  /* Interactive SVG DAG Canvas */
                  <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <div className="orch-approval-row">
                      <div>
                        <strong style={{ fontSize: 15 }}>并行拆单拓扑图（DAG）</strong>
                        <div className="orch-row-meta" style={{ marginTop: 2 }}>
                          点击任意节点直接进入该 Worker 的实时进展与行级 Diff。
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
                              <div className="orch-approval-row">
                                <span className={statusPillClass(task.status)}>
                                  {statusLabel(task.status)}
                                </span>
                                {eb ? (
                                  <span className={eb.cls}>{latestAuthor?.model}</span>
                                ) : (
                                  <span className="orch-pill orch-pill--xs">
                                    {task.assigned_author?.model || '默认模型'}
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
                )
              ) : (
                /* VIEW 4: INTEGRATION & SAFE MERGE */
                <>
                  <section className="orch-card" style={{ maxWidth: 860 }}>
                    <div className="orch-approval-row">
                      <div>
                        <strong style={{ fontSize: 15 }}>Integration 沙箱合入预演</strong>
                        <div className="orch-row-meta" style={{ marginTop: 3 }}>
                          所有子任务在独立 Integration Worktree 演练三方合并；主工作区在确认前保持洁净未写入。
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
                          <div className="orch-callout orch-callout--err" style={{ margin: 0 }}>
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

                        <div className="orch-main-actions">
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
                            className="orch-btn"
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
                      <div className="orch-diff-code">
                        {parseUnifiedDiff(integrationDiffText).map((row, idx) =>
                          row.kind === 'file' ? (
                            <div key={idx} className="orch-diff-file">
                              {row.text}
                            </div>
                          ) : (
                            <div key={idx} className={`orch-diff-line ${row.kind}`}>
                              <span className="orch-diff-ln orch-tabular">{row.lineNo ?? ''}</span>
                              <span style={{ flex: 1 }}>{row.text}</span>
                            </div>
                          ),
                        )}
                      </div>
                    </section>
                  ) : null}
                </>
              )}
            </div>

            {/* Sticky Bottom Steer / Follow-up Revision Dock (In Stream View) */}
            {stageView === 'stream' && selectedTask ? (
              <div className="orch-steer-dock">
                <form
                  className="orch-steer-form"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void triggerRedispatch(true)
                  }}
                >
                  <input
                    className="orch-steer-input"
                    value={redispatchNote}
                    onChange={(e) => setRedispatchNote(e.target.value)}
                    placeholder={
                      unresolvedTaskAnnotations.length > 0
                        ? `输入补充要求，或直接发送修订（将附带 ${unresolvedTaskAnnotations.length} 条行级批注）…`
                        : '直接给当前 Worker 发补充要求，或切换模型发起新一轮修订…'
                    }
                  />
                  <label className="orch-inline-select" style={{ minHeight: 30 }}>
                    <select
                      aria-label="切换重派模型"
                      value={redispatchModel}
                      onChange={(e) => setRedispatchModel(e.target.value)}
                    >
                      <option value="">沿用 {selectedTask.assigned_author?.model || '当前模型'}</option>
                      {availableModels.map((m) => (
                        <option key={m.value} value={m.value}>
                          换 {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="submit"
                    className="orch-btn orch-btn--primary orch-btn--sm"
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

            <footer className="orch-main-foot">
              <div className="orch-row-meta">
                <span>隔离策略：独立 Git Worktree</span>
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
      </main>

      {/* Safe Merge Confirmation Dialog */}
      {mergeConfirmOpen ? (
        <div
          className="orch-confirm-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMergeConfirmOpen(false)
          }}
        >
          <div
            className="orch-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="orchMergeConfirmTitle"
          >
            <div className="orch-approval-row">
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
            <p style={{ margin: 0, fontSize: 13, color: 'var(--orch-ink-soft)', lineHeight: 1.55 }}>
              将把 Integration Worktree 中已通过摘要校验的零冲突改动写入当前主工作区。你也可以改选导出到独立 Git 分支再手动合并。
            </p>
            <div className="orch-main-actions" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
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
