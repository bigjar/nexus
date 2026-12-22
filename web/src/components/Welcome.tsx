import { FolderSearch, GitBranch, ShieldCheck, Sparkles, Workflow } from 'lucide-react'
import { BrandMark } from './BrandMark'
import type { Thread } from '../types'

const QUICK_CARDS = [
  {
    icon: GitBranch,
    title: '检查 Git 状态',
    description: '检查当前项目的 git 状态和最近改动，总结风险点',
    prompt: '检查当前项目的 git 状态和最近改动，总结风险点',
  },
  {
    icon: FolderSearch,
    title: '梳理项目结构',
    description: '阅读目录结构和 README，总结核心模块与启动方式',
    prompt: '阅读这个项目的目录结构和 README，总结核心模块与启动方式',
  },
  {
    icon: ShieldCheck,
    title: '运行并排查测试',
    description: '运行当前项目的测试套件，汇总结果并定位失败原因',
    prompt: '运行当前项目的测试套件，汇总结果并定位失败原因',
  },
  {
    icon: Sparkles,
    title: '代码审查建议',
    description: '审查最近一次改动的代码质量、边界情况与潜在 Bug',
    prompt: '审查最近一次改动的代码质量、边界情况与潜在 Bug',
  },
]

export function Welcome({
  onSuggestion,
  projectName,
  threads = [],
  onOpenThread,
  disabled = false,
}: {
  projectName: string
  onSuggestion: (value: string) => void
  threads?: Thread[]
  onOpenThread?: (id: string) => void
  disabled?: boolean
}) {
  const recentThreads = threads.filter((t) => !t.archived).slice(0, 3)

  return (
    <div className="welcome">
      <BrandMark />
      <h1>我们应该在 <span>{projectName}</span> 中做些什么？</h1>
      <p>描述一个任务，Agent 会直接回答或按需调用工作区工具。</p>
      <div className="welcome-cards">
        {QUICK_CARDS.map(({ icon: Icon, title, description, prompt }) => (
          <button
            key={title}
            type="button"
            className="welcome-card"
            disabled={disabled}
            onClick={() => onSuggestion(prompt)}
          >
            <span className="welcome-card-top">
              <Icon size={15} />
              <span>{title}</span>
            </span>
            <small>{description}</small>
          </button>
        ))}
      </div>
      {recentThreads.length > 0 && onOpenThread ? (
        <div className="welcome-recent">
          {recentThreads.map((thread) => (
            <button
              key={thread.id}
              type="button"
              className="welcome-recent-pill"
              disabled={disabled}
              onClick={() => onOpenThread(thread.id)}
            >
              <Workflow size={13} />
              <span>{thread.active_run ? '进行中：' : '继续：'}{thread.title}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
