import { useEffect, useState } from 'react'
import { Plus, TerminalSquare, X } from 'lucide-react'
import { TerminalPanel, useTerminalSessions, type Session } from './TerminalPanel'

interface OrchestratorTerminalDrawerProps {
  projectId: string
  threadId: string | null
  title: string
  onClose: () => void
}

export function OrchestratorTerminalDrawer({
  projectId,
  threadId,
  title,
  onClose,
}: OrchestratorTerminalDrawerProps) {
  const [activeId, setActiveId] = useState<string | null>(null)
  const term = useTerminalSessions({
    projectId,
    threadId,
    disabled: false,
    enabled: true,
  })

  // Auto-select or auto-create a PTY session when drawer opens
  useEffect(() => {
    if (!term.loaded) return
    if (term.sessions.length > 0) {
      if (!activeId || !term.sessions.some((s) => s.id === activeId)) {
        setActiveId(term.sessions[0].id)
      }
      return
    }
    if (!term.busy && term.root) {
      void term.create().then((created) => {
        if (created) setActiveId(created.id)
      })
    }
  }, [term.loaded, term.sessions, term.busy, term.root, activeId])

  const activeSession: Session | null =
    term.sessions.find((s) => s.id === activeId) || term.sessions[0] || null

  return (
    <section className="orch-term-drawer" aria-label="编排内嵌终端">
      <header className="orch-term-head">
        <div className="orch-term-tabs">
          <span className="orch-row-meta" style={{ color: 'var(--text)', fontWeight: 500 }}>
            <TerminalSquare size={13} />
            <span className="orch-truncate" style={{ maxWidth: 180 }}>
              {title}
            </span>
          </span>
          {term.sessions.map((s, idx) => (
            <div
              key={s.id}
              className={`orch-term-tab${activeSession?.id === s.id ? ' active' : ''}`}
            >
              <button
                type="button"
                className="orch-term-tab-btn"
                onClick={() => setActiveId(s.id)}
              >
                {s.title || `终端 ${idx + 1}`}
              </button>
              <button
                type="button"
                className="orch-term-tab-close"
                aria-label={`关闭终端 ${idx + 1}`}
                onClick={() => {
                  void term.close(s.id)
                }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="orch-btn orch-btn--ghost orch-btn--sm"
            disabled={term.busy || !term.loaded}
            aria-label="新建终端"
            onClick={() => {
              void term.create().then((created) => {
                if (created) setActiveId(created.id)
              })
            }}
          >
            <Plus size={12} />
          </button>
        </div>

        <button
          type="button"
          className="orch-btn orch-btn--ghost orch-btn--sm"
          aria-label="收起终端"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      <div className="orch-term-body">
        {term.error ? (
          <div className="orch-callout orch-callout--err" style={{ margin: 12 }}>
            {term.error}
          </div>
        ) : activeSession ? (
          <TerminalPanel
            key={`${projectId}:${threadId || 'project'}:${activeSession.id}`}
            projectId={projectId}
            threadId={threadId}
            disabled={false}
            session={activeSession}
            focusOnMount
          />
        ) : (
          <div className="orch-term-loading">正在启动独立 PTY 终端…</div>
        )}
      </div>
    </section>
  )
}
