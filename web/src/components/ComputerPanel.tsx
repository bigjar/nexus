import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react'
import {ConfirmDialog} from './InteractionSurface'
import {formatError} from '../lib/errors'
import {currentVoiceScope,VOICE_ACTIVE_EVENT,VOICE_SCREEN_EVENT} from '../lib/voice-session'
import './ComputerPanel.css'

type Snapshot={
  app_id:string
  window_id:number
  revision:string
  title?:string
  observed_at?:string
  ax_text?:string
  point_width?:number
  point_height?:number
  windows?:{window_id:number;title:string}[]
  screenshot?:{data:string;mime_type:string;width:number;height:number}
}
type AppEntry={app_id:string;name:string;frontmost?:boolean}
type Panel={
  available:boolean
  busy?:boolean
  uncertain?:boolean
  can_acknowledge?:boolean
  permissions?:{accessibility?:boolean;screen_capture?:boolean;pid?:number;helper_bundle_path?:string}
  apps?:AppEntry[]
  allowed_apps?:string[]
  session_apps?:string[]
  always_apps?:{app_id:string;name:string}[]
  snapshot?:Snapshot
}

const SELF_BUNDLE_ID='com.nexus.workbench'

export function ComputerPanel({threadId,workspaceId,running,onClose,onReference}:{
  threadId:string|null
  workspaceId:string
  running:boolean
  onClose:()=>void
  onReference:(text:string,attachments?:{id:string}[])=>void
}) {
  const [state,setState]=useState<Panel>({available:false})
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [pending,setPending]=useState(false)
  const [pendingOp,setPendingOp]=useState('')
  const [selected,setSelected]=useState('')
  const [selectedWindow,setSelectedWindow]=useState('')
  const [voiceScope,setVoiceScope]=useState(currentVoiceScope)
  const [shown,setShown]=useState('')
  const [clock,setClock]=useState(Date.now())
  const [voiceNotice,setVoiceNotice]=useState('')
  const [copiedPath,setCopiedPath]=useState(false)
  const [alwaysConfirmApp,setAlwaysConfirmApp]=useState<{app_id:string;name:string}|null>(null)
  const image=useRef<HTMLImageElement>(null)
  const automaticAttempts=useRef(new Set<string>())

  const runningApps=useMemo(()=>state.apps??[],[state.apps])
  const selectableApps=useMemo(
    ()=>runningApps.filter(app=>app.app_id!==SELF_BUNDLE_ID||app.app_id===selected),
    [runningApps,selected]
  )
  const runningMap=useMemo(()=>{
    const map=new Map<string,AppEntry>()
    for(const app of runningApps)map.set(app.app_id,app)
    return map
  },[runningApps])
  const frontmostTarget=useMemo(
    ()=>runningApps.find(app=>app.frontmost&&app.app_id!==SELF_BUNDLE_ID),
    [runningApps]
  )

  const snapshot=state.snapshot?.app_id===selected?state.snapshot:undefined
  const alwaysAllowed=Boolean(selected&&state.always_apps?.some(app=>app.app_id===selected))
  const sessionAllowed=Boolean(selected&&state.session_apps?.includes(selected))
  const isSelectedAllowed=Boolean(selected&&state.allowed_apps?.includes(selected))
  const locked=running||state.busy||pending
  const axGranted=state.permissions?.accessibility===true
  const screenGranted=state.permissions?.screen_capture===true
  const missing=state.permissions?.accessibility===false
    ?'accessibility'
    :state.permissions?.screen_capture===false
      ?'screen_capture'
      :null
  const missingCount=(state.permissions?.accessibility===false?1:0)+(state.permissions?.screen_capture===false?1:0)
  const voiceActive=voiceScope?.projectId===workspaceId&&voiceScope.threadId===threadId
  const imageUrl=snapshot?.screenshot?`data:${snapshot.screenshot.mime_type};base64,${snapshot.screenshot.data}`:undefined
  const screenFresh=Boolean(snapshot?.observed_at&&Date.parse(snapshot.observed_at)<=clock&&clock-Date.parse(snapshot.observed_at)<=30000)

  const selectedName=useMemo(()=>{
    if(!selected)return ''
    return runningMap.get(selected)?.name
      ||state.always_apps?.find(app=>app.app_id===selected)?.name
      ||selected
  },[selected,runningMap,state.always_apps])

  const headerStatus=state.uncertain
    ?{tone:'warn',label:'待核对'}
    :state.busy
      ?{tone:'info',label:'操作中'}
      :missing
        ?{tone:'warn',label:'需授权'}
        :state.available
          ?{tone:'ok',label:'已就绪'}
          :null

  useEffect(()=>{
    const listener=()=>setVoiceScope(currentVoiceScope())
    window.addEventListener(VOICE_ACTIVE_EVENT,listener)
    const timer=setInterval(()=>{if(!document.hidden)setClock(Date.now())},1000)
    return()=>{window.removeEventListener(VOICE_ACTIVE_EVENT,listener);clearInterval(timer)}
  },[])

  useLayoutEffect(()=>{
    if(imageUrl&&image.current?.complete&&image.current.naturalWidth&&image.current.currentSrc===imageUrl)setShown(snapshot!.revision)
    else setShown('')
  },[imageUrl,snapshot?.revision])

  useEffect(()=>{
    if(!threadId)return
    let alive=true,controller:AbortController|undefined,timer:number|undefined
    const poll=async()=>{
      if(!alive||document.hidden){timer=undefined;return}
      controller=new AbortController()
      try{
        const r=await fetch(`/api/computer/${encodeURIComponent(threadId)}?${new URLSearchParams({workspace_id:workspaceId})}`,{signal:controller.signal,cache:'no-store'})
        const v=await r.json()
        if(!r.ok||v.ok===false)throw Error(v.detail||v.error)
        if(alive){setState(v.result);setError('')}
      }catch(e){
        if(alive&&!controller.signal.aborted)setError(formatError(e,'桌面服务不可用'))
      }finally{
        if(alive&&!document.hidden)timer=window.setTimeout(poll,1500)
      }
    }
    const onVisibility=()=>{
      if(!alive)return
      if(document.hidden){clearTimeout(timer);timer=undefined;controller?.abort()}
      else{clearTimeout(timer);timer=undefined;setClock(Date.now());void poll()}
    }
    document.addEventListener('visibilitychange',onVisibility)
    if(!document.hidden)void poll()
    return()=>{alive=false;document.removeEventListener('visibilitychange',onVisibility);controller?.abort();clearTimeout(timer)}
  },[threadId,workspaceId])

  useEffect(()=>{
    if(!threadId||!state.available||locked||!missing)return
    const key=`${state.permissions?.pid??'helper'}:${missing}`
    if(automaticAttempts.current.has(key))return
    automaticAttempts.current.add(key)
    void action('permissions',{automatic:true})
  },[threadId,workspaceId,state.available,state.permissions?.pid,missing,locked])

  async function action(operation:string,extra:Record<string,unknown>={},successNotice='') {
    if(!threadId||locked)return
    setPending(true);setPendingOp(operation);setError('');setNotice('')
    try{
      const response=await fetch(`/api/computer/${encodeURIComponent(threadId)}/${operation}`,{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({workspace_id:workspaceId,...extra})
      })
      const value=await response.json()
      if(!response.ok||value.ok===false)throw Error(value.detail||value.error||'桌面操作失败')
      if(operation==='snapshot')setState(s=>({...s,snapshot:value.result}))
      const r=await fetch(`/api/computer/${encodeURIComponent(threadId)}?${new URLSearchParams({workspace_id:workspaceId})}`,{cache:'no-store'})
      const v=await r.json()
      if(!r.ok||v.ok===false)throw Error(v.detail||v.error)
      if(operation==='restart'&&missing){
        const nextPid=v.result?.permissions?.pid??'helper'
        automaticAttempts.current.add(`${nextPid}:${missing}`)
      }
      setState(v.result)
      if(successNotice)setNotice(successNotice)
    }catch(e){
      setError(formatError(e,'桌面操作失败'))
    }finally{
      setPending(false);setPendingOp('')
    }
  }

  async function reference() {
    if(!threadId||!snapshot?.screenshot)return
    setPending(true);setPendingOp('reference');setError('')
    try{
      const r=await fetch(`/api/computer/${encodeURIComponent(threadId)}/reference`,{
        method:'POST',
        headers:{'content-type':'application/json'},
        body:JSON.stringify({workspace_id:workspaceId,app_id:snapshot.app_id,window_id:snapshot.window_id,revision:snapshot.revision})
      })
      const v=await r.json()
      if(!r.ok)throw Error(v.detail||'无法引用画面')
      onReference(
        v.context||`请参考已冻结的桌面截图：应用 ${snapshot.app_id}，窗口 ${snapshot.window_id}，版本 ${snapshot.revision}。此图片是历史快照；操作前重新核对当前现场。`,
        (v.attachments||[v.attachment]).map((item:{id:string})=>({id:item.id}))
      )
    }catch(e){
      setError(formatError(e))
    }finally{
      setPending(false);setPendingOp('')
    }
  }

  async function voiceReference() {
    if(!threadId||!snapshot||shown!==snapshot.revision||!voiceActive||!screenFresh)return
    setPending(true);setPendingOp('voice');setError('')
    try{
      const r=await fetch(`/api/computer/${encodeURIComponent(threadId)}/reference`,{
        method:'POST',
        headers:{'content-type':'application/json'},
        body:JSON.stringify({workspace_id:workspaceId,app_id:snapshot.app_id,window_id:snapshot.window_id,revision:snapshot.revision,for_voice:true})
      })
      const v=await r.json()
      if(!r.ok||v.ok===false)throw Error(v.detail||'无法引用语音画面')
      if(!v.source?.observed_at||!v.source?.expires_at)throw Error('语音画面缺少可信短时效绑定')
      window.dispatchEvent(new CustomEvent(VOICE_SCREEN_EVENT,{
        detail:{
          projectId:workspaceId,
          threadId,
          attachment:{id:v.attachment.id},
          attachments:(v.attachments||[v.attachment]).map((item:{id:string})=>({id:item.id})),
          context:v.context,
          source:v.source
        }
      }))
      setVoiceNotice('已加入当前聊天的下一语音轮；不自动刷新或抓取其他应用。')
    }catch(err){
      setError(formatError(err))
    }finally{
      setPending(false);setPendingOp('')
    }
  }

  function selectApp(appId:string) {
    setSelected(appId)
    setSelectedWindow('')
  }

  async function copyHelperPath() {
    const path=state.permissions?.helper_bundle_path
    if(!path||!navigator.clipboard)return
    try{
      await navigator.clipboard.writeText(path)
      setCopiedPath(true)
      window.setTimeout(()=>setCopiedPath(false),1800)
    }catch{
      /* clipboard may be unavailable in headless tests */
    }
  }

  const sessionOnlyApps=useMemo(
    ()=>(state.session_apps??[]).filter(id=>!state.always_apps?.some(a=>a.app_id===id)),
    [state.session_apps,state.always_apps]
  )
  const selectedIsOfflineAlways=Boolean(selected&&alwaysAllowed&&!runningMap.has(selected))

  return <aside className="computer-panel" aria-label="原生桌面面板">
    <header className="computer-panel__header">
      <div className="computer-panel__title">
        <svg className="computer-panel__icon" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="1.5" y="2.5" width="13" height="9" rx="1.75" stroke="currentColor" strokeWidth="1.35"/>
          <path d="M5.5 13.5h5M8 11.5v2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round"/>
        </svg>
        <strong>原生桌面</strong>
        {headerStatus?<span className={`computer-badge computer-badge--${headerStatus.tone}`}>{headerStatus.label}</span>:null}
      </div>
      <button type="button" className="computer-icon-btn" aria-label="关闭桌面面板" onClick={onClose}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
        </svg>
      </button>
    </header>

    <div className="computer-panel__body">
      {!threadId?<div className="computer-empty-state">先建立聊天，再为该聊天允许访问应用。</div>
      :!state.available?<div className="computer-empty-state">当前设备的原生桌面服务不可用。此功能需要 macOS 14 或更新版本及已构建的桌面服务。</div>
      :<>
        {error?<div className="computer-banner computer-banner--danger" role="alert">
          <span>{error}</span>
          <button type="button" className="computer-banner__close" aria-label="关闭错误提示" onClick={()=>setError('')}>×</button>
        </div>:null}

        {notice?<div className="computer-banner computer-banner--info" role="status">
          <span>{notice}</span>
          <button type="button" className="computer-banner__close" aria-label="关闭提示" onClick={()=>setNotice('')}>×</button>
        </div>:null}

        {state.busy?<div className="computer-banner computer-banner--info" role="status">
          <span>模型正在使用桌面，等待本轮结束后可修改授权或刷新。</span>
        </div>:null}

        {state.uncertain?<div className="computer-card computer-card--warn" role="status">
          <div className="computer-card__head">
            <strong>需要人工核对</strong>
            <span className="computer-badge computer-badge--warn">桌面已暂停</span>
          </div>
          <p className="computer-muted">上次操作结果未知。请先刷新获授权应用的现场，核对真实结果；确认后可解除桌面暂停。恢复旧运行仍须核对其未知调用证据。</p>
          <button type="button" className="computer-btn computer-btn--primary" disabled={locked||!state.snapshot||!state.can_acknowledge} onClick={()=>void action('acknowledge')}>已核对现场，解除暂停</button>
        </div>:null}

        {/* Card 1: macOS Permissions */}
        <section className={`computer-card ${missing?'computer-card--warn':'computer-card--compact'}`} aria-label="macOS 系统权限">
          {!missing?<>
            <div className="computer-perm-summary">
              <div className="computer-perm-pills">
                <span className="computer-perm-pill computer-perm-pill--ok"><i/>辅助功能：已授权</span>
                <span className="computer-perm-pill computer-perm-pill--ok"><i/>屏幕录制：已授权</span>
              </div>
              <button type="button" className="computer-link-btn" disabled={locked} onClick={()=>void action('permissions')}>申请 macOS 权限</button>
            </div>
          </>:<>
            <div className="computer-card__head">
              <strong>macOS 系统权限</strong>
              <span className="computer-badge computer-badge--warn">缺少 {missingCount} 项</span>
            </div>
            <div className="computer-perm-list" role="status">
              <div className={`computer-perm-row ${axGranted?'is-ok':'is-missing'}`}>
                <span className="computer-perm-row__label"><i/>辅助功能：{axGranted?'已授权':'未授权'}</span>
                {!axGranted?<button type="button" className="computer-mini-btn" disabled={locked} onClick={()=>void action('permissions',{permission:'accessibility'})}>前往设置</button>:<span className="computer-perm-row__done">正常</span>}
              </div>
              <div className={`computer-perm-row ${screenGranted?'is-ok':'is-missing'}`}>
                <span className="computer-perm-row__label"><i/>屏幕录制：{screenGranted?'已授权':'未授权'}</span>
                {!screenGranted?<button type="button" className="computer-mini-btn" disabled={locked} onClick={()=>void action('permissions',{permission:'screen_capture'})}>前往设置</button>:<span className="computer-perm-row__done">正常</span>}
              </div>
            </div>
            <p className="computer-muted">请在系统设置中勾选 <strong>NEXUS Workbench</strong>（及 NEXUS Computer Use），开启后点击「重启助手并重检」。</p>
            <div className="computer-btn-row">
              <button type="button" className="computer-btn computer-btn--primary" disabled={locked} onClick={()=>void action('permissions')}>申请 macOS 权限</button>
              <button type="button" className="computer-btn" disabled={locked} onClick={()=>void action('restart',{},'已重启桌面助手并重新检测权限。')}>{pendingOp==='restart'?'检测中…':'重启助手并重检'}</button>
            </div>
            <details className="computer-details">
              <summary>已开启但仍显示未授权？</summary>
              <div className="computer-details__body">
                <ol className="computer-steps">
                  <li>打开对应系统设置页，确认勾选的是 <strong>NEXUS Workbench</strong>（主程序负责授权归因）。</li>
                  <li>若更新/重装过工作台且开关原本已打开，请先选中旧记录点减号 <strong>「-」移除</strong>，再点 <strong>「+」重新添加</strong> 当前安装版。</li>
                  <li>完成后点击上方「重启助手并重检」；若 macOS 提示重启，请 <code>Cmd+Q</code> 退出并重开工作台。</li>
                </ol>
                {state.permissions?.helper_bundle_path?<div className="computer-path-box">
                  <div className="computer-path-box__head">
                    <span>Computer Use 应用位置</span>
                    <button type="button" className="computer-link-btn" onClick={()=>void copyHelperPath()}>{copiedPath?'已复制':'复制路径'}</button>
                  </div>
                  <code>{state.permissions.helper_bundle_path}</code>
                </div>:null}
              </div>
            </details>
          </>}
        </section>

        {/* Card 2: Authorized Apps (clickable to select & inspect!) */}
        <section className="computer-card" aria-label="始终允许的应用">
          <div className="computer-card__head">
            <strong>已授权的应用</strong>
            <span className="computer-caption">获准后常规操作免确认</span>
          </div>

          {sessionOnlyApps.length>0?<div className="computer-app-group">
            <div className="computer-app-group__label">
              <span>当前聊天</span>
              <span className="computer-caption">退出工作台后失效</span>
            </div>
            <div className="computer-app-list">
              {sessionOnlyApps.map(appId=>{
                const live=runningMap.get(appId)
                const label=live?.name||appId
                const active=selected===appId
                return <div key={appId} className={`computer-app-row ${active?'is-selected':''}`}>
                  <button type="button" className="computer-app-row__select" onClick={()=>selectApp(appId)}>
                    <i className={`computer-dot ${live?'is-live':''}`}/>
                    <span className="computer-app-row__name">{label}</span>
                    <span className="computer-tag">本次聊天</span>
                  </button>
                  <div className="computer-app-row__actions">
                    {live?<button type="button" className="computer-mini-btn" disabled={locked} onClick={()=>{selectApp(appId);void action('snapshot',{app_id:appId})}}>查看</button>:null}
                    <button type="button" className="computer-mini-btn computer-mini-btn--danger" disabled={locked} aria-label={`撤销当前聊天授权 ${label}`} onClick={()=>void action('allow',{app_id:appId,scope:'session',enabled:false})}>撤销</button>
                  </div>
                </div>
              })}
            </div>
          </div>:null}

          <div className="computer-app-group">
            <div className="computer-app-group__label">
              <span>始终允许的应用</span>
              <span className="computer-caption">跨聊天与重启有效</span>
            </div>
            {state.always_apps?.length?<div className="computer-app-list">
              {state.always_apps.map(app=>{
                const live=runningMap.get(app.app_id)
                const label=app.name||app.app_id
                const active=selected===app.app_id
                return <div key={app.app_id} className={`computer-app-row ${active?'is-selected':''}`}>
                  <button type="button" className="computer-app-row__select" onClick={()=>selectApp(app.app_id)}>
                    <i className={`computer-dot ${live?'is-live':''}`}/>
                    <span className="computer-app-row__name">{label}</span>
                    {!live?<span className="computer-tag computer-tag--muted">未运行</span>:null}
                  </button>
                  <div className="computer-app-row__actions">
                    {live?<button type="button" className="computer-mini-btn" disabled={locked} onClick={()=>{selectApp(app.app_id);void action('snapshot',{app_id:app.app_id})}}>查看</button>:null}
                    <button type="button" className="computer-mini-btn computer-mini-btn--danger" disabled={locked} aria-label={`撤销始终允许 ${label}`} onClick={()=>void action('allow',{app_id:app.app_id,scope:'always',enabled:false})}>撤销</button>
                  </div>
                </div>
              })}
            </div>:<p className="computer-empty-inline">尚无始终允许的应用</p>}
          </div>
        </section>

        {/* Card 3: Select / Authorize Running App */}
        <section className="computer-card" aria-label="添加或切换应用">
          <div className="computer-card__head">
            <label htmlFor="computer-app-select" className="computer-card__label">选择运行中的应用</label>
            <button
              type="button"
              className="computer-link-btn"
              disabled={locked||!frontmostTarget}
              title={frontmostTarget?`选择当前活动应用：${frontmostTarget.name}`:'当前无其他前台应用，请从下方列表选择'}
              onClick={()=>{if(frontmostTarget)selectApp(frontmostTarget.app_id)}}
            >选择当前活动应用</button>
          </div>
          <select
            id="computer-app-select"
            className="computer-select"
            aria-label="桌面应用"
            value={selected}
            disabled={locked}
            onChange={e=>selectApp(e.target.value)}
          >
            <option value="">选择正在运行的应用…</option>
            {selectedIsOfflineAlways?<option value={selected}>{selectedName} · 未运行</option>:null}
            {selectableApps.map(app=>{
              const granted=state.allowed_apps?.includes(app.app_id)
              return <option key={app.app_id} value={app.app_id}>
                {app.name}{granted?' ✓ 已授权':''} · {app.app_id}
              </option>
            })}
          </select>
          <div className="computer-btn-row">
            <button
              type="button"
              className={`computer-btn ${sessionAllowed?'computer-btn--subtle':''}`}
              disabled={locked||!selected||alwaysAllowed}
              onClick={()=>void action('allow',{app_id:selected,scope:'session',enabled:!sessionAllowed})}
            >{sessionAllowed?'撤销当前聊天授权':'允许当前聊天'}</button>
            <button
              type="button"
              className={`computer-btn ${alwaysAllowed?'computer-btn--ok':''}`}
              disabled={locked||!selected||alwaysAllowed}
              onClick={()=>{
                const name=runningMap.get(selected)?.name||selected
                setAlwaysConfirmApp({app_id:selected,name})
              }}
            >{alwaysAllowed?'已始终允许':'始终允许'}</button>
          </div>
          <p className="computer-caption">
            {!selected
              ?'点击上方已授权应用，或从列表选择新应用进行授权；所有聊天共用本机桌面。'
              :alwaysAllowed
                ?`「${selectedName}」已始终允许，可直接下方刷新现场。`
                :sessionAllowed
                  ?`「${selectedName}」已获当前聊天临时授权，退出工作台后失效。`
                  :`为「${selectedName}」授予访问权限后即可读取现场与操作。`}
          </p>
        </section>

        {/* Card 4: Live Snapshot & Reference */}
        <section className="computer-card" aria-label="应用现场与引用">
          <div className="computer-card__head">
            <strong>应用现场</strong>
            {selected?<span className="computer-tag">{selectedName}</span>:<span className="computer-caption">未选择应用</span>}
          </div>

          {snapshot?.windows?.length?<div className="computer-window-row">
            <label htmlFor="computer-window-select">应用窗口</label>
            <select
              id="computer-window-select"
              className="computer-select"
              aria-label="桌面窗口"
              disabled={locked}
              value={selectedWindow}
              onChange={e=>setSelectedWindow(e.target.value)}
            >
              <option value="">当前活动窗口</option>
              {snapshot.windows.map(win=><option key={win.window_id} value={win.window_id}>{win.title||`窗口 ${win.window_id}`}</option>)}
            </select>
          </div>:null}

          <div className="computer-btn-row">
            <button
              type="button"
              className="computer-btn computer-btn--primary"
              disabled={locked||!selected||!isSelectedAllowed}
              onClick={()=>void action('snapshot',{app_id:selected,...(selectedWindow?{window_id:Number(selectedWindow)}:{})})}
            >{pendingOp==='snapshot'?'正在抓取…':'刷新应用现场'}</button>
            <button
              type="button"
              className="computer-btn"
              disabled={pending||!snapshot?.screenshot||!selected||!isSelectedAllowed}
              onClick={()=>void reference()}
            >引用到聊天</button>
          </div>

          {voiceActive?<div className="computer-voice-box">
            <button
              type="button"
              className="computer-btn computer-btn--accent"
              disabled={pending||!screenFresh||shown!==snapshot?.revision||!snapshot?.screenshot||!selected||!isSelectedAllowed}
              onClick={()=>void voiceReference()}
            >画面加入下一语音轮</button>
            <p className="computer-caption">语音仅使用您主动选择的已显示授权应用截图，30秒后失效；刷新画面仍需点击“刷新应用现场”。</p>
            {voiceNotice?<p className="computer-voice-notice" role="status">{voiceNotice}</p>:null}
          </div>:null}

          {snapshot?.screenshot?<div className="computer-stage">
            <div className="computer-stage__frame">
              <img
                ref={image}
                alt="获授权原生应用窗口截图"
                src={imageUrl}
                onLoad={()=>{
                  if(image.current?.complete&&image.current.naturalWidth&&image.current.currentSrc===imageUrl)setShown(snapshot.revision)
                }}
              />
            </div>
            {(snapshot.title||snapshot.point_width)?<div className="computer-stage__meta">
              <span>{snapshot.title||`窗口 ${snapshot.window_id}`}</span>
              {snapshot.point_width&&snapshot.point_height?<span>{Math.round(snapshot.point_width)}×{Math.round(snapshot.point_height)}</span>:null}
            </div>:null}
          </div>:selected&&isSelectedAllowed?<div className="computer-stage-empty">
            点击「刷新应用现场」预览「{selectedName}」当前窗口画面
          </div>:null}

          {snapshot?<details className="computer-details">
            <summary>窗口文本</summary>
            <pre className="computer-ax-pre">{snapshot.ax_text||'当前窗口未提供辅助功能文本'}</pre>
          </details>:null}
        </section>
      </>}
    </div>

    <ConfirmDialog
      open={Boolean(alwaysConfirmApp)}
      title="确认始终允许访问此应用？"
      message={alwaysConfirmApp?`即将把“${alwaysConfirmApp.name}”（${alwaysConfirmApp.app_id}）加入始终允许列表。`:''}
      detail="作用域风险提示：此授权对当前工作台下的所有项目与聊天生效，且在重启后仍持续有效；普通操作无需再次确认。你可以随时在“始终允许的应用”中撤销。"
      confirmLabel="确认始终允许"
      danger
      busy={locked}
      onCancel={()=>setAlwaysConfirmApp(null)}
      onConfirm={()=>{
        if(!alwaysConfirmApp)return
        const target=alwaysConfirmApp
        setAlwaysConfirmApp(null)
        void action('allow',{app_id:target.app_id,name:target.name,scope:'always',enabled:true})
      }}
    />
  </aside>
}
