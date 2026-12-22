import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  GitBranch,
  GitMerge,
  GitPullRequestDraft,
  Layers,
  MessageSquarePlus,
  PanelRightOpen,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Square,
  Trash2,
  Trophy,
  X,
} from 'lucide-react'
import { resolveToolApproval } from '../lib/stream'
import type { ModelInfo } from '../types'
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
      return '写+异构审'
    case 'dag_parallel':
      return 'DAG并行'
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
  if (['running', 'planning', 'integrating', 'in_review', 'reworking'].includes(status)) {
    return 'orch-dot orch-dot--running'
  }
  if (['completed', 'accepted', 'ready_to_merge'].includes(status)) {
    return 'orch-dot orch-dot--ok'
  }
  if (['awaiting_plan_approval', 'needs_attention'].includes(status)) {
    return 'orch-dot orch-dot--warn'
  }
  if (['failed', 'cancelled', 'interrupted'].includes(status)) {
    return 'orch-dot orch-dot--err'
  }
  return 'orch-dot'
}

function statusLabel(status: string): string {
  const map: Record<string, string> = {
    planning: '规划中',
    awaiting_plan_approval: '待审计划',
    running: '执行中',
    integrating: '集成预演',
    ready_to_merge: '待合入',
    completed: '已完成',
    needs_attention: '需人工介入',
    cancelled: '已取消',
    pending: '待解锁',
    ready: '就绪',
    in_review: '异构盲审中',
    reworking: '修订中',
    accepted: '已验收',
    failed: '失败',
    interrupted: '已中断',
  }
  return map[status] || status
}

function engineBadge(engine: string): { label: string; cls: string } {
  if (engine === 'antigravity_acp') {
    return { label: 'Antigravity ACP', cls: 'orch-pill orch-pill--acp' }
  }
  if (engine === 'codex_native') {
    return { label: 'Codex 原生', cls: 'orch-pill orch-pill--codex' }
  }
  return { label: 'Codex API', cls: 'orch-pill orch-pill--codex' }
}

/** Compute clean layered SVG coordinates for a Task DAG. */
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
  const [createOpen, setCreateOpen] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [selectedDispatchId, setSelectedDispatchId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'dispatches' | 'diff' | 'reviews' | 'integrate'>(
    'dispatches',
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // New Run modal state
  const [createMode, setCreateMode] = useState<OrchestrationMode>('write_review')
  const [createTitle, setCreateTitle] = useState('')
  const [createGoal, setCreateGoal] = useState('')
  const [authorModel, setAuthorModel] = useState('')
  const [reviewerModel, setReviewerModel] = useState('')
  const [competeModels, setCompeteModels] = useState<string[]>([])
  const [maxConcurrency, setMaxConcurrency] = useState(3)
  const [maxReviewRounds, setMaxReviewRounds] = useState(2)
  const [acceptanceInput, setAcceptanceInput] = useState('')

  // Plan gate drafts
  const [planDrafts, setPlanDrafts] = useState<PlanDraftItem[]>([])

  // Diff & inline annotations
  const [diffText, setDiffText] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [annotatingLine, setAnnotatingLine] = useState<{ file: string; line: number } | null>(null)
  const [annotationDraft, setAnnotationDraft] = useState('')

  // Re-dispatch controls
  const [redispatchModel, setRedispatchModel] = useState('')
  const [redispatchNote, setRedispatchNote] = useState('')

  // Merge controls
  const [integrationDiffText, setIntegrationDiffText] = useState('')
  const [mergeBranch, setMergeBranch] = useState('')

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
  }, [availableModels, authorModel, reviewerModel])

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
      // Ignore transient errors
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

  useEffect(() => {
    if (!detail || detail.run.status !== 'awaiting_plan_approval') return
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

  useEffect(() => {
    if (inspectorTab !== 'diff' || !detail || !selectedDispatchId) return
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
  }, [inspectorTab, detail?.run.id, selectedDispatchId])

  useEffect(() => {
    if (inspectorTab !== 'integrate' || !detail?.run.integration) return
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
  }, [inspectorTab, detail?.run.id, detail?.run.integration?.digest])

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
          title: createTitle.trim() || undefined,
          goal: createGoal.trim(),
          mode: createMode,
          policy: {
            max_concurrency: maxConcurrency,
            max_review_rounds: maxReviewRounds,
            require_plan_approval: createMode === 'dag_parallel',
            require_merge_approval: true,
            default_author: authorModel ? { model: authorModel } : {},
            default_reviewer: reviewerModel ? { model: reviewerModel } : null,
            competitors,
            acceptance_commands,
          },
        }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || '创建编排任务失败')
      setDetail(data as RunDetail)
      setSelectedRunId(data.run.id)
      setCreateOpen(false)
      setCreateTitle('')
      setCreateGoal('')
      setNotice('已启动新的多 Agent 编排任务')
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
      setNotice(approveAfter ? '计划已批准，DAG 调度器开始执行' : 'DAG 计划修改已保存')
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
      if (!res.ok) throw new Error(data.detail || '重新派发失败')
      setDetail(data as RunDetail)
      setRedispatchNote('')
      setNotice('已派发新一轮定向修订 Dispatch')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '重新派发失败')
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
      setInspectorOpen(true)
      setInspectorTab('integrate')
      setNotice('已选定胜出方案并完成 Integration Worktree 预演')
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
      setInspectorOpen(true)
      setInspectorTab('integrate')
      setNotice('集成预演完成，可导出本地分支或合入主工作区')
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
      setNotice(approved ? '已放行权限请求' : '已拒绝权限请求')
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

  const openInspector = (tab?: 'dispatches' | 'diff' | 'reviews' | 'integrate') => {
    if (tab) setInspectorTab(tab)
    setInspectorOpen(true)
  }

  return (
    <div className="orch-shell">
      {/* Left Quiet Run Rail */}
      <aside className="orch-rail" aria-label="多 Agent 编排列表">
        <div className="orch-rail-head">
          <div className="orch-rail-title">
            <span className="orch-dot orch-dot--accent" />
            <span>多 Agent 编排</span>
          </div>
          <button
            type="button"
            className="orch-btn orch-btn--primary"
            onClick={() => {
              setCreateOpen(true)
              setError('')
            }}
          >
            <Plus size={13} />
            新建
          </button>
        </div>

        <div className="orch-run-list">
          {runs.length === 0 ? (
            <div className="orch-row-meta" style={{ padding: '16px 8px', lineHeight: 1.6 }}>
              暂无编排记录。点击上方「新建」创建 Codex + Antigravity 异构盲审、DAG 并行拆单或多模型竞跑。
            </div>
          ) : (
            runs.map((item) => (
              <button
                key={item.run.id}
                type="button"
                className={`orch-run-item${selectedRunId === item.run.id ? ' active' : ''}`}
                onClick={() => {
                  setSelectedRunId(item.run.id)
                  setError('')
                  setNotice('')
                }}
              >
                <span className={statusDotClass(item.run.status)} style={{ marginTop: 5 }} />
                <div className="orch-run-item-body">
                  <div className="orch-run-title">{item.run.title}</div>
                  <div className="orch-row-meta" style={{ justifyContent: 'space-between' }}>
                    <span>
                      {modeLabel(item.run.mode)} · {item.task_counts.accepted}/{item.task_counts.total}
                    </span>
                    {item.pending_approvals > 0 ? (
                      <span className="orch-pill orch-pill--warn">
                        审批 {item.pending_approvals}
                      </span>
                    ) : (
                      <span>{item.usage.total_tokens.toLocaleString()} tok</span>
                    )}
                  </div>
                </div>
              </button>
            ))
          )}
        </div>

        <div className="orch-rail-foot">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span className="orch-dot orch-dot--ok" />
            Codex + Antigravity ACP
          </span>
          <span>{projectName}</span>
        </div>
      </aside>

      {/* Center Stage */}
      <main className="orch-main">
        {!detail ? (
          <>
            <header className="orch-main-head">
              <div className="orch-main-title">
                <h3>多 Agent 编排中心（{projectName}）</h3>
              </div>
              <div className="orch-main-actions">
                <button type="button" className="orch-btn orch-btn--ghost" onClick={onBackToChat}>
                  返回对话
                </button>
              </div>
            </header>
            <div className="orch-empty-state">
              <Layers size={28} strokeWidth={1.5} />
              <h3>让多个结构化引擎在独立 Worktree 协作</h3>
              <p>
                支持 <strong>Codex 写 + Antigravity 盲审</strong>、<strong>DAG 路径隔离并行拆单</strong> 与{' '}
                <strong>Best-of-N 多模型竞跑</strong>。所有改动在独立 Integration Worktree 演练验证，主工作区在你确认前零写入。
              </p>
              <button
                type="button"
                className="orch-btn orch-btn--primary"
                onClick={() => setCreateOpen(true)}
              >
                <Plus size={14} />
                新建多 Agent 编排
              </button>
            </div>
          </>
        ) : (
          <>
            <header className="orch-main-head">
              <div className="orch-main-title">
                <h3>{detail.run.title}</h3>
                <span className={statusPillClass(detail.run.status)}>
                  {statusLabel(detail.run.status)}
                </span>
                <span className="orch-pill">{modeLabel(detail.run.mode)}</span>
              </div>

              <div className="orch-main-actions">
                <span className="orch-telemetry">
                  <span>base {detail.run.base_sha.slice(0, 8)}</span>
                  <span>·</span>
                  <span>{detail.usage.total_tokens.toLocaleString()} tok</span>
                </span>
                {['running', 'planning', 'integrating'].includes(detail.run.status) ? (
                  <button
                    type="button"
                    className="orch-btn orch-btn--danger"
                    disabled={busy}
                    onClick={() => void cancelCurrentRun()}
                  >
                    <Square size={11} />
                    中止
                  </button>
                ) : null}
                <button
                  type="button"
                  className="orch-btn orch-btn--primary"
                  disabled={busy}
                  onClick={() => void triggerIntegrate()}
                >
                  <GitMerge size={13} />
                  集成与合入
                </button>
                {!inspectorOpen ? (
                  <button
                    type="button"
                    className="orch-btn"
                    onClick={() => openInspector()}
                    title="展开右侧检查器"
                  >
                    <PanelRightOpen size={13} />
                    详情
                  </button>
                ) : null}
                <button type="button" className="orch-btn orch-btn--ghost" onClick={onBackToChat}>
                  返回对话
                </button>
              </div>
            </header>

            {/* Calm Floating Unified Approval Strip */}
            {detail.pending_approvals.length > 0 ? (
              <section className="orch-approval-strip" aria-label="统一审批中心">
                {detail.pending_approvals.map((item) => {
                  const aid = item.payload.approval_id || item.interaction_id
                  const eb = engineBadge(item.engine)
                  return (
                    <div key={item.interaction_id} className="orch-approval-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="orch-row-meta">
                          <ShieldAlert size={13} />
                          <strong style={{ color: 'var(--text)' }}>{item.task_title}</strong>
                          <span className={eb.cls}>{eb.label}</span>
                          <span>{item.model}</span>
                        </div>
                        <div className="orch-approval-cmd">
                          {item.payload.summary || item.payload.tool || item.kind}
                        </div>
                      </div>
                      <div className="orch-main-actions">
                        <button
                          type="button"
                          className="orch-btn orch-btn--primary"
                          disabled={busy}
                          onClick={() => void handleApproval(aid, true, 'once')}
                        >
                          允许本次
                        </button>
                        <button
                          type="button"
                          className="orch-btn"
                          disabled={busy}
                          onClick={() => void handleApproval(aid, true, 'run')}
                        >
                          本轮放行
                        </button>
                        <button
                          type="button"
                          className="orch-btn orch-btn--danger"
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

            <div className="orch-main-body">
              {error ? <div className="orch-error-banner">{error}</div> : null}
              {detail.run.error ? <div className="orch-error-banner">{detail.run.error}</div> : null}

              {detail.run.path_overlaps.length > 0 ? (
                <div className="orch-approval-strip" style={{ margin: 0 }}>
                  <div className="orch-row-meta">
                    <AlertTriangle size={13} />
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

              {/* Plan Approval Gate */}
              {detail.run.status === 'awaiting_plan_approval' ? (
                <section className="orch-card">
                  <div className="orch-approval-row">
                    <div>
                      <strong style={{ fontSize: 14 }}>DAG 计划确认闸门</strong>
                      <div className="orch-row-meta" style={{ marginTop: 3 }}>
                        批准前可编辑每个任务的规格、owned_paths、前置依赖与跨引擎模型分配。
                      </div>
                    </div>
                    <div className="orch-main-actions">
                      <button
                        type="button"
                        className="orch-btn"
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
                        添加任务
                      </button>
                      <button
                        type="button"
                        className="orch-btn"
                        disabled={busy}
                        onClick={() => void savePlanAndStart(false)}
                      >
                        保存修改
                      </button>
                      <button
                        type="button"
                        className="orch-btn orch-btn--primary"
                        disabled={busy}
                        onClick={() => void savePlanAndStart(true)}
                      >
                        <Play size={12} />
                        批准并启动
                      </button>
                    </div>
                  </div>

                  {planDrafts.map((draft, idx) => (
                    <div key={idx} className="orch-card orch-card--subtle">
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
                          style={{ minHeight: 56 }}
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
                          owned_paths（逗号分隔）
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
                          Author 模型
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
                          Reviewer 模型（只读盲审）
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
                            <option value="">不启用盲审</option>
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
                            className="orch-btn orch-btn--danger"
                            onClick={() =>
                              setPlanDrafts((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            <Trash2 size={12} />
                            移除任务
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </section>
              ) : detail.run.mode === 'compete' && selectedTask ? (
                /* Best-of-N Competition Matrix */
                <section className="orch-card">
                  <div className="orch-approval-row">
                    <div>
                      <strong style={{ fontSize: 14, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Trophy size={14} />
                        Best-of-N 候选对比矩阵
                      </strong>
                      <div className="orch-row-meta" style={{ marginTop: 3 }}>
                        点击卡片查看该候选 Diff 与批注，确认后点击「选定此方案」进入集成预演。
                      </div>
                    </div>
                  </div>
                  <div className="orch-compete-grid">
                    {taskDispatches
                      .filter((d) => d.role === 'author')
                      .map((d) => {
                        const eb = engineBadge(d.engine)
                        const isWinner = selectedTask.accepted_dispatch_id === d.id
                        return (
                          <div
                            key={d.id}
                            className={`orch-candidate-card${isWinner ? ' winner' : selectedDispatchId === d.id ? ' selected' : ''}`}
                            onClick={() => {
                              setSelectedDispatchId(d.id)
                              openInspector('diff')
                            }}
                          >
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                              <div className="orch-approval-row">
                                <span className={eb.cls}>{eb.label}</span>
                                <span className={statusPillClass(d.status)}>
                                  {statusLabel(d.status)}
                                </span>
                              </div>
                              <strong style={{ fontSize: 14 }}>{d.model}</strong>
                              <p className="orch-task-spec">{d.summary || d.error || '正在执行…'}</p>
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                              <div className="orch-stat-grid">
                                <div>
                                  <div className="orch-row-meta">变更</div>
                                  <div>
                                    +{d.diff_stats.additions}/-{d.diff_stats.deletions}
                                  </div>
                                </div>
                                <div>
                                  <div className="orch-row-meta">文件</div>
                                  <div>{d.diff_stats.files}</div>
                                </div>
                                <div>
                                  <div className="orch-row-meta">用量</div>
                                  <div>{d.usage.total_tokens.toLocaleString()}</div>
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
                                <CheckCircle2 size={12} />
                                {isWinner ? '已选定胜出' : '选定此方案'}
                              </button>
                            </div>
                          </div>
                        )
                      })}
                  </div>
                </section>
              ) : detail.run.mode === 'write_review' && detail.tasks[0] ? (
                /* Write + Blind Review 3-Stage Pipeline */
                (() => {
                  const t = detail.tasks[0]
                  const latestAuthor = [...detail.dispatches]
                    .reverse()
                    .find((d) => d.task_id === t.id && d.role === 'author')
                  const latestRev = [...detail.reviews].reverse().find((r) => r.task_id === t.id)
                  return (
                    <section className="orch-card">
                      <div className="orch-approval-row">
                        <div>
                          <div className="orch-row-meta">双引擎闭环流水线</div>
                          <strong style={{ fontSize: 14.5 }}>{t.title}</strong>
                        </div>
                        <span className={statusPillClass(t.status)}>{statusLabel(t.status)}</span>
                      </div>
                      <div className="orch-pipeline-grid">
                        <div
                          className="orch-stage-box"
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            setSelectedTaskId(t.id)
                            openInspector('diff')
                          }}
                        >
                          <span className="orch-row-meta">1. Author 实现</span>
                          <strong>{latestAuthor?.model || t.assigned_author?.model || '默认模型'}</strong>
                          <span className="orch-row-meta">
                            {latestAuthor
                              ? `+${latestAuthor.diff_stats.additions}/-${latestAuthor.diff_stats.deletions} · ${latestAuthor.diff_stats.files} 文件`
                              : '等待执行'}
                          </span>
                        </div>
                        <div
                          className="orch-stage-box"
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            setSelectedTaskId(t.id)
                            openInspector('reviews')
                          }}
                        >
                          <span className="orch-row-meta">2. Blind Reviewer（只读）</span>
                          <strong>{t.assigned_reviewer?.model || '未启用'}</strong>
                          <span className="orch-row-meta">
                            {latestRev
                              ? `R${t.review_round}/${t.max_review_rounds} · ${latestRev.verdict}`
                              : t.assigned_reviewer
                                ? `R${t.review_round}/${t.max_review_rounds}`
                                : '跳过盲审'}
                          </span>
                        </div>
                        <div
                          className={`orch-stage-box${detail.run.integration && detail.run.integration.conflicts.length === 0 ? ' orch-stage-box--ok' : ''}`}
                          style={{ cursor: 'pointer' }}
                          onClick={() => openInspector('integrate')}
                        >
                          <span className="orch-row-meta">3. Integration 预演</span>
                          <strong>
                            {detail.run.integration
                              ? detail.run.integration.conflicts.length === 0
                                ? '零冲突 · 待确认合入'
                                : '存在冲突待处理'
                              : '等待验收完成'}
                          </strong>
                          <span className="orch-row-meta">主目录保持洁净</span>
                        </div>
                      </div>
                    </section>
                  )
                })()
              ) : (
                /* Interactive SVG DAG Flow Canvas */
                <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="orch-approval-row">
                    <div className="orch-row-meta">
                      <strong style={{ color: 'var(--text)' }}>拓扑执行图（DAG）</strong>
                      <span>点击任意节点查看 Diff、盲审结论或换引擎重派</span>
                    </div>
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
                        const selected = selectedTaskId === task.id && inspectorOpen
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
                              openInspector()
                            }}
                          >
                            <div className="orch-approval-row">
                              <span className={statusPillClass(task.status)}>
                                {statusLabel(task.status)}
                              </span>
                              <span className="orch-row-meta">
                                {task.assigned_reviewer
                                  ? `R${task.review_round}/${task.max_review_rounds}`
                                  : task.key}
                              </span>
                            </div>
                            <div className="orch-dag-node-title">{task.title}</div>
                            <div className="orch-row-meta">
                              {eb ? (
                                <span className={eb.cls}>{latestAuthor?.model}</span>
                              ) : (
                                <span className="orch-pill">
                                  {task.assigned_author?.model || '默认模型'}
                                </span>
                              )}
                              {task.assigned_reviewer?.model ? (
                                <span>→ 审 {task.assigned_reviewer.model}</span>
                              ) : null}
                            </div>
                            <div className="orch-dag-node-foot">
                              <span>
                                {latestAuthor
                                  ? `+${latestAuthor.diff_stats.additions}/-${latestAuthor.diff_stats.deletions}`
                                  : '待执行'}
                              </span>
                              {pendingAnns > 0 ? (
                                <span style={{ color: 'var(--status-warn, #f59e0b)' }}>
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

            <footer className="orch-main-foot">
              <div className="orch-row-meta">
                <span>隔离策略：独立 Git Worktree</span>
                <span>·</span>
                <span>
                  主工作区：
                  <strong style={{ color: 'var(--status-ok, #45c882)', fontWeight: 550 }}>
                    {detail.run.integration?.applied_to_workspace ? '已确认合入' : '洁净未写入'}
                  </strong>
                </span>
              </div>
              {notice ? <span style={{ color: 'var(--accent)', fontWeight: 500 }}>{notice}</span> : null}
            </footer>
          </>
        )}
      </main>

      {/* Right Collapsible Inspector Drawer */}
      {detail && inspectorOpen ? (
        <aside className="orch-inspector" aria-label="任务详情检查器">
          <div className="orch-inspector-head">
            <div className="orch-inspector-head-title">
              <strong>{selectedTask?.title || detail.run.title}</strong>
              <small>
                {selectedTask
                  ? `${selectedTask.assigned_author?.model || '默认模型'}${selectedTask.assigned_reviewer?.model ? ` → 盲审 ${selectedTask.assigned_reviewer.model}` : ''}`
                  : detail.run.id}
              </small>
            </div>
            <button
              type="button"
              className="orch-btn orch-btn--ghost"
              style={{ width: 28, height: 28, padding: 0 }}
              onClick={() => setInspectorOpen(false)}
              title="收起详情抽屉"
            >
              <X size={14} />
            </button>
          </div>

          <div className="orch-tabs-wrap">
            <div className="orch-tabs" role="tablist">
              {(
                [
                  ['dispatches', `执行 (${taskDispatches.length})`],
                  ['diff', `Diff (${unresolvedTaskAnnotations.length})`],
                  ['reviews', `盲审 (${taskReviews.length})`],
                  ['integrate', '集成合入'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === id}
                  className={`orch-tab${inspectorTab === id ? ' active' : ''}`}
                  onClick={() => setInspectorTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="orch-inspector-body">
            {inspectorTab === 'dispatches' ? (
              <>
                {selectedTask ? (
                  <div className="orch-card orch-card--subtle">
                    <strong style={{ fontSize: 12.5 }}>换引擎重派 / 定向修订</strong>
                    <label className="orch-field">
                      切换模型
                      <select
                        value={redispatchModel}
                        onChange={(e) => setRedispatchModel(e.target.value)}
                      >
                        <option value="">
                          沿用 {selectedTask.assigned_author?.model || '默认模型'}
                        </option>
                        {availableModels.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="orch-field">
                      补充指示
                      <input
                        value={redispatchNote}
                        onChange={(e) => setRedispatchNote(e.target.value)}
                        placeholder="输入补充修订要求…"
                      />
                    </label>
                    <button
                      type="button"
                      className="orch-btn orch-btn--primary"
                      disabled={busy}
                      onClick={() => void triggerRedispatch(true)}
                    >
                      <RefreshCw size={12} />
                      派发修订
                      {unresolvedTaskAnnotations.length > 0
                        ? `（含 ${unresolvedTaskAnnotations.length} 条批注）`
                        : ''}
                    </button>
                  </div>
                ) : null}

                {taskDispatches.length === 0 ? (
                  <div className="orch-row-meta" style={{ padding: 16 }}>
                    尚无 Dispatch 执行记录。
                  </div>
                ) : (
                  [...taskDispatches].reverse().map((d) => {
                    const eb = engineBadge(d.engine)
                    return (
                      <div
                        key={d.id}
                        className={`orch-dispatch-card${selectedDispatchId === d.id ? ' selected' : ''}`}
                        onClick={() => setSelectedDispatchId(d.id)}
                      >
                        <div className="orch-approval-row">
                          <div className="orch-row-meta">
                            <span className="orch-pill">
                              {d.role === 'reviewer' ? '盲审' : `实现 #${d.attempt}`}
                            </span>
                            <span className={eb.cls}>{eb.label}</span>
                          </div>
                          <span className={statusPillClass(d.status)}>{statusLabel(d.status)}</span>
                        </div>
                        <div className="orch-row-meta" style={{ justifyContent: 'space-between' }}>
                          <strong style={{ color: 'var(--text)' }}>{d.model}</strong>
                          <span>
                            +{d.diff_stats.additions}/-{d.diff_stats.deletions} ·{' '}
                            {d.usage.total_tokens.toLocaleString()} tok
                          </span>
                        </div>
                        {d.summary ? <p className="orch-task-spec">{d.summary}</p> : null}
                        {d.error ? (
                          <div style={{ fontSize: 11.5, color: 'var(--status-danger, #f87171)' }}>
                            {d.error}
                          </div>
                        ) : null}
                        {d.checks.map((c, idx) => (
                          <div key={idx} className="orch-row-meta">
                            <span className={`orch-pill ${c.passed ? 'orch-pill--ok' : 'orch-pill--err'}`}>
                              {c.passed ? 'PASS' : 'FAIL'}
                            </span>
                            <code>{c.command}</code>
                          </div>
                        ))}
                      </div>
                    )
                  })
                )}
              </>
            ) : inspectorTab === 'diff' ? (
              <>
                <div className="orch-approval-row">
                  <span className="orch-row-meta">悬停/点击代码行留行级批注</span>
                  {unresolvedTaskAnnotations.length > 0 ? (
                    <button
                      type="button"
                      className="orch-btn orch-btn--primary"
                      disabled={busy}
                      onClick={() => void triggerRedispatch(true)}
                    >
                      <MessageSquarePlus size={12} />
                      带 {unresolvedTaskAnnotations.length} 条批注退回修改
                    </button>
                  ) : null}
                </div>

                {diffLoading ? (
                  <div className="orch-row-meta" style={{ padding: 16 }}>
                    正在从私有索引提取 Worktree Diff…
                  </div>
                ) : parsedDiff.length === 0 ? (
                  <div className="orch-row-meta" style={{ padding: 16 }}>
                    当前 Dispatch 暂无文件差异。
                  </div>
                ) : (
                  <div className="orch-diff-viewer">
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
                            <span className="orch-diff-plus">{row.lineNo !== null ? '+' : ''}</span>
                            <span className="orch-diff-ln">{row.lineNo ?? ''}</span>
                            <span style={{ flex: 1 }}>{row.text}</span>
                          </div>
                          {lineAnns.map((ann) => (
                            <div key={ann.id} className="orch-inline-note">
                              <div className="orch-approval-row">
                                <span className="orch-row-meta">
                                  <code>
                                    {ann.path}:{ann.line}
                                  </code>
                                </span>
                                <span
                                  className={`orch-pill ${ann.resolved ? 'orch-pill--ok' : 'orch-pill--warn'}`}
                                >
                                  {ann.resolved ? '已发送修订' : '待修订'}
                                </span>
                              </div>
                              <div>{ann.body}</div>
                            </div>
                          ))}
                          {isAddingHere ? (
                            <div className="orch-inline-note">
                              <div className="orch-approval-row">
                                <span className="orch-row-meta">
                                  批注 {annotatingLine.file}:{annotatingLine.line}
                                </span>
                                <button
                                  type="button"
                                  className="orch-btn orch-btn--ghost"
                                  style={{ height: 22, padding: '0 4px' }}
                                  onClick={() => setAnnotatingLine(null)}
                                >
                                  <X size={11} />
                                </button>
                              </div>
                              <textarea
                                style={{
                                  minHeight: 54,
                                  borderRadius: 8,
                                  border: '1px solid var(--line)',
                                  background: 'var(--bg)',
                                  color: 'var(--text)',
                                  padding: '6px 8px',
                                  fontSize: 12,
                                }}
                                value={annotationDraft}
                                onChange={(e) => setAnnotationDraft(e.target.value)}
                                placeholder="写下针对这一行的修改要求…"
                              />
                              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                                <button
                                  type="button"
                                  className="orch-btn orch-btn--primary"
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
                )}
              </>
            ) : inspectorTab === 'reviews' ? (
              taskReviews.length === 0 ? (
                <div className="orch-row-meta" style={{ padding: 16 }}>
                  暂无异构盲审记录。
                </div>
              ) : (
                [...taskReviews].reverse().map((rev) => (
                  <div key={rev.id} className="orch-card orch-card--subtle">
                    <div className="orch-approval-row">
                      <strong style={{ fontSize: 12.5 }}>第 {rev.round} 轮异构盲审</strong>
                      <span className={statusPillClass(rev.verdict)}>{rev.verdict}</span>
                    </div>
                    <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>{rev.summary}</div>
                    {rev.findings.map((f, idx) => (
                      <div key={idx} className="orch-finding-card">
                        <div className="orch-row-meta">
                          <span
                            className={`orch-pill ${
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
                        <div>{f.comment}</div>
                        {f.suggestion ? (
                          <div style={{ color: 'var(--muted)' }}>建议：{f.suggestion}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ))
              )
            ) : (
              /* Integration & Merge Tab */
              <>
                <div className="orch-card orch-card--subtle">
                  <div className="orch-approval-row">
                    <strong style={{ fontSize: 13 }}>宿主机 Git 集成面</strong>
                    <button
                      type="button"
                      className="orch-btn"
                      disabled={busy}
                      onClick={() => void triggerIntegrate()}
                    >
                      <RefreshCw size={12} />
                      重新预演
                    </button>
                  </div>
                  {!detail.run.integration ? (
                    <div className="orch-row-meta" style={{ lineHeight: 1.6 }}>
                      待任务验收完成后将自动在独立 Integration Worktree 演练 3-way 合并，也可随时点击「重新预演」。
                    </div>
                  ) : (
                    <>
                      <div className="orch-row-meta">
                        <span className="orch-pill orch-pill--ok">
                          已合入 {detail.run.integration.integrated_tasks.length} 个任务
                        </span>
                        <span className="orch-pill">
                          {detail.run.integration.diff_stats.files} 文件 (+
                          {detail.run.integration.diff_stats.additions}/-
                          {detail.run.integration.diff_stats.deletions})
                        </span>
                      </div>

                      {detail.run.integration.conflicts.length > 0 ? (
                        <div className="orch-error-banner">
                          集成冲突：
                          {detail.run.integration.conflicts
                            .map((c) => `${c.task_title} (${c.files.join(', ') || c.message})`)
                            .join('；')}
                        </div>
                      ) : null}

                      {detail.run.integration.checks.map((c, idx) => (
                        <div key={idx} className="orch-row-meta">
                          <span className={`orch-pill ${c.passed ? 'orch-pill--ok' : 'orch-pill--err'}`}>
                            {c.passed ? 'PASS' : 'FAIL'}
                          </span>
                          <code>{c.command}</code>
                        </div>
                      ))}

                      {detail.run.integration.merged_branch ? (
                        <span className="orch-pill orch-pill--ok">
                          已导出分支：{detail.run.integration.merged_branch}
                        </span>
                      ) : null}
                      {detail.run.integration.applied_to_workspace ? (
                        <span className="orch-pill orch-pill--ok">已安全合入主工作区</span>
                      ) : null}

                      <label className="orch-field">
                        导出本地分支名（可选）
                        <input
                          value={mergeBranch}
                          onChange={(e) => setMergeBranch(e.target.value)}
                          placeholder={`orch/${detail.run.id}`}
                        />
                      </label>
                      <div className="orch-form-grid">
                        <button
                          type="button"
                          className="orch-btn orch-btn--primary"
                          disabled={busy || detail.run.integration.conflicts.length > 0}
                          onClick={() => void triggerMerge('branch')}
                        >
                          <GitBranch size={13} />
                          导出为 Git 分支
                        </button>
                        <button
                          type="button"
                          className="orch-btn"
                          disabled={busy || detail.run.integration.conflicts.length > 0}
                          onClick={() => void triggerMerge('workspace')}
                        >
                          <GitPullRequestDraft size={13} />
                          合入主工作区
                        </button>
                      </div>
                    </>
                  )}
                </div>

                {integrationDiffText ? (
                  <div className="orch-diff-viewer">
                    {parseUnifiedDiff(integrationDiffText).map((row, idx) =>
                      row.kind === 'file' ? (
                        <div key={idx} className="orch-diff-file">
                          {row.text}
                        </div>
                      ) : (
                        <div key={idx} className={`orch-diff-line ${row.kind}`}>
                          <span className="orch-diff-plus" />
                          <span className="orch-diff-ln">{row.lineNo ?? ''}</span>
                          <span style={{ flex: 1 }}>{row.text}</span>
                        </div>
                      ),
                    )}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </aside>
      ) : null}

      {/* Focused New Run Modal */}
      {createOpen ? (
        <div
          className="orch-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCreateOpen(false)
          }}
        >
          <div className="orch-modal" role="dialog" aria-modal="true" aria-label="新建多 Agent 编排">
            <div className="orch-modal-head">
              <div>
                <h2>新建多 Agent 编排</h2>
                <p>选择协作拓扑与跨引擎模型组合；主目录在确认合入前零写入。</p>
              </div>
              <button
                type="button"
                className="orch-btn orch-btn--ghost"
                style={{ width: 28, height: 28, padding: 0 }}
                onClick={() => setCreateOpen(false)}
              >
                <X size={15} />
              </button>
            </div>

            <div className="orch-modal-body">
              {error ? <div className="orch-error-banner">{error}</div> : null}

              <div className="orch-mode-grid" role="radiogroup" aria-label="编排模式">
                {(
                  [
                    {
                      id: 'write_review',
                      title: '写 + 异构盲审',
                      desc: 'A 写代码 · B 干净上下文盲审 · 自动打回修订',
                    },
                    {
                      id: 'dag_parallel',
                      title: 'DAG 并行拆单',
                      desc: '自动拆子任务 + 路径隔离 · 多 Worktree 并行',
                    },
                    {
                      id: 'compete',
                      title: '多模型竞跑',
                      desc: '同题多引擎并行实现 · 跑同一验收 · 择优合入',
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

              <div className="orch-topology-bar">
                <strong>执行拓扑：</strong>
                {createMode === 'write_review'
                  ? 'Author Worktree → 私有索引 Diff → 异构只读盲审 → Integration 预演'
                  : createMode === 'dag_parallel'
                    ? '只读 Planner 拆单 + owned_paths 重叠检测 → 人工确认计划 → 多 Worktree 并行 → 拓扑集成'
                    : '同一规格并行派发 N 个模型到独立 Worktree → 运行同一验收命令 → 矩阵对比择优'}
              </div>

              <label className="orch-field">
                编排标题（可选）
                <input
                  value={createTitle}
                  onChange={(e) => setCreateTitle(e.target.value)}
                  placeholder="留空自动截取目标前 48 字"
                />
              </label>

              <label className="orch-field">
                研发目标与规格描述
                <textarea
                  value={createGoal}
                  onChange={(e) => setCreateGoal(e.target.value)}
                  placeholder="详细说明目标功能、边界条件与不要改动的文件范围…"
                />
              </label>

              {createMode === 'compete' ? (
                <div className="orch-field">
                  选择参与竞跑的候选模型（至少 2 个）
                  <div className="orch-row-meta" style={{ gap: 6 }}>
                    {availableModels.map((m) => {
                      const checked = competeModels.includes(m.value)
                      return (
                        <button
                          key={m.value}
                          type="button"
                          className={`orch-btn${checked ? ' orch-btn--primary' : ''}`}
                          onClick={() =>
                            setCompeteModels((prev) =>
                              checked ? prev.filter((x) => x !== m.value) : [...prev, m.value],
                            )
                          }
                        >
                          {checked ? <Check size={12} /> : null}
                          {m.label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ) : (
                <div className="orch-form-grid">
                  <label className="orch-field">
                    Author 主实现模型
                    <select value={authorModel} onChange={(e) => setAuthorModel(e.target.value)}>
                      <option value="">默认模型</option>
                      {availableModels.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="orch-field">
                    Reviewer 异构盲审（只读）
                    <select
                      value={reviewerModel}
                      onChange={(e) => setReviewerModel(e.target.value)}
                    >
                      <option value="">不启用自动盲审</option>
                      {availableModels.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              <div className="orch-form-grid">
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
              </div>

              <label className="orch-field">
                自动验收命令（每行一条，可选）
                <textarea
                  style={{ minHeight: 54 }}
                  value={acceptanceInput}
                  onChange={(e) => setAcceptanceInput(e.target.value)}
                  placeholder="cargo test -p codex-workbench"
                />
              </label>

              <div
                className="orch-approval-row"
                style={{ paddingTop: 10, borderTop: '1px solid var(--line)' }}
              >
                <span className="orch-row-meta">
                  护栏：最大并发 {maxConcurrency} · 盲审上限 {maxReviewRounds} 轮 · 合入需人工确认
                </span>
                <div className="orch-main-actions">
                  <button
                    type="button"
                    className="orch-btn"
                    onClick={() => setCreateOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="orch-btn orch-btn--primary"
                    disabled={busy || !createGoal.trim()}
                    onClick={() => void submitCreate()}
                  >
                    <Play size={12} />
                    {createMode === 'dag_parallel' ? '生成 DAG 计划' : '启动编排'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
