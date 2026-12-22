import { Fragment, useEffect, useRef, useState } from 'react'
import { ChevronDown, Clock, Layers, LayoutGrid, Plus, Search, SlidersHorizontal } from 'lucide-react'
import { ThreadRow } from './ThreadRow'
import { ProjectHeading } from './ProjectHeading'
import { ReferenceSettingsIcon } from './LocalMemory'
import type { Project } from './ProjectFiles'
import type { Thread } from '../types'
import { formatError } from '../lib/errors'
import { emptySidebar, manualOrder, sidebarApi, type SidebarPreferences } from '../lib/sidebar'
import '../sidebar-alignment.css'
import { ActionMenu, ConfirmDialog, DialogSurface } from './InteractionSurface'
import { useThreadActions } from './ThreadActions'

export const SIDEBAR_DEFAULT_WIDTH = 280
export const SIDEBAR_MIN_WIDTH = 240
export const SIDEBAR_MAX_WIDTH = 480
const COLLAPSE_WARN_WIDTH = 180

type SidebarProps = {
  managementView: 'plugins' | 'skills' | 'scheduled' | 'orchestrator' | null
  unreadNotices?: number
  onManagement: (view: 'plugins' | 'skills' | 'scheduled' | 'orchestrator') => void
  onSettings: () => void
  projects: Project[]
  projectId: string
  busy: boolean
  onProject: (id: string) => void
  onSearch: () => void
  onOpenProject: () => void
  onCloseProject: (id: string) => void
  onProjectsChanged: () => Promise<void>
  onArchived: (id: string) => void
  onThreadArchived: (id: string, title?: string) => void
  onThreadRemoved?: (id: string) => void
  threads: Thread[]
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onNewProjectless?: () => void
  collapsed: boolean
  onCollapse: () => void
}

function focusSidebarTrigger() {
  requestAnimationFrame(() => {
    document
      .querySelector<HTMLButtonElement>('[data-app-shell-sidebar-trigger]')
      ?.focus({ preventScroll: true })
  })
}

export function Sidebar({
  managementView,
  unreadNotices = 0,
  onManagement,
  onSettings,
  projects,
  projectId,
  busy,
  onProject,
  onSearch,
  onOpenProject,
  onCloseProject,
  onProjectsChanged,
  onArchived,
  onThreadArchived,
  onThreadRemoved,
  threads,
  activeId,
  onSelect,
  onNew,
  onNewProjectless,
  collapsed,
  onCollapse,
}: SidebarProps) {
  const [organizeOpen, setOrganizeOpen] = useState(false)
  const [showArchived, setShowArchived] = useState(() => {
    try {
      return localStorage.getItem('nexus:sidebar-show-archived') === '1'
    } catch {
      return false
    }
  })
  const toggleShowArchived = () =>
    setShowArchived((current) => {
      const next = !current
      try {
        localStorage.setItem('nexus:sidebar-show-archived', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  const [preferences, setPreferences] = useState<SidebarPreferences>(emptySidebar)
  const [preferenceBusy, setPreferenceBusy] = useState(false)
  const [preferenceError, setPreferenceError] = useState('')
  const [newSection, setNewSection] = useState('')
  const [sectionEdit, setSectionEdit] = useState<{ from: string; to: string } | null>(null)
  const [deleteSectionTarget, setDeleteSectionTarget] = useState<string | null>(null)
  const [collapseWarn, setCollapseWarn] = useState(false)

  const collapseIfCompact = () => {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 820px)').matches) {
      onCollapse()
    }
  }

  const handleSelectThread = (id: string) => {
    onSelect(id)
    collapseIfCompact()
  }

  const threadActions = useThreadActions({
    threads,
    projects,
    preferences,
    activeId,
    busy,
    onSelect: handleSelectThread,
    onRemoved: (id) => (onThreadRemoved ? onThreadRemoved(id) : onThreadArchived(id)),
    onArchived: (thread) => onThreadArchived(thread.id, thread.title),
    onChanged: onProjectsChanged,
    onRefreshPreferences: async () => setPreferences(await sidebarApi()),
    onPreferences: async (patch) => {
      try {
        setPreferences(await sidebarApi({ ...preferences, ...patch }))
      } catch (error) {
        void sidebarApi()
          .then(setPreferences)
          .catch(() => {})
        throw error
      }
    },
  })

  useEffect(() => {
    let live = true
    void sidebarApi()
      .then((value) => {
        if (live) setPreferences(value)
      })
      .catch((error) => {
        if (live) setPreferenceError(formatError(error))
      })
    return () => {
      live = false
    }
  }, [])

  // Narrow viewport drawer: close on Escape when no modal/menu is open.
  useEffect(() => {
    if (collapsed) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (!window.matchMedia('(max-width: 820px)').matches) return
      if (
        document.querySelector(
          'dialog[open], .surface-menu, .thread-context-menu, .project-popover, .shell-menu',
        )
      ) {
        return
      }
      event.preventDefault()
      onCollapse()
      focusSidebarTrigger()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [collapsed, onCollapse])

  const savePreferences = async (
    change: Partial<SidebarPreferences>,
    rename_section?: { from: string; to: string },
  ) => {
    if (preferenceBusy) return
    setPreferenceBusy(true)
    setPreferenceError('')
    try {
      let pending = { ...preferences, ...change }
      if (rename_section) {
        const { from, to } = rename_section
        pending = {
          ...pending,
          sections: projectSections
            .filter((value) => value !== '项目' && value !== from)
            .concat(to ? [to] : []),
          thread_sections: Object.fromEntries(
            Object.entries(pending.thread_sections).flatMap(([id, section]) =>
              section !== from ? [[id, section]] : to ? [[id, to]] : [],
            ),
          ),
        }
      }
      const next = await sidebarApi({ ...pending, ...(rename_section ? { rename_section } : {}) })
      setPreferences(next)
      if (rename_section) await onProjectsChanged()
    } catch (error) {
      setPreferenceError(formatError(error))
      void sidebarApi()
        .then(setPreferences)
        .catch(() => {})
    } finally {
      setPreferenceBusy(false)
    }
  }

  const [expandedCounts, setExpandedCounts] = useState<Map<string, number>>(() => new Map())
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set())
  const toggleProject = (id: string) =>
    setCollapsedProjects((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const clampWidth = (value: number) =>
    Math.max(
      SIDEBAR_MIN_WIDTH,
      Math.min(
        Number.isFinite(value) ? value : SIDEBAR_DEFAULT_WIDTH,
        SIDEBAR_MAX_WIDTH,
        window.innerWidth - 240,
      ),
    )
  const [width, setWidth] = useState(() =>
    clampWidth(Number(localStorage.getItem('sidebar-width') || SIDEBAR_DEFAULT_WIDTH)),
  )
  useEffect(() => {
    const adapt = () => setWidth((value) => clampWidth(value))
    const sync = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== 'sidebar-width') return
      setWidth(clampWidth(Number(localStorage.getItem('sidebar-width') || SIDEBAR_DEFAULT_WIDTH)))
    }
    window.addEventListener('resize', adapt)
    window.addEventListener('storage', sync)
    window.addEventListener('nexus:sidebar-width-changed', sync)
    return () => {
      window.removeEventListener('resize', adapt)
      window.removeEventListener('storage', sync)
      window.removeEventListener('nexus:sidebar-width-changed', sync)
    }
  }, [])
  const saveWidth = (next: number) => {
    const value = clampWidth(next)
    setWidth(value)
    localStorage.setItem('sidebar-width', String(value))
    window.dispatchEvent(new Event('nexus:sidebar-width-changed'))
  }
  const drag = useRef<{ pointerId: number; start: number; initial: number; current: number } | null>(
    null,
  )
  if (collapsed) return null
  const maxWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - 240))
  const resizer = (
    <div
      className={`sidebar-resizer${collapseWarn ? ' sidebar-resizer--collapse-warn' : ''}`}
      role="separator"
      aria-label="调整侧边栏宽度"
      aria-orientation="vertical"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      tabIndex={0}
      onDoubleClick={() => saveWidth(SIDEBAR_DEFAULT_WIDTH)}
      onKeyDown={(event) => {
        const next =
          event.key === 'Home'
            ? SIDEBAR_MIN_WIDTH
            : event.key === 'End'
              ? maxWidth
              : event.key === 'ArrowLeft'
                ? width - 10
                : event.key === 'ArrowRight'
                  ? width + 10
                  : null
        if (next !== null) {
          event.preventDefault()
          saveWidth(next)
        }
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return
        event.preventDefault()
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { pointerId: event.pointerId, start: event.clientX, initial: width, current: width }
      }}
      onPointerMove={(event) => {
        const pending = drag.current
        if (!pending || pending.pointerId !== event.pointerId) return
        const requested = pending.initial + event.clientX - pending.start
        if (requested < SIDEBAR_MIN_WIDTH / 2) {
          drag.current = null
          setCollapseWarn(false)
          onCollapse()
          focusSidebarTrigger()
          return
        }
        setCollapseWarn(requested < COLLAPSE_WARN_WIDTH)
        pending.current = clampWidth(requested)
        setWidth(pending.current)
      }}
      onPointerUp={(event) => {
        const pending = drag.current
        if (!pending || pending.pointerId !== event.pointerId) return
        drag.current = null
        setCollapseWarn(false)
        saveWidth(pending.current)
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      }}
      onPointerCancel={(event) => {
        if (drag.current?.pointerId === event.pointerId) {
          drag.current = null
          setCollapseWarn(false)
        }
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointerId === event.pointerId) {
          drag.current = null
          setCollapseWarn(false)
        }
      }}
    />
  )

  const workspaceId = (thread: Thread) =>
    preferences.thread_projects?.[thread.id] ?? thread.workspace_id ?? 'default'
  const updatedAt = (thread: Thread) => {
    const value = Date.parse(thread.updated_at || '')
    return Number.isFinite(value) ? value : 0
  }
  const newestFirst = (a: Thread, b: Thread) => updatedAt(b) - updatedAt(a)
  const visibleThreads = threads.filter((thread) => !thread.archived)
  const projectFor = (thread: Thread) =>
    projects.find((project) => project.id === workspaceId(thread))
  const hasProject = (thread: Thread) => {
    const project = projectFor(thread)
    return !!project && !project.projectless && !project.closed && project.available
  }
  // No project timestamp is supplied. Derive activity from real thread updates;
  // unknown activity retains stable API order, never a fabricated date.
  const projectUpdatedAt = (project: Project) =>
    threads.reduce(
      (latest, thread) =>
        workspaceId(thread) === project.id ? Math.max(latest, updatedAt(thread)) : latest,
      0,
    )
  const projectSort = (items: Project[]) =>
    preferences.sort === 'manual'
      ? manualOrder(items, preferences.project_order, (project) => project.id)
      : [...items].sort((a, b) => projectUpdatedAt(b) - projectUpdatedAt(a))
  const threadSort = (items: Thread[]) =>
    preferences.sort === 'manual'
      ? manualOrder(items, preferences.thread_order, (thread) => thread.id)
      : [...items].sort(newestFirst)
  const openProjects = projectSort(projects.filter((project) => !project.projectless && !project.closed))
  const pinnedProjects = openProjects.filter((project) => project.pinned)
  const pinnedThreads = visibleThreads.filter((thread) => thread.pinned).sort(newestFirst)
  const projectSections = [
    '项目',
    ...new Set(
      [
        ...preferences.sections,
        ...projects.map((project) => project.section?.trim()),
        ...Object.values(preferences.thread_sections),
      ].filter((section): section is string => !!section && section !== '项目'),
    ),
  ]
  const customSections = projectSections.filter((value) => value !== '项目')
  const recentThreads = threadSort(
    visibleThreads.filter(
      (thread) => !thread.pinned && !preferences.thread_sections[thread.id] && !hasProject(thread),
    ),
  )
  const archivedRecent = threads
    .filter((thread) => thread.archived && !hasProject(thread))
    .sort(newestFirst)
  const isSidebarEmpty =
    openProjects.length === 0 &&
    pinnedProjects.length === 0 &&
    pinnedThreads.length === 0 &&
    recentThreads.length === 0 &&
    !(showArchived && archivedRecent.length)
  const capped = <T extends { id: string }>(
    items: T[],
    limit: number,
    key: string,
    forcedId: string | null,
    revealAllOnExpand = false,
  ) => {
    const expanded = expandedCounts.get(key) || 0
    const count = revealAllOnExpand && expanded ? items.length : limit + expanded
    const first = items.slice(0, count)
    const forced = items.slice(count).find((item) => item.id === forcedId)
    const visible = forced ? [...first, forced] : first
    // Original APo appends the forced item, then reveals a sole hidden row.
    return items.length - visible.length === 1 ? items : visible
  }
  const expand = (key: string) =>
    setExpandedCounts((current) => new Map(current).set(key, (current.get(key) || 0) + 10))
  const pinItems = [
    ...pinnedProjects.map((project) => ({ id: `project:${project.id}`, project })),
    ...pinnedThreads.map((thread) => ({ id: `thread:${thread.id}`, thread })),
  ]
  const orderedPins =
    preferences.sort === 'manual'
      ? manualOrder(pinItems, preferences.pinned_order, (item) => item.id)
      : pinItems
  const move = (
    order: string[],
    id: string,
    direction: number,
    key: 'pinned_order' | 'project_order' | 'thread_order',
  ) => {
    const index = order.indexOf(id)
    const other = index + direction
    if (index < 0 || other < 0 || other >= order.length) return
    const next = [...order]
    ;[next[index], next[other]] = [next[other], next[index]]
    void savePreferences({
      sort: 'manual',
      [key]: [...next, ...preferences[key].filter((value) => !next.includes(value))],
    })
  }
  const moveThread = (thread: Thread, direction: number) => {
    if (thread.pinned) {
      move(orderedPins.map((item) => item.id), `thread:${thread.id}`, direction, 'pinned_order')
    } else {
      move(
        threadSort(
          visibleThreads.filter(
            (item) =>
              !item.pinned &&
              (preferences.thread_sections[item.id] || '') ===
                (preferences.thread_sections[thread.id] || '') &&
              workspaceId(item) === workspaceId(thread),
          ),
        ).map((item) => item.id),
        thread.id,
        direction,
        'thread_order',
      )
    }
  }
  const moveProject = (project: Project, direction: number) => {
    if (project.pinned) {
      move(orderedPins.map((item) => item.id), `project:${project.id}`, direction, 'pinned_order')
    } else {
      move(
        openProjects
          .filter((item) => !item.pinned && (item.section || '') === (project.section || ''))
          .map((item) => item.id),
        project.id,
        direction,
        'project_order',
      )
    }
  }
  const moveSection = (section: string, direction: -1 | 1) => {
    const sections = [...customSections]
    const index = sections.indexOf(section)
    const target = index + direction
    if (index < 0 || target < 0 || target >= sections.length) return
    ;[sections[index], sections[target]] = [sections[target], sections[index]]
    void savePreferences({ sections })
  }
  const renderThread = (thread: Thread) => (
    <ThreadRow
      key={thread.id}
      thread={thread}
      menuOpen={threadActions.targetId === thread.id}
      onMenu={(item, x, y, target) => void threadActions.open(item, x, y, target)}
      onMove={(direction) => moveThread(thread, direction)}
      projectName={projectFor(thread)?.name || workspaceId(thread)}
      active={!managementView && activeId === thread.id}
      busy={busy || preferenceBusy}
      onSelect={() => handleSelectThread(thread.id)}
      onChanged={onProjectsChanged}
      onArchived={(archived) => onThreadArchived(archived.id, archived.title)}
    />
  )
  const renderProject = (project: Project) => {
    const all = visibleThreads.filter((thread) => workspaceId(thread) === project.id)
    // Pinned chats belong to the global pins, including under pinned projects.
    const items = project.available
      ? threadSort(all.filter((thread) => !thread.pinned && !preferences.thread_sections[thread.id]))
      : []
    const archived = project.available
      ? threads
          .filter((thread) => workspaceId(thread) === project.id && thread.archived)
          .sort(newestFirst)
      : []
    const key = 'project:' + project.id
    const isCollapsed = collapsedProjects.has(project.id)
    const shown = capped(items, 5, key, activeId)
    return (
      <section className="sidebar-project-group" key={project.id}>
        <ProjectHeading
          project={project}
          count={all.length}
          sections={customSections}
          onMove={(direction) => moveProject(project, direction)}
          collapsed={isCollapsed}
          selected={projectId === project.id}
          busy={busy || preferenceBusy}
          hasActiveRun={threads.some(
            (thread) => workspaceId(thread) === project.id && Boolean(thread.active_run),
          )}
          onToggle={() => toggleProject(project.id)}
          onNew={() => {
            setCollapsedProjects((current) => {
              const next = new Set(current)
              next.delete(project.id)
              return next
            })
            onProject(project.id)
          }}
          onRemove={() => onCloseProject(project.id)}
          onChanged={onProjectsChanged}
          onArchived={() => onArchived(project.id)}
        />
        <div className="project-thread-list" id={'project-threads-' + project.id} hidden={isCollapsed}>
          {shown.map(renderThread)}
          {shown.length < items.length ? (
            <button className="show-project-threads" onClick={() => expand(key)}>
              展开其余 {items.length - shown.length} 条
            </button>
          ) : null}
          {showArchived && archived.length ? (
            <details className="archived-thread-list">
              <summary>已归档聊天 · {archived.length}</summary>
              {archived.map(renderThread)}
            </details>
          ) : null}
        </div>
      </section>
    )
  }
  const shownRecent = capped(recentThreads, 10, 'recent', activeId)
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

  return (
    <>
      <div
        className="sidebar-backdrop"
        aria-hidden="true"
        onClick={() => {
          onCollapse()
          focusSidebarTrigger()
        }}
      />
      <aside
        id="app-shell-sidebar"
        className={`sidebar${collapseWarn ? ' sidebar--collapse-warn' : ''}`}
        aria-label="应用导航"
        style={{ width, flexBasis: width }}
      >
        <div className="sidebar-primary-nav">
          <div className="new-chat-actions">
            <button className="new-thread" disabled={busy} onClick={onNew}>
              <Plus size={16} />
              <span>新聊天</span>
            </button>
            {onNewProjectless ? (
              <ActionMenu
                label="新聊天选项"
                className="icon-button new-thread-menu"
                disabled={busy}
                actions={[{ id: 'projectless', label: '无项目聊天', onSelect: onNewProjectless }]}
              >
                <ChevronDown size={13} />
              </ActionMenu>
            ) : null}
          </div>
          <nav aria-label="多Agent编排">
            <button
              type="button"
              className="sidebar-nav-item"
              aria-label="编排"
              aria-current={managementView === 'orchestrator' ? 'page' : undefined}
              onClick={() => {
                onManagement('orchestrator')
                collapseIfCompact()
              }}
            >
              <Layers size={16} />
              <span>多 Agent 编排</span>
            </button>
          </nav>
          <nav aria-label="任务管理">
            <button
              type="button"
              className="sidebar-nav-item"
              aria-label="任务"
              aria-current={managementView === 'scheduled' ? 'page' : undefined}
              onClick={() => {
                onManagement('scheduled')
                collapseIfCompact()
              }}
            >
              <Clock size={16} />
              <span>定时任务</span>
              {unreadNotices ? (
                <span className="sidebar-nav-badge" aria-label={`${unreadNotices}条计划通知`}>
                  {unreadNotices}
                </span>
              ) : null}
            </button>
          </nav>
          <nav aria-label="扩展管理">
            <button
              type="button"
              className="sidebar-nav-item"
              aria-label="插件"
              aria-current={
                managementView === 'plugins' || managementView === 'skills' ? 'page' : undefined
              }
              onClick={() => {
                onManagement('plugins')
                collapseIfCompact()
              }}
            >
              <LayoutGrid size={16} />
              <span>插件</span>
            </button>
          </nav>
        </div>
        <DialogSurface
          open={organizeOpen}
          title="整理侧栏"
          closeLabel="关闭侧栏设置"
          onClose={() => {
            setOrganizeOpen(false)
            setSectionEdit(null)
          }}
          busy={preferenceBusy}
          className="sidebar-organize-dialog"
        >
          <div className="sidebar-preferences">
            <label>
              排序方式
              <select
                aria-label="侧栏排序方式"
                disabled={busy || preferenceBusy}
                value={preferences.sort}
                onChange={(event) =>
                  void savePreferences({ sort: event.target.value as SidebarPreferences['sort'] })
                }
              >
                <option value="updated_at">最近更新</option>
                <option value="manual">手动排序</option>
              </select>
            </label>
            <form
              onSubmit={(event) => {
                event.preventDefault()
                const name = newSection.trim()
                if (name && !projectSections.includes(name)) {
                  void savePreferences({ sections: [...customSections, name] })
                  setNewSection('')
                }
              }}
            >
              <label>
                新建分区
                <input
                  aria-label="侧栏新分区名称"
                  maxLength={60}
                  value={newSection}
                  onChange={(event) => setNewSection(event.target.value)}
                />
              </label>
              <button
                disabled={
                  busy ||
                  preferenceBusy ||
                  !newSection.trim() ||
                  projectSections.includes(newSection.trim())
                }
              >
                创建分区
              </button>
            </form>
            {sectionEdit ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  const to = sectionEdit.to.trim()
                  if (to && to !== sectionEdit.from) {
                    void savePreferences({}, { from: sectionEdit.from, to })
                    setSectionEdit(null)
                  }
                }}
              >
                <label>
                  分区名称
                  <input
                    aria-label="侧栏分区名称"
                    maxLength={60}
                    value={sectionEdit.to}
                    onChange={(event) =>
                      setSectionEdit({ ...sectionEdit, to: event.target.value })
                    }
                  />
                </label>
                <button
                  disabled={
                    busy ||
                    preferenceBusy ||
                    !sectionEdit.to.trim() ||
                    sectionEdit.to === sectionEdit.from ||
                    projectSections.includes(sectionEdit.to.trim())
                  }
                >
                  保存分区名称
                </button>
                <button type="button" onClick={() => setSectionEdit(null)}>
                  取消改名
                </button>
              </form>
            ) : null}
          </div>
        </DialogSurface>
        <ConfirmDialog
          open={Boolean(deleteSectionTarget)}
          title="删除分区"
          message={`确定要删除分区“${deleteSectionTarget ?? ''}”吗？`}
          detail="该分区中的项目和聊天将移回默认位置，不会被删除。"
          confirmLabel="删除分区"
          danger
          busy={preferenceBusy}
          onCancel={() => setDeleteSectionTarget(null)}
          onConfirm={() => {
            const target = deleteSectionTarget
            if (!target) return
            void savePreferences({}, { from: target, to: '' }).finally(() =>
              setDeleteSectionTarget(null),
            )
          }}
        />
        {preferenceError ? (
          <p role="alert" className="thread-action-error">
            {preferenceError}
          </p>
        ) : null}
        <div className="thread-list">
          {pinnedProjects.length || pinnedThreads.length ? (
            <section aria-label="置顶">
              <h2 className="project-group-label">置顶</h2>
              {orderedPins.map((item) => (
                <Fragment key={item.id}>
                  {'project' in item ? renderProject(item.project) : renderThread(item.thread)}
                </Fragment>
              ))}
            </section>
          ) : null}
          {projectSections.map((section) => {
            const items = openProjects.filter(
              (project) => !project.pinned && (project.section?.trim() || '项目') === section,
            )
            const sectionThreads =
              section === '项目'
                ? []
                : threadSort(
                    visibleThreads.filter(
                      (thread) => !thread.pinned && preferences.thread_sections[thread.id] === section,
                    ),
                  )
            const shown = section === '项目' ? capped(items, 5, 'projects', projectId, true) : items
            const sectionIdx = customSections.indexOf(section)
            return (
              <section aria-label={section} key={section}>
                {section === '项目' ? (
                  <div className="sidebar-section-label">
                    <span>项目</span>
                    <div className="sidebar-section-actions">
                      <button
                        className="icon-button"
                        aria-label="搜索"
                        title={`搜索 (${isMac ? '⌘K' : 'Ctrl+K'})`}
                        onClick={onSearch}
                      >
                        <Search size={14} />
                      </button>
                      <button
                        className="icon-button"
                        disabled={busy}
                        title="打开项目文件夹"
                        aria-label="打开项目文件夹"
                        onClick={onOpenProject}
                      >
                        <Plus size={15} />
                      </button>
                      <ActionMenu
                        label="侧栏选项"
                        className={`icon-button${showArchived ? ' sidebar-filter--active' : ''}`}
                        actions={[
                          {
                            id: 'toggle-archived',
                            label: showArchived ? '隐藏已归档聊天' : '显示已归档聊天',
                            checked: showArchived,
                            onSelect: toggleShowArchived,
                          },
                          ...(preferences.sort === 'manual'
                            ? [
                                {
                                  id: 'sort-updated',
                                  label: '恢复按最近更新排序',
                                  onSelect: () => void savePreferences({ sort: 'updated_at' }),
                                },
                              ]
                            : []),
                        ]}
                      >
                        <SlidersHorizontal size={14} />
                      </ActionMenu>
                    </div>
                  </div>
                ) : (
                  <div className="sidebar-section-label">
                    <h2 className="project-group-label">{section}</h2>
                    <button
                      disabled={busy || preferenceBusy}
                      aria-label={`重命名分区 ${section}`}
                      title="重命名分区"
                      onClick={() => {
                        setSectionEdit({ from: section, to: section })
                        setOrganizeOpen(true)
                      }}
                    >
                      改名
                    </button>
                    <button
                      disabled={busy || preferenceBusy || sectionIdx <= 0}
                      aria-label={`上移分区 ${section}`}
                      title="上移分区"
                      onClick={() => moveSection(section, -1)}
                    >
                      ↑
                    </button>
                    <button
                      disabled={
                        busy ||
                        preferenceBusy ||
                        sectionIdx < 0 ||
                        sectionIdx >= customSections.length - 1
                      }
                      aria-label={`下移分区 ${section}`}
                      title="下移分区"
                      onClick={() => moveSection(section, 1)}
                    >
                      ↓
                    </button>
                    <button
                      disabled={busy || preferenceBusy}
                      aria-label={`删除分区 ${section}`}
                      title="删除分区"
                      onClick={() => setDeleteSectionTarget(section)}
                    >
                      删除
                    </button>
                  </div>
                )}
                {shown.map(renderProject)}
                {sectionThreads.map(renderThread)}
                {shown.length < items.length ? (
                  <button className="show-project-threads" onClick={() => expand('projects')}>
                    展开其余 {items.length - shown.length} 个项目
                  </button>
                ) : null}
              </section>
            )
          })}
          {isSidebarEmpty ? (
            <div className="sidebar-empty-guide">
              <p>暂无项目或聊天。打开本地项目文件夹，或直接发起新聊天开始工作。</p>
              <div className="sidebar-empty-actions">
                <button type="button" disabled={busy} onClick={onOpenProject}>
                  打开项目文件夹
                </button>
                <button type="button" disabled={busy} onClick={onNew}>
                  新聊天
                </button>
              </div>
            </div>
          ) : null}
          {recentThreads.length || (showArchived && archivedRecent.length) ? (
            <section aria-label="最近">
              <h2 className="project-group-label">最近</h2>
              {shownRecent.map(renderThread)}
              {shownRecent.length < recentThreads.length ? (
                <button className="show-project-threads" onClick={() => expand('recent')}>
                  展开其余 {recentThreads.length - shownRecent.length} 条
                </button>
              ) : null}
              {showArchived && archivedRecent.length ? (
                <details className="archived-thread-list">
                  <summary>已归档聊天 · {archivedRecent.length}</summary>
                  {archivedRecent.map(renderThread)}
                </details>
              ) : null}
            </section>
          ) : null}
        </div>
        <div className="sidebar-footer">
          <button
            type="button"
            className="sidebar-nav-item sidebar-settings-button"
            aria-label="设置"
            onClick={onSettings}
          >
            <ReferenceSettingsIcon size={16} />
            <span>设置</span>
          </button>
        </div>
        {resizer}
        {threadActions.surface}
      </aside>
    </>
  )
}
