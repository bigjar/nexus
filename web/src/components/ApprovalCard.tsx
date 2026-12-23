import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import { ShieldAlert, ShieldCheck } from 'lucide-react'
import type { ApprovalRequest, PermissionMode } from '../types'

interface ApprovalCardProps {
  approval: ApprovalRequest
  busy: boolean
  permissionMode: PermissionMode
  onDecide: (approved: boolean, scope?: 'once' | 'run' | 'turn' | 'session') => void
}

type PendingAction = 'reject' | 'once' | 'run' | 'turn' | 'session' | null

function describeRisk(approval: ApprovalRequest): { label: string; high: boolean } {
  const hasWritePath = Boolean(approval.paths?.some((item) => item.access === 'write'))
  if (approval.risk === 'permissions' || approval.permissionRequest) {
    return {
      label: approval.network ? '权限提升 · 网络' : '权限提升',
      high: true,
    }
  }
  if (approval.risk === 'command' || approval.tool === 'nexus_dispatch') {
    return {
      label: approval.network ? '命令执行 · 网络' : '高风险命令',
      high: true,
    }
  }
  if (approval.network) {
    return { label: '网络访问', high: true }
  }
  return {
    label: hasWritePath ? '目录读写' : '文件写入',
    high: false,
  }
}

export function ApprovalCard({
  approval,
  busy,
  permissionMode,
  onDecide,
}: ApprovalCardProps) {
  const titleId = useId()
  const [pendingAction, setPendingAction] = useState<PendingAction>(null)
  const risk = describeRisk(approval)

  useEffect(() => {
    if (!busy) setPendingAction(null)
  }, [busy, approval.id])

  const decide = (
    approved: boolean,
    scope: 'once' | 'run' | 'turn' | 'session' = 'once',
    action: PendingAction,
  ) => {
    if (busy) return
    setPendingAction(action)
    onDecide(approved, scope)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !busy && !event.defaultPrevented) {
      event.preventDefault()
      event.stopPropagation()
      decide(false, 'once', 'reject')
    }
  }

  const heading =
    approval.tool === 'nexus_dispatch'
      ? '允许发送这项任务？'
      : approval.permissionRequest
        ? '允许额外访问？'
        : `等待批准 · ${approval.tool}`

  const RiskIcon = risk.high ? ShieldAlert : ShieldCheck

  return (
    <div
      className={`approval-card${risk.high ? ' approval-card--high' : ''}`}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-busy={busy}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className="approval-title">
        <RiskIcon size={15} aria-hidden="true" />
        <strong id={titleId}>{heading}</strong>
        <span
          className={`approval-risk-badge${risk.high ? ' approval-risk-badge--high' : ''}`}
        >
          {risk.label}
        </span>
      </div>
      <div className="approval-body">
        {approval.tool === 'nexus_dispatch' ? (
          <pre className="approval-diff">{approval.summary}</pre>
        ) : (
          <p>{approval.summary}</p>
        )}
        {approval.paths?.length ? (
          <div className="approval-paths">
            {approval.paths.map((item, index) => (
              <p key={index}>
                {item.access === 'write' ? '读写' : '只读'}：<code>{item.path}</code>
              </p>
            ))}
          </div>
        ) : null}
        {approval.network ? <p>需要网络访问权限</p> : null}
        {approval.diff ? <pre className="approval-diff">{approval.diff}</pre> : null}
        {busy ? <small role="status">正在提交审批决定…</small> : null}
      </div>
      <div className="approval-actions">
        <button
          type="button"
          aria-keyshortcuts="Escape"
          title="拒绝（Esc）"
          disabled={busy}
          onClick={() => decide(false, 'once', 'reject')}
        >
          {busy && pendingAction === 'reject' ? '处理中…' : '拒绝'}
        </button>
        {approval.permissionRequest ? (
          <>
            <button
              type="button"
              className={`approve-button${risk.high ? ' approve-button--danger' : ''}`}
              disabled={busy}
              onClick={() => decide(true, 'turn', 'turn')}
            >
              {busy && pendingAction === 'turn' ? '处理中…' : '允许本轮'}
            </button>
            <button
              type="button"
              className="approve-button--broad"
              disabled={busy}
              onClick={() => decide(true, 'session', 'session')}
            >
              {busy && pendingAction === 'session' ? '处理中…' : '允许本聊天'}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={`approve-button${risk.high ? ' approve-button--danger' : ''}`}
              disabled={busy}
              onClick={() => decide(true, 'once', 'once')}
            >
              {busy && pendingAction === 'once' ? '处理中…' : '批准一次'}
            </button>
            {permissionMode !== 'full-access' && approval.tool !== 'nexus_dispatch' ? (
              <button
                type="button"
                className="approve-button--broad"
                disabled={busy}
                title="本次运行允许同类修改／相同命令"
                aria-label="本次运行允许同类修改或相同命令"
                onClick={() => decide(true, 'run', 'run')}
              >
                {busy && pendingAction === 'run'
                  ? '处理中…'
                  : '本次运行均允许'}
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
