import {useEffect, useRef, useState} from 'react'
import {ChevronDown, Laptop, Monitor, WifiOff} from 'lucide-react'
import {ActionMenu, DialogSurface} from './InteractionSurface'
import type {DevScope} from '../lib/developer'
import './ExecutionDevice.css'

import type {Destination} from '../types'
type Devices = {online:Destination|null; selected:Destination|null}

function projectScope({target}:Destination) {
  return [target.name,target.permission==='read-only'?'只读':'工作区写入'].join(' · ')
}

export function useExecutionDevice({projectId,threadId}:DevScope) {
  const enabled=!!window.workbenchDesktop && location.host==='workbench' && !threadId?.startsWith('nexus-')
  const [devices,setDevices]=useState<Devices>({online:null,selected:null})
  const [loading,setLoading]=useState(enabled)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const version=useRef(0)
  async function request(action:string, fields:object={}) {
    const res=await fetch('/api/nexus-tasks',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action,thread_id:threadId,workspace_id:projectId,...fields}),signal:AbortSignal.timeout(10000)})
    const result=await res.json()
    if(!res.ok || !('selected' in result))throw Error(result.detail||'无法确认执行设备')
    return result as Devices
  }
  useEffect(()=>{
    if(!enabled || saving)return
    let pending=false
    const refresh=async()=>{
      if(pending||document.hidden)return
      pending=true
      const id=++version.current
      try {
        const next=await request('devices')
        if(id!==version.current)return
        setDevices(old=>threadId?next:{online:next.online,selected:old.selected})
        setLoading(false)
        setError('')
      } catch {
        if(id===version.current){
          setDevices(old=>({...old,online:null}))
          setError('无法确认设备状态，正在重新连接…')
        }
      } finally {pending=false}
    }
    void refresh()
    const timer=setInterval(refresh,4000)
    document.addEventListener('visibilitychange',refresh)
    return ()=>{version.current++;clearInterval(timer);document.removeEventListener('visibilitychange',refresh)}
  },[enabled,saving,threadId,projectId])
  const {selected,online}=devices
  const offline=!!selected && selected.pair_id!==online?.pair_id
  async function select(next:Destination|null) {
    if(saving||loading||next?.pair_id===selected?.pair_id)return
    if(!threadId){setDevices(old=>({...old,selected:next}));return}
    version.current++
    setSaving(true)
    try{
      setDevices(await request('select',{pair_id:next?.pair_id??null,previous:selected?.pair_id??null}))
      setError('')
    }catch(e){setError(String(e))}
    finally{setSaving(false)}
  }
  return {enabled,selected,online,offline,select,loading,saving,error,blocked:loading||saving||offline}
}

export function ExecutionDevice({device,disabled}:{device:ReturnType<typeof useExecutionDevice>;disabled:boolean}) {
  const {selected,online,offline,select,loading,saving}=device
  if(!device.enabled||(!selected&&!online))return null
  const Icon=offline?WifiOff:selected?Monitor:Laptop
  const name=loading?'连接中':selected?.target.device||'本机'
  return <ActionMenu className={'mode-button device-picker'+(selected?' device-picker--remote':'')}
    label={'执行设备：'+name+(offline?'（离线）':'')} disabled={disabled||saving||loading}
    actions={[
      {id:'local',label:'本机',icon:<Laptop size={15}/>,checked:!selected,onSelect:()=>void select(null)},
      ...(offline?[{id:'offline',label:selected!.target.device,detail:'离线或授权已更换',icon:<WifiOff size={15}/>,disabled:true,checked:true,onSelect:()=>{}}]:[]),
      ...(online?[{id:online.pair_id,label:online.target.device,detail:projectScope(online),icon:<Monitor size={15}/>,checked:selected?.pair_id===online.pair_id,onSelect:()=>void select(online)}]:
        !selected?[{id:'empty',label:'暂无接单电脑',detail:'在另一台电脑的设置「远控与主机」中开启接单',disabled:true,onSelect:()=>{}}]:[])
    ]}>
    <Icon size={15}/><span>{name}</span><ChevronDown size={12}/>
  </ActionMenu>
}

export function RemoteReview({destination,text,disabled,onCancel,onConfirm}:{
  destination:Destination;text:string;disabled:boolean;onCancel:()=>void;onConfirm:()=>void
}) {
  return <DialogSurface open title="发送到远程设备" onClose={onCancel} className="device-review">
    <strong>{destination.target.device} · {projectScope(destination)}</strong>
    <p>仅发送以下文字。接单电脑会用自己的模型新建任务，历史消息和本机文件不会发送。</p>
    <pre>{text}</pre>
    <footer><button className="settings-button" onClick={onCancel}>取消</button>
      <button className="settings-button" disabled={disabled} onClick={onConfirm}>确认发送</button></footer>
  </DialogSurface>
}
