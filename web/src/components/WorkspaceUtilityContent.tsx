import { Sparkles } from 'lucide-react'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import type { AttachmentRef } from '../lib/attachments'
import type { ConversationMessage, ExecutionMode, ModelInfo, RunOptions } from '../types'
import { ChatWindowControls } from './KeyboardShortcutsSettings'
import { SettingsRow } from './LocalMemory'
import { MediaPanel } from './MediaPanel'
import { ProjectDirectories, type Project } from './ProjectFiles'
import { RunHistory } from './RunHistory'
import { RuntimeOptions } from './RuntimeOptions'
import { SessionWorkflows } from './SessionWorkflows'
import { ThreadPermissions } from './ThreadPermissions'
import { type WorkspaceUtility } from './WorkspaceUtilities'

export interface WorkspaceUtilityContentProps {
  tab: WorkspaceUtility
  utility: WorkspaceUtility | null
  activeId: string | null
  activeIdRef: MutableRefObject<string | null>
  projects: Project[]
  currentProject?: Project
  modelInfo: ModelInfo
  runOptions: RunOptions
  setRunOptions: Dispatch<SetStateAction<RunOptions>>
  executionMode: ExecutionMode
  setExecutionMode: Dispatch<SetStateAction<ExecutionMode>>
  messages: ConversationMessage[]
  running: boolean
  loadingThread: boolean
  editorDirty: boolean
  browserInputBusy: boolean
  workflowBusy: boolean
  workflowEpoch: number
  setWorkflowBusy: Dispatch<SetStateAction<boolean>>
  setWorkflowEpoch: Dispatch<SetStateAction<number>>
  setUtility: Dispatch<SetStateAction<WorkspaceUtility | null>>
  refreshProjects: () => Promise<void>
  refreshThreads: (signal?: AbortSignal) => Promise<void>
  newThread: (projectId?: string) => void
  selectThread: (id: string) => Promise<void>
  resetRun: () => void
  connectRun: (id: string, resume: boolean) => Promise<void>
  inspectRun: (id: string) => Promise<void>
  onCompact: () => Promise<boolean>
  onReference: (ref: { text?: string; attachments?: AttachmentRef[]; nonce: number }) => void
}

export function WorkspaceUtilityContent({
  tab,
  utility,
  activeId,
  activeIdRef,
  projects,
  currentProject,
  modelInfo,
  runOptions,
  setRunOptions,
  executionMode,
  setExecutionMode,
  messages,
  running,
  loadingThread,
  editorDirty,
  browserInputBusy,
  workflowBusy,
  workflowEpoch,
  setWorkflowBusy,
  setWorkflowEpoch,
  setUtility,
  refreshProjects,
  refreshThreads,
  newThread,
  selectThread,
  resetRun,
  connectRun,
  inspectRun,
  onCompact,
  onReference,
}: WorkspaceUtilityContentProps) {
  const dirtyBanner = editorDirty ? (
    <p
      role="status"
      style={{
        margin: '0 0 12px',
        padding: '8px 12px',
        borderRadius: 8,
        fontSize: 12,
        background: 'var(--status-warn-bg)',
        border: '1px solid var(--status-warn-border)',
        color: 'var(--status-warn)',
      }}
    >
      文件编辑器存在未保存更改，相关工作区操作已暂时禁用；请先保存或丢弃草稿后再继续。
    </p>
  ) : null

  if (tab === 'task') {
    return (
      <>
        <ThreadPermissions key={activeId || 'new'} threadId={activeId} />
        <RuntimeOptions
          embedded
          key={`settings:${projects.map((p) => p.id).join()}:${JSON.stringify([
            modelInfo.model,
            modelInfo.variants,
            modelInfo.agent_model_selection,
          ])}`}
          projectless={currentProject?.projectless}
          value={runOptions}
          onChange={setRunOptions}
          running={running}
          bound={messages.length > 0}
        />
        <div className="settings-row-group" style={{ marginTop: 14 }}>
          <SettingsRow
            label="工具执行方式"
            description="直接调用工具，或使用受限程序编排多步工具；均沿用当前权限与审批"
          >
            <button
              type="button"
              className="settings-button settings-button--toolbar"
              disabled={running}
              onClick={() => setExecutionMode(executionMode === 'ptc' ? 'native' : 'ptc')}
            >
              <Sparkles size={14} />
              {executionMode === 'ptc' ? 'PTC 程序调用' : '原生工具调用'}
            </button>
          </SettingsRow>
        </div>
      </>
    )
  }
  if (tab === 'project') {
    if (!currentProject) return <p>请先打开项目文件夹。</p>
    if (currentProject.projectless) {
      return (
        <p>
          当前为无项目快速聊天，尚未绑定本地项目目录。可在左侧边栏点击「打开项目文件夹」绑定工作目录，随后在此管理主目录与附加目录。
        </p>
      )
    }
    return (
      <>
        {dirtyBanner}
        <ProjectDirectories
          embedded
          key={currentProject.id}
          project={currentProject}
          onChanged={async (changed) => {
            await refreshProjects()
            if (changed) {
              newThread(currentProject.id)
              setWorkflowEpoch((v) => v + 1)
            }
          }}
          disabled={running || loadingThread || editorDirty}
        />
      </>
    )
  }
  if (tab === 'history') {
    return (
      <RunHistory
        embedded
        visible={utility === 'history'}
        threadId={activeId}
        running={running}
        onFollow={(id, resume) => {
          setUtility(null)
          void connectRun(id, resume)
        }}
        onInspect={(id) => {
          setUtility(null)
          void inspectRun(id)
        }}
      />
    )
  }
  if (tab === 'workflow') {
    return (
      <>
        {dirtyBanner}
        <ChatWindowControls threadId={activeId} />
        {activeId ? (
          <SessionWorkflows
            embedded
            key={activeId + workflowEpoch}
            threadId={activeId}
            isolation={runOptions.isolation === 'worktree' ? 'worktree' : 'shared'}
            onCompact={async () => {
              setUtility(null)
              await onCompact()
            }}
            disabled={running || loadingThread || editorDirty || browserInputBusy}
            onBusy={setWorkflowBusy}
            onChanged={async (id) => {
              await refreshThreads()
              if (activeIdRef.current === activeId) {
                resetRun()
                await selectThread(id)
                setUtility(null)
                setWorkflowEpoch((value) => value + 1)
              }
            }}
          />
        ) : (
          <p>创建聊天后可使用会话操作。</p>
        )}
      </>
    )
  }
  return (
    <MediaPanel
      embedded
      visible={utility === 'media'}
      key={runOptions.workspace_id + activeId}
      projectId={runOptions.workspace_id}
      threadId={activeId}
      disabled={browserInputBusy || running || loadingThread || workflowBusy}
      onTranscript={(text) => onReference({ text, nonce: Date.now() })}
      onReference={(text, attachments) => onReference({ text, attachments, nonce: Date.now() })}
      assistantText={
        [...messages].reverse().find((message) => message.role === 'assistant')?.content
      }
    />
  )
}
