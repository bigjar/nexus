import { CalendarClock, Home, Layers, Package } from 'lucide-react'
import { ReferenceSettingsIcon } from './LocalMemory'

type Props = {
  unreadNotices?:number
  active: 'projects' | 'plugins' | 'skills' | 'scheduled' | 'orchestrator' | 'settings'
  onProjects: () => void
  onManagement: (view: 'plugins' | 'skills' | 'scheduled' | 'orchestrator') => void
  onSettings: () => void
}

export function NavigationRail({unreadNotices=0,active, onProjects, onManagement, onSettings}: Props) {
  return <aside className="navigation-rail" aria-label="应用导航">
    <div className="navigation-rail-destinations">
      <nav aria-label="项目导航"><button aria-label="首页" title="首页" aria-current={active === 'projects' ? 'page' : undefined} onClick={onProjects}><Home size={20}/></button></nav>
      <nav aria-label="多Agent编排"><button aria-label="编排" title="多 Agent 编排" aria-current={active === 'orchestrator' ? 'page' : undefined} onClick={() => onManagement('orchestrator')}><Layers size={20}/></button></nav>
      <nav aria-label="任务管理"><button aria-label="任务" title="任务" aria-current={active === 'scheduled' ? 'page' : undefined} onClick={() => onManagement('scheduled')}><CalendarClock size={20}/>{unreadNotices?<span className="schedule-notice-badge" aria-label={`${unreadNotices}条计划通知`}>{unreadNotices}</span>:null}</button></nav>
      <nav aria-label="扩展管理"><button aria-label="插件" title="插件" aria-current={active === 'plugins' || active === 'skills' ? 'page' : undefined} onClick={() => onManagement('plugins')}><Package size={20}/></button></nav>
    </div>
    <button aria-label="设置" title="设置" aria-current={active === 'settings' ? 'page' : undefined} onClick={onSettings}><ReferenceSettingsIcon size={20}/></button>
  </aside>
}
