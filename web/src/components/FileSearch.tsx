import {useEffect,useRef,useState,type ReactNode} from 'react'
import {FileSearch as SearchIcon} from 'lucide-react'
import {DialogSurface} from './InteractionSurface'
import {FileIcon} from './FileTree'
import {devApi,type DevScope} from '../lib/developer'
import {formatError} from '../lib/errors'
type Match={path:string;line:number;column:number;end_column:number;text:string}

function highlightMatch(match:Match,query:string):ReactNode{
  const text=match.text||''
  let start=Math.max(0,(match.column||1)-1)
  let end=match.end_column&&match.end_column>match.column?match.end_column-1:start+query.trim().length
  if(start>=text.length||end<=start||end>text.length){
    const needle=query.trim()
    if(!needle)return text
    const found=text.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase())
    if(found<0)return text
    start=found
    end=found+needle.length
  }
  return <>{text.slice(0,start)}<mark className="file-search-highlight">{text.slice(start,end)}</mark>{text.slice(end)}</>
}

export function FileSearch({open,scope,onClose,onOpen}:{open:boolean;scope:DevScope;onClose:()=>void;onOpen:(path:string,pinned?:boolean,line?:number,column?:number)=>void}){
 const [query,setQuery]=useState(''),[mask,setMask]=useState(''),[matches,setMatches]=useState<Match[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[limited,setLimited]=useState(false),[index,setIndex]=useState(0)
 const input=useRef<HTMLInputElement>(null),results=useRef<HTMLDivElement>(null),identity=JSON.stringify([scope.projectId,scope.threadId])
 const alive=useRef(true);useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
 useEffect(()=>{if(open)input.current?.focus()},[open])
 useEffect(()=>{if(!open||!query.trim()){setMatches([]);setBusy(false);setError('');return}const abort=new AbortController();setBusy(true);setError('');const timer=setTimeout(()=>{void devApi(scope,'files/search',{signal:abort.signal},{kind:'content',q:query,glob:mask,limit:'100'}).then(value=>{if(!abort.signal.aborted){setMatches(value.results);setLimited(value.limited);setIndex(0)}}).catch(error=>{if(!abort.signal.aborted){setMatches([]);setError(formatError(error))}}).finally(()=>{if(!abort.signal.aborted)setBusy(false)})},220);return()=>{abort.abort();clearTimeout(timer)}},[open,identity,query,mask ])
 function choose(match:Match){onClose();requestAnimationFrame(()=>{if(alive.current)onOpen(match.path,true,match.line,match.column)})}
 function onDialogKeyDown(e:React.KeyboardEvent){
  if(!matches.length)return
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){
   e.preventDefault()
   const next=Math.max(0,Math.min(matches.length-1,index+(e.key==='ArrowDown'?1:-1)))
   setIndex(next)
   results.current?.querySelectorAll('button')[next]?.scrollIntoView({block:'nearest'})
  }else if(e.key==='Enter'&&!(e.target instanceof HTMLButtonElement)&&matches[index]){
   e.preventDefault()
   choose(matches[index])
  }
 }
 return <DialogSurface open={open} title="在文件中搜索" onClose={onClose} className="file-search-dialog"><div className="file-search-body" onKeyDown={onDialogKeyDown}><div className="file-search-fields"><div className="file-search-query"><SearchIcon size={18}/><input ref={input} aria-label="搜索文件内容" placeholder="搜索文件内容…" value={query} onChange={e=>setQuery(e.target.value)}/></div><input aria-label="搜索文件掩码" placeholder="文件掩码（例如 *.ts 或 src/**）" value={mask} onChange={e=>setMask(e.target.value)}/></div><p className="file-search-summary" role="status">{busy?'正在搜索…':query.trim()?`${matches.length}${limited?'＋':''} 个匹配${limited?' · 结果已限制，请缩小范围':''}`:'输入内容，搜索当前工作区文件'}</p>{error?<p role="alert" className="dev-error">{error}</p>:null}<div ref={results} className="file-search-results">{matches.map((match,i)=><button key={`${match.path}:${match.line}:${match.column}`} type="button" className={i===index?'selected':''} onMouseEnter={()=>setIndex(i)} onClick={()=>choose(match)}><span><FileIcon path={match.path}/><strong>{match.path}</strong><small>{match.line}:{match.column}</small></span><code>{highlightMatch(match,query)}</code></button>)}</div></div></DialogSurface>
}
