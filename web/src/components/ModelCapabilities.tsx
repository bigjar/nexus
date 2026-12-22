import {useEffect,useRef,useState} from 'react'
import {formatError} from '../lib/errors'
import {ConfirmDialog} from './InteractionSurface'

const labels={text:'文字响应',tools:'函数工具调用',images:'图片读取',streaming:'流式事件',structured:'结构化输出',reasoning:'推理证据'}
type Feature=keyof typeof labels
type Result={status:'unknown'|'verified'|'rejected'|'error';reason:string;checked_at?:string;operation_id?:string}
type Operation={id:string;configuration:string;endpoint:string;model:string;protocol:string;status:string;phase:string;results:Partial<Record<Feature,Result>>;max_requests:number;max_output_tokens:number;created_at:string}
type Matrix={configuration:string;endpoint:string|null;model:string;protocol:string;features:Record<Feature,Result>;operations:Operation[];active?:{id:string;configuration:string}}
const statuses={unknown:'未验证',verified:'样例通过',rejected:'明确拒绝',error:'请求错误'}
const formatReason=(reason?:string)=>!reason||reason==='not_checked'?'尚未检查':reason
async function api<T>(path='',body?:object):Promise<T>{const response=await fetch(`/api/model-capabilities${path}`,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:undefined);const value=await response.json();if(!response.ok)throw Error(value.detail||'能力检查失败');return value}
export function ModelCapabilities({disabled=false,dirty=false,running=false}:{disabled?:boolean;dirty?:boolean;running?:boolean}){
 const [view,setView]=useState<Matrix>(),[selected,setSelected]=useState<Feature[]>(['text','tools','streaming','structured']),[tokens,setTokens]=useState(256),[seconds,setSeconds]=useState(15),[reviewed,setReviewed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[confirmClearPending,setConfirmClearPending]=useState(false),[pending,setPending]=useState(()=>{try{return sessionStorage.getItem('nexus:model-probe-pending')||''}catch{return ''}})
 const live=useRef(true),locked=useRef(false),request=useRef(0)
 const refresh=async()=>{const identity=++request.current,value=await api<Matrix>();if(live.current&&identity===request.current){setView(value);if(pending&&value.operations.some(op=>op.id===pending)){sessionStorage.removeItem('nexus:model-probe-pending');setPending('')}}return value}
 useEffect(()=>{live.current=true;void refresh().catch(e=>{if(live.current)setError(formatError(e,'无法读取能力检查状态'))});return()=>{live.current=false;request.current++}},[])
 useEffect(()=>{if(!view?.active)return;const timer=setInterval(()=>void refresh().catch(e=>{if(live.current)setError(formatError(e,'刷新能力检查状态失败'))}),500);return()=>clearInterval(timer)},[view?.active?.id,pending])
 const perform=async(task:()=>Promise<void>)=>{if(locked.current)return;locked.current=true;setBusy(true);setError('');try{await task()}catch(e){if(live.current)setError(formatError(e,'能力检查失败'))}finally{locked.current=false;if(live.current)setBusy(false)}}
 const start=()=>perform(async()=>{if(!view||!reviewed||!selected.length)return;const id=crypto.randomUUID();sessionStorage.setItem('nexus:model-probe-pending',id);setPending(id);try{await api('/check',{operation_id:id,configuration:view.configuration,features:selected,max_output_tokens:tokens,max_seconds:seconds,reviewed:true});sessionStorage.removeItem('nexus:model-probe-pending');setPending('');setReviewed(false);await refresh()}catch(e){throw Error(`${formatError(e,'能力检查失败')}。检查编号 ${id} 已保留，请先刷新回执，不会自动重发。`)}})
 const disabledHint=running?'当前有任务正在运行，请等待任务结束后再执行能力检查。':dirty?'当前模型配置有未保存的更改，请先点击「保存并使用」后再执行能力检查。':'请先保存配置或等待当前操作结束后再执行能力检查。'
 return <section className="model-capabilities" aria-label="模型能力检查" onKeyDown={event=>{if(event.key==='Enter'&&event.target instanceof HTMLInputElement){event.preventDefault();event.stopPropagation()}}}><h3>显式能力检查</h3><p>只检查已保存的模型与接口。每个选项最多发送一个小样例请求，可能计费；不会执行模型返回的工具，也不会发送聊天、文件或真实图片。通过只代表本次样例，不保证所有参数组合。</p>{disabled?<p>{disabledHint}</p>:null}
 {view?<><p className="capability-target">{view.model||'尚未配置模型'} · {view.protocol} · {view.endpoint||'尚未配置地址'}</p><div className="capability-table-wrap"><table><thead><tr><th>检查项</th><th>状态</th><th>样例证据</th></tr></thead><tbody>{(Object.keys(labels)as Feature[]).map(feature=><tr key={feature}><th scope="row">{labels[feature]}</th><td data-capability-status={view.features[feature]?.status||'unknown'}>{statuses[view.features[feature]?.status||'unknown']}</td><td>{formatReason(view.features[feature]?.reason)}{view.features[feature]?.checked_at?<small>{new Date(view.features[feature].checked_at!).toLocaleString()}</small>:null}</td></tr>)}</tbody></table></div>
 <fieldset disabled={disabled||busy||!!view.active||!!pending}><legend>检查范围与预算</legend><div className="capability-options">{(Object.keys(labels)as Feature[]).map(feature=><label key={feature}><input type="checkbox" aria-label={`检查${labels[feature]}`} checked={selected.includes(feature)} onChange={e=>{setSelected(items=>e.target.checked?[...items,feature]:items.filter(item=>item!==feature));setReviewed(false)}}/><span>{labels[feature]}</span></label>)}</div><div className="capability-budget-grid"><label className="capability-number-field"><span>每项输出上限</span><input aria-label="能力检查输出预算" type="number" min={16} max={512} value={tokens} onChange={e=>{setTokens(Number(e.target.value));setReviewed(false)}}/></label><label className="capability-number-field"><span>每项秒数</span><input aria-label="能力检查时间预算" type="number" min={1} max={30} value={seconds} onChange={e=>{setSeconds(Number(e.target.value));setReviewed(false)}}/></label></div><p className="capability-budget-note">最多 {selected.length} 个请求，所请求的总输出上限 {selected.length*tokens} tokens；输入与图片会另计，整个检查最多90秒。超时或取消后提供商仍可能计费。</p><label className="capability-confirm"><input aria-label="确认能力检查目标与预算" type="checkbox" checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/><span>已核对上述保存目标、检查范围和预算</span></label><div className="capability-actions"><button type="button" className="capability-btn capability-btn--primary" disabled={!reviewed||!selected.length||!view.endpoint} onClick={()=>void start()}>检查所选能力</button></div></fieldset>
 {view.active?<p className="capability-status" role="status">检查阶段：{view.operations.find(op=>op.id===view.active!.id)?.phase||'已排程'} · {view.active.id}<button type="button" className="capability-btn" disabled={busy} onClick={()=>void perform(async()=>{await api(`/${view.active!.id}/cancel`,{});await refresh()})}>取消能力检查</button></p>:null}
 <div className="capability-toolbar"><button type="button" className="capability-btn" disabled={busy} onClick={()=>void perform(async()=>{await refresh()})}>刷新能力矩阵与回执</button></div>{pending?<p className="capability-pending" role="alert">待核对检查编号：{pending}。先刷新回执；结果未知时不会重发。<button type="button" className="capability-btn" onClick={()=>setConfirmClearPending(true)}>人工核对后解除待确认</button></p>:null}
 <details><summary>最近检查回执</summary>{view.operations.map(op=><article key={op.id}><strong>{op.model} · {op.protocol} · {op.status}</strong><p>{op.phase} · {op.id}</p><small>{op.endpoint}</small>{op.configuration!==view.configuration?<p>属于其他保存配置，不作为当前能力证据。</p>:null}<ul>{Object.entries(op.results).map(([feature,result])=><li key={feature}>{labels[feature as Feature]||feature}：{statuses[result!.status]} · {formatReason(result!.reason)}</li>)}</ul></article>)}</details></>:null}{error?<p className="capability-error" role="alert">{error}</p>:null}
 <ConfirmDialog
   open={confirmClearPending}
   title="解除待确认状态"
   message="确认已核对提供商用量和回执，并接受重新发起能力检查可能再次产生计费？"
   detail={`待核对检查编号：${pending}`}
   confirmLabel="确认解除"
   onCancel={()=>setConfirmClearPending(false)}
   onConfirm={()=>{
     try{sessionStorage.removeItem('nexus:model-probe-pending')}catch{/* ignore */}
     setPending('')
     setConfirmClearPending(false)
   }}
 />
 </section>
}
