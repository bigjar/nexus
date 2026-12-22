import {useEffect, useRef, useState} from 'react'
import {ChevronRight, Network} from 'lucide-react'
import {ConfirmDialog} from './InteractionSurface'
import {formatError} from '../lib/errors'
import './NexusTasks.css'

type Project = {id:string; name:string; fingerprint:string; folders:{path:string}[]}
type State = {role:'off'; logout_confirmed?:boolean} | {
  role:'waiting'|'sender'|'receiver'; origin:string; username:string; session:string; error?:string
  default_device?:string; projects?:Project[]; target?:{device:string; name:string; permission:'read-only'|'workspace-write'}
}

const USERNAME_PATTERN = /^[A-Za-z0-9_-]{3,48}$/

async function settings(body?:object):Promise<State> {
  const response = await fetch('/api/nexus-tasks', body ? {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)
  } : undefined)
  const value = await response.json()
  if (!response.ok) throw Error(value.detail || '无法读取跨电脑任务设置')
  return value
}

export function NexusTasks() {
  const [view,setView] = useState<State>()
  const [register,setRegister] = useState(false)
  const [origin,setOrigin] = useState(''), [username,setUsername] = useState(''), [password,setPassword] = useState(''), [confirmPassword,setConfirmPassword] = useState('')
  const [device,setDevice] = useState(''), [project,setProject] = useState(''), [write,setWrite] = useState(false)
  const [reviewed,setReviewed] = useState(false), [busy,setBusy] = useState(false)
  const [error,setError] = useState(''), [notice,setNotice] = useState('')
  const [confirm,setConfirm] = useState<'disable'|'logout'>()
  const [quickEnableConfirm,setQuickEnableConfirm] = useState(false)
  const epoch = useRef(0)
  const allProjects = project === '*'
  const selected = view?.role==='waiting' && !allProjects ? view.projects?.find(p=>p.id===project) : undefined

  async function run(action?:string,fields?:object) {
    const id=++epoch.current
    setBusy(true); setError(''); setNotice('')
    try {
      const next=await settings(action?{action,session:view&&view.role!=='off'?view.session:undefined,...fields}:undefined)
      if (epoch.current!==id) return
      if (action==='test') setNotice('接单电脑已响应，项目与权限一致。')
      if (next.role==='off' && next.logout_confirmed===false) setNotice('已在本机退出，中转未确认注销。')
      setView(next); setPassword(''); setConfirmPassword(''); setProject(''); setWrite(false); setReviewed(false); setConfirm(undefined); setQuickEnableConfirm(false); setRegister(false)
    } catch (e) {
      if (epoch.current===id) setError(formatError(e))
    } finally {
      if (epoch.current===id) setBusy(false)
    }
  }
  useEffect(()=>{void run();return ()=>{epoch.current++}},[])
  useEffect(()=>{
    if (!view || view.role==='off' || busy) return
    const id=epoch.current
    const timer=setInterval(async()=>{
      if(document.hidden)return
      try {
        const next=await settings()
        if(id!==epoch.current)return
        if(next.role==='off'||view.session!==next.session||next.role!==view.role||
          (project && selected?.fingerprint!==next.projects?.find(p=>p.id===project)?.fingerprint)){
          setReviewed(false); setConfirm(undefined); setQuickEnableConfirm(false); setNotice(''); setProject(''); setWrite(false)
        }
        setView(next)
      }catch { /* Keep an unfinished form during a temporary host outage. */ }
    },4000)
    return ()=>clearInterval(timer)
  },[view,busy,project,selected])

  function submitAuth(event:React.FormEvent) {
    event.preventDefault()
    if (busy) return
    const trimmedOrigin = origin.trim()
    const trimmedUsername = username.trim()
    try {
      const parsed = new URL(trimmedOrigin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setError('中转地址必须以 http:// 或 https:// 开头。')
        return
      }
    } catch {
      setError('请输入有效的中转地址，例如 https://relay.example.com。')
      return
    }
    if (!USERNAME_PATTERN.test(trimmedUsername)) {
      setError('账号需为 3–48 位字母、数字、短横线或下划线，且不能包含空格。')
      return
    }
    if (password.length < 12) {
      setError('密码长度至少为 12 个字符。')
      return
    }
    if (register && password !== confirmPassword) {
      setError('两次输入的密码不一致，请重新核对。')
      return
    }
    setOrigin(trimmedOrigin)
    setUsername(trimmedUsername)
    void run(register ? 'register' : 'login', {origin: trimmedOrigin, username: trimmedUsername, password})
  }

  return <section className="settings-section nexus-tasks" aria-label="跨电脑任务">
    <header className="settings-section-header"><div>
      <h2><Network size={16}/> 手机远控与跨设备</h2>
      <p>登录同一中转账号后，一键开启本机远控即可在 iPhone 上直接查看所有项目和历史对话、继续多轮聊天、新建项目并审批操作。</p>
    </div></header>
    <div className="settings-row-group">
      {!view ? <button className="settings-button" disabled={busy} onClick={()=>void run()}>{busy?'正在读取…':'重试'}</button> :
      view.role==='off' ? <form onSubmit={submitAuth}>
        <fieldset disabled={busy}>
          <div className="settings-segmented" role="group" aria-label="账号操作">
            {[false,true].map(create=><button key={String(create)} type="button" className={register===create?'selected':''} aria-pressed={register===create}
              onClick={()=>{setRegister(create);setPassword('');setConfirmPassword('');setError('')}}>{create?'注册新账号':'已有账号'}</button>)}
          </div>
          <label>中转地址<input type="url" placeholder="https://relay.example.com" required value={origin} onChange={e=>setOrigin(e.target.value)}/></label>
          <label>账号<input autoComplete="username" required minLength={3} maxLength={48} pattern="[A-Za-z0-9_-]{3,48}" placeholder="3–48 位字母、数字、短横线或下划线" value={username} onChange={e=>setUsername(e.target.value)}/></label>
          <label>密码<input type="password" autoComplete={register?'new-password':'current-password'} required minLength={12} placeholder="至少 12 个字符" value={password} onChange={e=>setPassword(e.target.value)}/></label>
          {register ? <label>确认密码<input type="password" autoComplete="new-password" required minLength={12} placeholder="请再次输入密码" value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)}/></label> : null}
          <button className="settings-button">{busy?'正在连接…':register?'注册并登录':'登录'}</button>
        </fieldset>
      </form> : <div className="task-paired">
        <strong>{view.username} · {view.origin}</strong>
        {view.error?<p role="alert" className="settings-error">{view.error}</p>:null}
        {view.role==='waiting'?<>
          <p>点击下方按钮一键开放本机给同账号的 iPhone 远控（默认全部项目、工作区写入，重启自动保持在线）。</p>
          <div className="remote-host-actions">
            <button type="button" className="settings-button" disabled={busy} onClick={()=>setQuickEnableConfirm(true)}>
              {busy ? '正在开启…' : `一键开启手机远控（${view.default_device || '本机'}）`}
            </button>
          </div>
          <details>
            <summary><ChevronRight size={16}/>在本机接单（高级：自定义名称或仅限单个项目）</summary>
            <form onSubmit={event=>{
              event.preventDefault()
              const trimmedDevice = device.trim()
              if (!trimmedDevice) {
                setError('请输入本机名称。')
                return
              }
              if(!busy && reviewed && (allProjects || selected))void run('receive', allProjects
                ? {device:trimmedDevice,project:'*',all_projects:true,permission:write?'workspace-write':'read-only',reviewed}
                : {device:trimmedDevice,project,fingerprint:selected!.fingerprint,permission:write?'workspace-write':'read-only',reviewed})
            }}>
              <fieldset disabled={busy} onChange={()=>setReviewed(false)}>
                <label>本机名称<input required maxLength={48} value={device} placeholder="例如 办公室 Mac" onChange={e=>setDevice(e.target.value)}/></label>
                <label>接单项目<select required value={project} onChange={e=>{setProject(e.target.value);setWrite(false)}}>
                  <option value="">选择本机项目</option>
                  <option value="*">全部项目（允许远端切换与新建项目）</option>
                  {view.projects?.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
                </select></label>
                {allProjects ? <p className="settings-hint">远端设备（如 iPhone 版 NEXUS）可自由切换本机全部已添加项目，并可在电脑目录中新建项目。</p> : selected?.folders.map(f=><code key={f.path}>{f.path}</code>)}
                <label>任务权限<select value={write?'write':'read'} onChange={e=>setWrite(e.target.value==='write')}>
                  <option value="read">只读</option><option value="write">工作区写入</option>
                </select></label>
              </fieldset>
              <label className="task-consent"><input type="checkbox" disabled={busy} checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/>
                {allProjects
                  ? '允许同账号的其他设备访问本机全部项目、新建项目目录、使用本机模型额度并读取答复。登录有效期间重启后继续接单。'
                  : '允许同账号的其他电脑在以上项目自动启动任务、使用本机模型额度并读取答复。登录有效期间重启后继续接单。'}</label>
              <button className="settings-button" disabled={busy||!reviewed||(!allProjects && !selected)}>开启接单</button>
            </form>
          </details>
        </> : view.target ? <>
          <strong>{view.role==='sender'?'发现已开启远控的电脑':'已开启本机远控'} · {view.target.device} · {view.target.name}（{view.target.permission==='read-only'?'只读':'工作区写入'}）</strong>
          <p>{view.role==='sender'?'在聊天输入框点击「本机」，选择这台电脑。':'请保持 Nexus 运行。手机端可直接同步项目与对话、继续聊天、新建项目、审批操作或停止任务。'}</p>
        </> : null}
        {confirm?<p>{confirm==='logout'?'退出登录后将注销当前中转账号并停止本机远控接单，重新使用需再次登录；已启动的本地任务仍会继续运行。':'关闭远控后手机端将暂时断开连接，中转账号仍保持登录以便随时重新开启；已启动的任务仍会继续运行。'}</p>:null}
        <div className="remote-host-actions">
          {confirm?<><button type="button" className="settings-button" disabled={busy} onClick={()=>setConfirm(undefined)}>取消</button>
            <button type="button" className="settings-button settings-button--danger" disabled={busy} onClick={()=>void run(confirm)}>{confirm==='logout'?'确认退出':'确认关闭'}</button></>:<>
            {view.role==='sender'?<button type="button" className="settings-button" disabled={busy} onClick={()=>void run('test')}>测试连接</button>:null}
            {view.role==='receiver'?<button type="button" className="settings-button" disabled={busy} onClick={()=>setConfirm('disable')}>关闭远控</button>:null}
            <button type="button" className="settings-button" disabled={busy} onClick={()=>setConfirm('logout')}>退出登录</button>
          </>}
        </div>
      </div>}
      {notice?<p role="status">{notice}</p>:null}
      {error?<p className="settings-error" role="alert">{error}</p>:null}
    </div>
    <ConfirmDialog
      open={quickEnableConfirm}
      title="确认一键开启全项目写权限远控？"
      message={`即将以工作区写入权限将“${view&&view.role!=='off'?view.default_device||'本机':'本机'}”的全部项目开放给同账号远端设备。`}
      detail="风险提示：远端设备（如 iPhone）可切换本机所有项目、新建项目目录、修改工作区文件并消耗本机模型额度，且应用重启后自动保持在线。如需限制为单个项目或只读，请改用下方「高级」配置。"
      confirmLabel="确认开启远控"
      danger
      busy={busy}
      onCancel={()=>setQuickEnableConfirm(false)}
      onConfirm={()=>{setQuickEnableConfirm(false);void run('quick_receive',{permission:'workspace-write'})}}
    />
  </section>
}
