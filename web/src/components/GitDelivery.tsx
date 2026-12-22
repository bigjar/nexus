import {useEffect,useState} from 'react'
import {PromptDialog} from './InteractionSurface'
import {devApi,devBody,type DevScope} from '../lib/developer'
import {formatError} from '../lib/errors'
type Receipt={id:string;status:string;error?:string;output?:string;after?:{head:string}}
type Preview={digest:string;request:{action:string;message?:string;branch?:string;remote?:string};state:{head:string;branch:string;staged:string;remotes:string[]};effect:string}
export function GitDelivery({scope,root,disabled,embedded=false,onChange}:{scope:DevScope;root:string;disabled?:boolean;embedded?:boolean;onChange:()=>void}){
 const [action,setAction]=useState('commit'),[message,setMessage]=useState(''),[branch,setBranch]=useState(''),[remote,setRemote]=useState('origin'),[preview,setPreview]=useState<Preview|null>(null),[operation,setOperation]=useState(''),[reviewed,setReviewed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[receipts,setReceipts]=useState<Receipt[]>([])
 const [head,setHead]=useState(''),[resolvingId,setResolvingId]=useState<string|null>(null)
 const refresh=()=>devApi(scope,'git/delivery').then(v=>{setReceipts(v.operations.slice(-10).reverse());setHead(v.state.head)})
 useEffect(()=>{setPreview(null);setReceipts([]);setResolvingId(null);void refresh().catch(()=>{})},[scope.projectId,scope.threadId,root])
 const reset=()=>{setPreview(null);setReviewed(false);setError('')}
 async function inspect(){setBusy(true);setError('');try{setPreview(await devApi(scope,'git/delivery/preview',devBody(scope,{root,action,message,branch,remote})));setOperation(crypto.randomUUID());setReviewed(false)}catch(e){setError(formatError(e))}finally{setBusy(false)}}
 async function apply(){if(!preview||!reviewed)return;setBusy(true);setError('');try{const r=await devApi(scope,'git/delivery',devBody(scope,{root,...preview.request,digest:preview.digest,operation_id:operation,reviewed:true}));if(r.status!=='completed')setError(`操作 ${r.id} 结果需核对：${r.error||r.status}。请检查本机Git或远端状态，禁止直接重复提交。`);setPreview(null);setReviewed(false);await refresh();onChange()}catch(e){setError(formatError(e))}finally{setBusy(false)}}
 async function resolve(id:string,note:string){if(!note.trim())return;setBusy(true);try{await devApi(scope,'git/delivery/resolve',devBody(scope,{root,operation_id:id,observed_head:head,reviewed:true,note}));setResolvingId(null);await refresh();setError('')}catch(e){setError(formatError(e))}finally{setBusy(false)}}
 const body=<>
  <fieldset disabled={busy||disabled||!root}><label>操作 <select aria-label="Git交付操作" value={action} onChange={e=>{setAction(e.target.value);reset()}}><option value="commit">提交已暂存内容</option><option value="branch">创建并切换分支</option><option value="checkout">切换现有分支</option><option value="push">推送当前提交</option></select></label>{action==='commit'?<label>提交说明<textarea aria-label="Git提交说明" value={message} onChange={e=>{setMessage(e.target.value);reset()}} maxLength={10000}/></label>:<label>分支名称<input aria-label="Git交付分支" value={branch} onChange={e=>{setBranch(e.target.value);reset()}} placeholder="codex/feature"/></label>}{action==='push'?<label>已配置远端<input aria-label="Git推送远端" value={remote} onChange={e=>{setRemote(e.target.value);reset()}}/></label>:null}<button type="button" onClick={()=>void inspect()}>预览操作</button>{preview?<div><p>{preview.effect}</p><p>HEAD：{preview.state.head} · {preview.state.branch||'detached'}</p><pre>{preview.state.staged||'无暂存差异'}</pre><label><input type="checkbox" checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/>已核对本次操作</label><button type="button" disabled={!reviewed} onClick={()=>void apply()}>执行已核对操作</button></div>:null}</fieldset>
  {error?<p role="alert">{error}</p>:null}
  {receipts.length?<details><summary>操作回执</summary>{receipts.map(r=><p key={r.id}><code>{r.id}</code> · {r.status} {r.after?.head?.slice(0,12)} {r.error}{r.status==='unknown'||r.status==='executing'?<button type="button" disabled={busy} onClick={()=>setResolvingId(r.id)}>核对后解除暂停</button>:null}</p>)}</details>:null}
  <PromptDialog
   open={!!resolvingId}
   title="核对操作状态"
   description={`请先核对本机 Git 与远端实际结果。当前 HEAD：${head||'未知'}。此操作只确认状态，不重放 Git 命令。`}
   label="核对结论"
   placeholder="例如：已确认提交已写入远端或未生效"
   multiline
   confirmLabel="确认解除暂停"
   busy={busy}
   onCancel={()=>setResolvingId(null)}
   onSubmit={note=>{if(resolvingId)void resolve(resolvingId,note)}}
  />
 </>
 return embedded?<div className="git-delivery git-delivery--embedded">{body}</div>:<details className="git-delivery"><summary>提交、分支与推送</summary>{body}</details>
}
