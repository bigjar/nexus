import { useCallback,useContext,useEffect,useLayoutEffect,useRef,useState } from 'react'
import {ChevronDown,ChevronRight,Copy,Download,ExternalLink,FileDiff,FilePlus2,FileSearch as FileSearchIcon,Folders,FolderOpen,MoreHorizontal,RefreshCw,Save,TextSelect,MessageSquarePlus,X} from 'lucide-react'
import { CodeEditor,type EditorStateCache } from './CodeEditor'
import {ArtifactViewer,artifactPath} from './ArtifactViewer'
import {isHtmlFile} from './HtmlArtifactPreview'
import { useDurableDraft } from '../lib/drafts'
import { devApi, devBody, type DevScope } from '../lib/developer'
import type { Project } from './ProjectFiles'
import {ExternalEditorButton} from './ExternalEditor'
import {ArtifactDraftRecovery} from './ArtifactDraftRecovery'
import {ActionMenu,ConfirmDialog,DialogSurface,PromptDialog} from './InteractionSurface'
import {formatError} from '../lib/errors'
import {FileTree,FileIcon} from './FileTree'
import {MarkdownMessage} from './MarkdownMessage'
import {FileDeliveryContext} from './FileDelivery'
import {FileSearch} from './FileSearch'
import {FilePaneContext} from '../lib/file-pane'
import type {FileEntry} from '../lib/file-tree'
import '../file-panel.css'

type Draft = {path:string;root:string;project_fingerprint?:string;version:string|null;content:string;saved:string;create?:boolean}
type ImageTab = {path:string;name:string;size:number;mimeType:string;url:string;version:string}
type Listing={root:string;project_fingerprint:string;entries:{name:string;path:string;directory:boolean}[];limited?:boolean}
const draftKey=(scope:DevScope)=>`workbench-editor:${scope.projectId}:${scope.threadId||''}`
const emptyEntries:FileEntry[]=[]
const isMarkdown=(path:string)=>/\.(md|markdown)$/i.test(path)
const isImageFile=(path:string)=>/\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(path)
const isSvgFile=(path:string)=>/\.svg$/i.test(path)
const formatByteSize=(bytes:number)=>bytes<1024?`${bytes} B`:bytes<1024*1024?`${(bytes/1024).toFixed(1)} KB`:`${(bytes/(1024*1024)).toFixed(1)} MB`
function resolveDocumentLinkPath(basePath:string,target:string){
  if(target.startsWith('/')||target.startsWith('@root/'))return target
  let rootPrefix='',baseRel=basePath
  if(baseRel.startsWith('@root/')){
    const rest=baseRel.slice('@root/'.length),slash=rest.indexOf('/')
    if(slash<0){rootPrefix=`@root/${rest}`;baseRel=''}else{rootPrefix=`@root/${rest.slice(0,slash)}`;baseRel=rest.slice(slash+1)}
  }
  const baseDir=baseRel.includes('/')?baseRel.slice(0,baseRel.lastIndexOf('/')):''
  const stack=baseDir?baseDir.split('/').filter(s=>s&&s!=='.'):[]
  for(const segment of target.split('/')){
    if(!segment||segment==='.')continue
    if(segment==='..'){if(stack.length)stack.pop()}else stack.push(segment)
  }
  const joined=stack.join('/')
  return rootPrefix?`${rootPrefix}/${joined}`:joined
}
function SvgImagePreview({content,name}:{content:string;name:string}){
  const [url,setUrl]=useState<string|null>(null)
  useEffect(()=>{
    const blobUrl=URL.createObjectURL(new Blob([content],{type:'image/svg+xml;charset=utf-8'}))
    setUrl(blobUrl)
    return()=>{URL.revokeObjectURL(blobUrl)}
  },[content])
  return <article className="image-file-preview" aria-label="图片预览">{url?<div className="image-file-stage"><img src={url} alt={name}/></div>:null}</article>
}
function validateRelativePath(raw:string,label='路径'){
  const trimmed=raw.trim()
  if(!trimmed)return `请输入${label}`
  if(trimmed.startsWith('/')||trimmed.endsWith('/')||trimmed.startsWith('\\')||trimmed.endsWith('\\'))return `${label}不能以 / 开头或结尾`
  if(trimmed.includes('\\'))return '请使用 / 作为路径分隔符'
  if(trimmed.split('/').some(segment=>segment===''||segment==='.'||segment==='..'))return `${label}不能包含 ..、. 或空目录段`
  return ''
}
let lastTreeWidth=250
function restore(scope:DevScope):Draft[]{try{return JSON.parse(sessionStorage.getItem(draftKey(scope))||'[]')}catch{return []}}
export function FileEditor({project,threadId,disabled,visible,onReference,onDirty,openRequest,onReview=()=>{}}: {project:Project;threadId:string|null;disabled:boolean;visible:boolean;onReference:(path:string)=>void;onDirty:(dirty:boolean)=>void;openRequest?:{path:string;nonce:number;line?:number;column?:number};onReview?:(path?:string)=>void}) {
  const scope={projectId:project.id,threadId}
  const scopeIdentity=JSON.stringify([project.id,threadId]),scopeOwner=useRef(scopeIdentity);scopeOwner.current=scopeIdentity
  const [markdownSource,setMarkdownSource]=useState<string|null>(null)
  const [svgSource,setSvgSource]=useState<string|null>(null)
  const [markdownTreeVisible,setMarkdownTreeVisible]=useState(false)
  const [htmlTreeVisible,setHtmlTreeVisible]=useState(false)
  const [slidesTreeVisible,setSlidesTreeVisible]=useState(false)
  const [selection,setSelection]=useState({fromLine:1,toLine:1,fromColumn:1,toColumn:1})
  const [artifactTabs,setArtifactTabs]=useState<string[]>([]),[imageTabs,setImageTabs]=useState<Record<string,ImageTab>>({}),[imageDimensions,setImageDimensions]=useState<Record<string,{width:number;height:number}>>({}),[dirtyArtifacts,setDirtyArtifacts]=useState<Set<string>>(()=>new Set()),[externalPath,setExternalPath]=useState<string|null>(null)
  const imageUrlsRef=useRef<Map<string,string>>(new Map())
  useEffect(()=>()=>{for(const url of imageUrlsRef.current.values())URL.revokeObjectURL(url);imageUrlsRef.current.clear()},[])
  const setArtifactDirty=useCallback((dirty:boolean,path:string)=>{
    setDirtyArtifacts(current=>{
      if(current.has(path)===dirty)return current
      const next=new Set(current)
      if(dirty)next.add(path)
      else next.delete(path)
      return next
    })
  },[])
  const [folder,setFolder]=useState('.'),[listing,setListing]=useState<Listing|null>(null)
  const {value:drafts,setValue:setDrafts,loading:draftLoading,status:draftStatus,reload:reloadDraft}=useDurableDraft<Draft[]>(scope,'editor',()=>restore(scope))
  const [selected,setSelected]=useState<string|null>(()=>restore(scope)[0]?.path||null),[error,setError]=useState(''),[saveFailed,setSaveFailed]=useState(false),[notice,setNotice]=useState(''),[mutating,setBusy]=useState(false),[readBusy,setReadBusy]=useState(false),[refresh,setRefresh]=useState(0)
  const [texDialogOpen,setTexDialogOpen]=useState(false)
  const [reloadConfirmOpen,setReloadConfirmOpen]=useState(false)
  const [pendingClose,setPendingClose]=useState<{paths:string[];dirtyCodePaths:string[];dirtyArtifactPaths:string[]}|null>(null)
  const artifact=selected&&artifactTabs.includes(selected)?selected:null
  const artifactDirty=dirtyArtifacts.size>0
  const retainedPaths=useRef(new Set<string>());retainedPaths.current=new Set(drafts.map(d=>d.path))
  const stateCache=useRef<EditorStateCache>({states:new Map(),retain:path=>retainedPaths.current.has(path)})
  useEffect(()=>{for(const path of stateCache.current.states.keys())if(!retainedPaths.current.has(path))stateCache.current.states.delete(path)},[drafts])
  const [tabOrder,setTabOrder]=useState(()=>restore(scope).map(draft=>draft.path))
  const busy=mutating||readBusy
  const [newPath,setNewPath]=useState(''),[creating,setCreating]=useState(false),[newPathTouched,setNewPathTouched]=useState(false)
  const publish=useContext(FilePaneContext),[preview,setPreview]=useState<string|null>(null),[treeVisible,setTreeVisible]=useState(()=>restore(scope).length?localStorage.getItem('nexus:file-tree-open')!=='false':true),[treeWidth,setTreeWidth]=useState(lastTreeWidth),[searchOpen,setSearchOpen]=useState(false),[externalOpen,setExternalOpen]=useState(false)
  const [reveal,setReveal]=useState<{path:string;line:number;column:number;nonce:number}>(),[navigate,setNavigate]=useState<{path:string;nonce:number}|null>(null)
  const openGeneration=useRef(0)
  const treeDrag=useRef<{pointer:number;x:number;width:number}|null>(null),container=useRef<HTMLElement>(null)
  useEffect(()=>{lastTreeWidth=treeWidth},[treeWidth])
  useEffect(()=>{const node=container.current;if(!node)return;const observer=new ResizeObserver(()=>{if(node.clientWidth>=520)setTreeWidth(value=>Math.min(value,Math.max(200,node.clientWidth*.6)))});observer.observe(node);return()=>observer.disconnect()},[])
  const alive=useRef(true);useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  const dirty=drafts.some(d=>d.content!==d.saved||d.create)||artifactDirty
  useEffect(()=>{try{sessionStorage.setItem(draftKey(scope),JSON.stringify(drafts.filter(d=>d.content!==d.saved||d.create)))}catch{setError('浏览器草稿存储已满；当前编辑仍保留，请及时保存。')}onDirty(dirty)},[drafts,dirty,project.id,threadId,onDirty])
  useEffect(()=>()=>onDirty(false),[onDirty])
  useEffect(()=>{if(!dirty||draftStatus==='草稿已保存')return;const guard=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=''};window.addEventListener('beforeunload',guard);return()=>window.removeEventListener('beforeunload',guard)},[dirty,draftStatus])
  useEffect(()=>{if(!visible)return;let active=true;setListing(null);setError('');devApi(scope,'files',undefined,{path:'.'}).then(result=>{if(active)setListing(result)}).catch(e=>{if(active)setError(String(e))});return()=>{active=false}},[project.id,threadId,refresh,visible,disabled])
  useEffect(()=>{if(!selected&&drafts.length)setSelected(drafts[0].path)},[drafts,selected])
  const current=drafts.find(d=>d.path===selected)
  const patch=(path:string,update:Partial<Draft>)=>setDrafts(all=>all.map(d=>d.path===path?{...d,...update}:d))
  function addTab(path:string,replacePath?:string|null){
    setTabOrder(order=>{
      const cleaned=replacePath&&replacePath!==path?order.filter(item=>item!==replacePath):order
      return cleaned.includes(path)?cleaned:[...cleaned,path]
    })
  }
  async function open(path:string,pinned=false,line?:number,column=1) {
    const request=++openGeneration.current
    setExternalPath(path);setError('');setSaveFailed(false);setNotice('')
    setMarkdownSource(line?path:null)
    setSvgSource(line?path:null)
    if(line)setReveal({path,line,column,nonce:Date.now()})
    if(pinned&&preview===path)setPreview(null)
    if((container.current?.clientWidth||0)<520){
      if(isMarkdown(path))setMarkdownTreeVisible(false)
      else if(/\.pptx$/i.test(path))setSlidesTreeVisible(false)
      else if(isHtmlFile(path))setHtmlTreeVisible(false)
      else setTreeVisible(false)
    }
    if(drafts.some(d=>d.path===path)){setSelected(path);setReadBusy(false);return}
    if(imageTabs[path]){setSelected(path);setReadBusy(false);return}
    if(artifactPath(path)){
      setArtifactTabs(tabs=>tabs.includes(path)?tabs:[...tabs,path])
      addTab(path)
      setSelected(path)
      setReadBusy(false)
      return
    }
    if(isImageFile(path)){
      setReadBusy(true)
      try{
        const target=await devApi(scope,'file-target',undefined,{path})
        const file=await devApi(scope,'file-download',undefined,{path:target.path||path,version:target.version})
        if(alive.current&&openGeneration.current===request){
          const bytes=Uint8Array.from(atob(file.data),c=>c.charCodeAt(0))
          const mimeType=String(file.mime_type||target.mime_type||'application/octet-stream')
          const url=URL.createObjectURL(new Blob([bytes],{type:mimeType}))
          const previous=imageUrlsRef.current.get(path)
          if(previous)URL.revokeObjectURL(previous)
          imageUrlsRef.current.set(path,url)
          setImageTabs(all=>({...all,[path]:{path,name:String(file.name||path.split('/').pop()||path),size:Number(target.size??bytes.length),mimeType,url,version:String(target.version||'')}}))
          addTab(path)
          setSelected(path)
          if(artifactDirty)setNotice('已打开图片；未保存的产物草稿仍保留在原标签中。')
        }
      }catch(e){if(alive.current&&openGeneration.current===request)setError(formatError(e))}finally{if(alive.current&&openGeneration.current===request)setReadBusy(false)}
      return
    }
    setReadBusy(true)
    try{
      const file=await devApi(scope,'files',undefined,{path})
      if(alive.current&&openGeneration.current===request){
        const replacingPreview=preview&&preview!==path&&drafts.some(d=>d.path===preview&&!d.create&&d.content===d.saved)?preview:null
        setDrafts(all=>[...all.filter(d=>d.path!==path&&(d.path!==preview||d.create||d.content!==d.saved)),{...file,saved:file.content}])
        addTab(path,replacingPreview)
        setSelected(path)
        setPreview(pinned?null:path)
        if(artifactDirty)setNotice('已打开文件；未保存的产物草稿仍保留在原标签中。')
      }
    }catch(e){if(alive.current&&openGeneration.current===request)setError(formatError(e))}finally{if(alive.current&&openGeneration.current===request)setReadBusy(false)}
  }
  const openedRequest=useRef<number|undefined>(undefined)
  useEffect(()=>{if(!openRequest||openedRequest.current===openRequest.nonce||busy)return;openedRequest.current=openRequest.nonce;void open(openRequest.path,false,openRequest.line,openRequest.column)},[openRequest?.nonce,busy])
  async function save() {
    if(!current||disabled||busy)return
    setBusy(true);setError('');setSaveFailed(false);setNotice('')
    const draft={...current}
    try {
      const file=await devApi(scope,'files',{...devBody(scope,draft),method:'PUT'})
      if(alive.current){setDrafts(all=>all.map(d=>d.path===draft.path?{...d,version:file.version,project_fingerprint:file.project_fingerprint,saved:draft.content,create:false}:d));setRefresh(n=>n+1);setNotice('已保存')}
    }catch(e){if(alive.current){setError(formatError(e));setSaveFailed(true)}}finally{if(alive.current)setBusy(false)}
  }
  async function executeReload() {
    if(!current||busy)return
    setReloadConfirmOpen(false)
    setBusy(true);setError('');setSaveFailed(false)
    try{const file=await devApi(scope,'files',undefined,{path:current.path});if(alive.current){patch(current.path,{...file,saved:file.content,create:false});setNotice('已重新读取文件内容')}}catch(e){if(alive.current)setError(formatError(e))}finally{if(alive.current)setBusy(false)}
  }
  function reload() {
    if(!current||busy)return
    if(current.content!==current.saved||current.create){setReloadConfirmOpen(true);return}
    void executeReload()
  }
  async function copyCurrentDraft(){
    if(!current)return
    try{await navigator.clipboard.writeText(current.content);if(alive.current)setNotice('已复制当前草稿到剪贴板')}catch{if(alive.current)setError('无法复制草稿，请检查剪贴板权限。')}
  }
  async function referenceSelection(){if(!current||!current.version||current.content!==current.saved){setError('先保存当前文件，再引用选区。');return}setBusy(true);setError('');try{const result=await devApi(scope,'attachments/selection',devBody(scope,{path:current.path,version:current.version,start_line:selection.fromLine,end_line:selection.toLine}));window.dispatchEvent(new CustomEvent('nexus:attachments-added',{detail:{...scope,attachments:result.attachments}}));setNotice('选区快照已加入提问附件')}catch(e){setError(formatError(e))}finally{setBusy(false)}}
  function selectFile(path:string){
    openGeneration.current++
    setReadBusy(false)
    if(path===selected)return
    setSelected(path)
    setExternalPath(path)
    setError('')
    setSaveFailed(false)
    setNotice('')
  }
  function removeTabs(removed:Set<string>){
    if(!removed.size)return
    setArtifactTabs(all=>all.filter(path=>!removed.has(path)))
    setImageTabs(all=>{
      let changed=false
      const next={...all}
      for(const path of removed){
        if(path in next){
          changed=true
          delete next[path]
        }
        const url=imageUrlsRef.current.get(path)
        if(url){
          URL.revokeObjectURL(url)
          imageUrlsRef.current.delete(path)
        }
      }
      return changed?next:all
    })
    setDrafts(all=>all.filter(d=>!removed.has(d.path)))
    setTabOrder(all=>all.filter(path=>!removed.has(path)))
    if(selected&&removed.has(selected)){
      const index=tabs.findIndex(tab=>tab.id===selected)
      const next=[...tabs.slice(index+1),...tabs.slice(0,index).reverse()].find(tab=>!removed.has(tab.id))?.id??null
      setSelected(next)
      setExternalPath(next)
    }
    if(preview&&removed.has(preview))setPreview(null)
  }
  function closeFiles(paths:string[]){
    if(busy||!paths.length)return
    const dirtyCodePaths=paths.filter(path=>{
      const draft=drafts.find(d=>d.path===path)
      return !!draft&&(draft.content!==draft.saved||draft.create)
    })
    const dirtyArtifactPaths=paths.filter(path=>artifactTabs.includes(path)&&dirtyArtifacts.has(path))
    if(!dirtyCodePaths.length&&!dirtyArtifactPaths.length){
      removeTabs(new Set(paths))
      return
    }
    setPendingClose({paths,dirtyCodePaths,dirtyArtifactPaths})
  }
  async function saveAllAndClose(){
    if(!pendingClose||busy||disabled)return
    const {paths,dirtyCodePaths}=pendingClose
    setBusy(true);setError('');setSaveFailed(false);setNotice('')
    const savedPaths=new Set<string>()
    try{
      for(const path of dirtyCodePaths){
        const draft=drafts.find(d=>d.path===path)
        if(!draft)continue
        const file=await devApi(scope,'files',{...devBody(scope,draft),method:'PUT'})
        if(!alive.current)return
        savedPaths.add(path)
        setDrafts(all=>all.map(d=>d.path===draft.path?{...d,version:file.version,project_fingerprint:file.project_fingerprint,saved:draft.content,create:false}:d))
      }
      if(alive.current){
        setRefresh(n=>n+1)
        removeTabs(new Set(paths))
        setPendingClose(null)
        setNotice('已保存并关闭标签')
      }
    }catch(e){
      if(alive.current){
        const dirtySet=new Set(dirtyCodePaths)
        const closeable=new Set(paths.filter(path=>!dirtySet.has(path)||savedPaths.has(path)))
        if(closeable.size)removeTabs(closeable)
        setPendingClose(null)
        setError(`保存失败，未保存的标签已保留：${formatError(e)}`)
        setSaveFailed(true)
      }
    }finally{if(alive.current)setBusy(false)}
  }
  function pinFile(path:string){setPreview(value=>value===path?null:value)}
  function reorderFiles(from:string,to:string){const ordered=tabs.map(tab=>tab.id),index=ordered.indexOf(from);if(index<0||from===to||!ordered.includes(to))return;ordered.splice(index,1);ordered.splice(ordered.indexOf(to),0,from);setTabOrder(ordered)}
  const paneCallbacks=useRef({select:selectFile,close:closeFiles,pin:pinFile,reorder:reorderFiles});paneCallbacks.current={select:selectFile,close:closeFiles,pin:pinFile,reorder:reorderFiles}
  const tabs=[
    ...artifactTabs.map(path=>({id:path,title:path.split('/').pop()||path,dirty:dirtyArtifacts.has(path),preview:false})),
    ...Object.values(imageTabs).map(img=>({id:img.path,title:img.name,dirty:false,preview:false})),
    ...drafts.map(d=>({id:d.path,title:d.path.split('/').pop()||d.path,dirty:d.create===true||d.content!==d.saved,preview:d.path===preview}))
  ].sort((a,b)=>(tabOrder.indexOf(a.id)<0?1e6:tabOrder.indexOf(a.id))-(tabOrder.indexOf(b.id)<0?1e6:tabOrder.indexOf(b.id)))
  const paneSnapshot=JSON.stringify({tabs,active:selected,busy})
  useLayoutEffect(()=>{publish?.({...JSON.parse(paneSnapshot),select:(id:string)=>paneCallbacks.current.select(id),close:(id:string)=>paneCallbacks.current.close([id]),closeMany:(ids:string[])=>paneCallbacks.current.close(ids),pin:(id:string)=>paneCallbacks.current.pin(id),reorder:(from:string,to:string)=>paneCallbacks.current.reorder(from,to)})},[publish,paneSnapshot])
  useEffect(()=>()=>publish?.(null),[publish])
  useEffect(()=>{if(!visible)return;const handler=(event:KeyboardEvent)=>{if((event.metaKey||event.ctrlKey)&&event.shiftKey&&event.key.toLowerCase()==='f'&&container.current?.contains(document.activeElement)){event.preventDefault();setSearchOpen(true)}else if((event.metaKey||event.ctrlKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='s'&&container.current?.contains(document.activeElement)){if(!artifact){event.preventDefault();void save()}}};window.addEventListener('keydown',handler);return()=>window.removeEventListener('keydown',handler)},[visible,artifact,current,disabled,busy])
  async function createLatexProject(directory:string){if(disabled||busy||!listing||!directory.trim())return;const owner=scopeIdentity,isCurrent=()=>alive.current&&scopeOwner.current===owner;setBusy(true);setError('');try{const result=await devApi(scope,'artifacts/latex/create',devBody(scope,{root:listing.root,project:directory.trim()}));if(isCurrent()){setTexDialogOpen(false);await open(result.project+'/main.tex');setRefresh(value=>value+1)}}catch(error){if(isCurrent())setError(formatError(error))}finally{if(isCurrent())setBusy(false)}}
  const newPathError=validateRelativePath(newPath,'文件路径')
  function create(){const path=newPath.trim();if(newPathError||!listing){setNewPathTouched(true);return}if(!tabs.some(tab=>tab.id===path)){setDrafts(all=>[...all,{path,root:listing.root,content:'',saved:'',version:null,create:true}]);addTab(path)}selectFile(path);setCreating(false);setNewPath('');setNewPathTouched(false)}
  const selectedImage=!artifact&&selected?imageTabs[selected]:undefined
  const markdown=!artifact&&!selectedImage&&!!current&&isMarkdown(current.path)
  const markdownPreview=markdown&&!current.create&&markdownSource!==current.path
  const svgFile=!artifact&&!selectedImage&&!!current&&isSvgFile(current.path)
  const svgPreview=svgFile&&!current.create&&svgSource!==current.path
  const activePath=artifact||selectedImage?.path||current?.path||'',parts=activePath.split('/').filter(Boolean)
  const slides=!!artifact&&/\.pptx$/i.test(artifact)
  const html=!!artifact&&isHtmlFile(artifact)
  const showTree=slides?slidesTreeVisible:html?htmlTreeVisible:markdown?markdownTreeVisible:treeVisible
  const showSource=()=>{if(!current)return;if(markdown)setMarkdownSource(markdownPreview?current.path:null);else if(svgFile)setSvgSource(svgPreview?current.path:null)}
  async function reloadImage(path:string){
    if(busy)return
    setBusy(true);setError('');setNotice('')
    try{
      const target=await devApi(scope,'file-target',undefined,{path})
      const file=await devApi(scope,'file-download',undefined,{path:target.path||path,version:target.version})
      if(alive.current){
        const bytes=Uint8Array.from(atob(file.data),c=>c.charCodeAt(0))
        const mimeType=String(file.mime_type||target.mime_type||'application/octet-stream')
        const url=URL.createObjectURL(new Blob([bytes],{type:mimeType}))
        const previous=imageUrlsRef.current.get(path)
        if(previous)URL.revokeObjectURL(previous)
        imageUrlsRef.current.set(path,url)
        setImageTabs(all=>({...all,[path]:{path,name:String(file.name||path.split('/').pop()||path),size:Number(target.size??bytes.length),mimeType,url,version:String(target.version||'')}}))
        setNotice('已重新读取图片')
      }
    }catch(e){if(alive.current)setError(formatError(e))}finally{if(alive.current)setBusy(false)}
  }
  function downloadImage(img:ImageTab){
    const anchor=document.createElement('a')
    anchor.href=img.url
    anchor.download=img.name
    anchor.click()
  }
  const openExternal=()=>{setExternalPath(activePath||null);setExternalOpen(true)}
  function toggleTree(){
    if(slides)setSlidesTreeVisible(value=>!value)
    else if(html)setHtmlTreeVisible(value=>!value)
    else if(markdown)setMarkdownTreeVisible(value=>!value)
    else setTreeVisible(value=>{localStorage.setItem('nexus:file-tree-open',String(!value));return !value})
  }
  function beginCreate(){setNewPath(folder==='.'?'':folder+'/');setNewPathTouched(false);setCreating(true)}
  async function copyMarkdown(){
    if(!current)return
    try{await navigator.clipboard.writeText(current.content);if(alive.current){setError('');setNotice('已复制 Markdown')}}
    catch{if(alive.current)setError('无法复制 Markdown，请检查剪贴板权限。')}
  }
  const fileActions=[
    {id:'new',label:'新建文件',icon:<FilePlus2 size={16}/>,disabled:disabled||!listing,onSelect:beginCreate},
    {id:'refresh',label:'刷新文件',icon:<RefreshCw size={16}/>,disabled:busy,onSelect:()=>setRefresh(n=>n+1)},
    {id:'external',label:'在外部编辑器打开…',disabled:!window.workbenchDesktop?.editors,onSelect:openExternal},
    {id:'tex',label:'新建 TeX 项目',disabled:busy||disabled||!listing,onSelect:()=>{setTexDialogOpen(true)}}
  ]
  const treeButton=<button type="button" aria-label="切换文件树" title={showTree?'隐藏文件树':'显示文件树'} aria-pressed={showTree} onClick={toggleTree}><Folders size={18}/></button>
  return <section ref={container} className="developer-files file-workspace" aria-label="文件编辑器" style={{'--file-tree-width':treeWidth+'px'} as React.CSSProperties}>
    {slides||html?null:selectedImage?<header className="file-preview-toolbar" aria-label="图片文件工具栏">
      <ActionMenu label="文件操作" className="file-preview-name" actions={[
          {id:'reload-image',label:'重新读取',disabled:busy,onSelect:()=>void reloadImage(selectedImage.path)},
          {id:'download-image',label:'下载图片',onSelect:()=>downloadImage(selectedImage)},
          {id:'reference',label:'引用到提问',disabled,onSelect:()=>onReference(selectedImage.path)},
          ...fileActions
        ]}><span title={selectedImage.path}>{selectedImage.name}</span></ActionMenu>
      <div className="file-preview-actions">
        <button type="button" onClick={()=>downloadImage(selectedImage)} title="下载图片" aria-label="下载图片"><Download size={15}/><span>下载</span></button>
        <button type="button" disabled={disabled} onClick={()=>onReference(selectedImage.path)} title="引用到提问" aria-label="引用到提问"><MessageSquarePlus size={15}/><span>引用</span></button>
        {treeButton}
      </div>
    </header>:(markdown||svgFile)&&current?<header className="file-preview-toolbar" aria-label={markdown?'Markdown 文件工具栏':'SVG 文件工具栏'}>
      <ActionMenu label="文件操作" className="file-preview-name" actions={[
          {id:'search',label:'在文件中搜索',icon:<FileSearchIcon size={16}/>,onSelect:()=>setSearchOpen(true)},
          {id:'reload-source',label:'重新读取',disabled:busy||current.create,onSelect:()=>void reload()},
          {id:'reference',label:'引用到提问',disabled,onSelect:()=>onReference(current.path)},
          ...fileActions
        ]}><span title={activePath}>{parts.at(-1)}</span></ActionMenu>
      <div className="file-preview-actions">
        <button type="button" disabled={current.create||disabled||busy||dirty} onClick={()=>onReview(current.path)} title="显示更改" aria-label="显示更改"><FileDiff size={16}/><span>显示更改</span></button>
        <button type="button" disabled={current.create} onClick={showSource} title={(markdown?markdownPreview:svgPreview)?'查看源代码':'查看预览'} aria-label={(markdown?markdownPreview:svgPreview)?'查看源代码':'查看预览'}><FileSearchIcon size={16}/><span>{(markdown?markdownPreview:svgPreview)?'查看源代码':'查看预览'}</span></button>
        {window.workbenchDesktop?.editors?<button type="button" disabled={busy||disabled||current.create||current.content!==current.saved} onClick={openExternal} title="打开" aria-label="打开"><ExternalLink size={15}/><span>打开</span><ChevronDown size={13}/></button>:null}
        {treeButton}
      </div>
    </header>:<header className="file-workspace-toolbar">
      <nav className="file-breadcrumbs" aria-label="文件路径">
        <button className="file-root-crumb" title={project.path} aria-label="工作区根目录" onClick={()=>{setFolder('.');setNavigate({path:'.',nonce:Date.now()});setTreeVisible(true)}}>/</button>
        {parts.map((part,index)=><span key={parts.slice(0,index+1).join('/')}><ChevronRight size={12}/>{index<parts.length-1?<button onClick={()=>{const path=parts.slice(0,index+1).join('/');setFolder(path);setNavigate({path,nonce:Date.now()});setTreeVisible(true)}}>{part}</button>:<span title={activePath}>{part}</span>}</span>)}
      </nav>
      <div className="file-workspace-controls">
        <ActionMenu label="文件操作" className="file-icon-button" actions={fileActions}><MoreHorizontal size={18}/></ActionMenu>
        <div className="file-view-actions"><button aria-label="在文件中搜索" title="在文件中搜索 ⇧⌘F" onClick={()=>setSearchOpen(true)}><FileSearchIcon size={19}/></button>{treeButton}</div>
      </div>
    </header>}
    <div className="file-workspace-body"><div className="editor-area">
      {!publish&&tabs.length?<nav className="editor-tabs" aria-label="打开的文件">{tabs.map(tab=><div key={tab.id} className={selected===tab.id?'selected':''}><button onClick={()=>selectFile(tab.id)}>{tab.title}{tab.dirty?' ●':''}</button><button aria-label={'关闭文件 '+tab.id} disabled={busy} onClick={()=>closeFiles([tab.id])}>×</button></div>)}</nav>:null}
      {artifactTabs.map(path=><div className="file-artifact-tab" key={path} hidden={path!==artifact} inert={path!==artifact}>
       <ArtifactViewer scope={scope} path={path} disabled={disabled} onDirty={setArtifactDirty} onReference={onReference} previewTree={isHtmlFile(path)?{visible:showTree,toggle:toggleTree}:undefined} previewActions={[
       {id:'tree',label:showTree?'隐藏文件树':'显示文件树',icon:<Folders size={16}/>,onSelect:toggleTree,separator:true},
       {id:'search',label:'在文件中搜索',icon:<FileSearchIcon size={16}/>,onSelect:()=>setSearchOpen(true)},
       ...fileActions
      ]}/></div>)}
      {artifact?null:selectedImage?<article className="image-file-preview" aria-label="图片预览">
        <div className="image-file-stage">
          <img
            src={selectedImage.url}
            alt={selectedImage.name}
            onLoad={event=>{
              const img=event.currentTarget
              setImageDimensions(current=>({...current,[selectedImage.path]:{width:img.naturalWidth,height:img.naturalHeight}}))
            }}
          />
        </div>
        <footer className="image-file-meta">
          <span>{selectedImage.mimeType}</span>
          {imageDimensions[selectedImage.path]?<span>{imageDimensions[selectedImage.path].width} × {imageDimensions[selectedImage.path].height}</span>:null}
          <span>{formatByteSize(selectedImage.size)}</span>
        </footer>
      </article>:current?<>{!(markdownPreview||svgPreview)||current.content!==current.saved?<div className="dev-toolbar file-editor-actions">{!(markdownPreview||svgPreview)||current.content!==current.saved?<small>{current.create?'新文件':current.content!==current.saved?'未保存':'已保存'}</small>:null}{!(markdownPreview||svgPreview)||current.content!==current.saved?<button aria-label="保存 ⌘S" title="保存 ⌘S" disabled={busy||disabled} onClick={()=>void save()}><Save size={16}/></button>:null}{!markdown&&!svgFile?<><button aria-label="重新读取" title="重新读取" disabled={busy||current.create} onClick={()=>void reload()}><RefreshCw size={16}/></button><button aria-label="引用到提问" title="引用到提问" disabled={disabled} onClick={()=>onReference(current.path)}><MessageSquarePlus size={16}/></button></>:null}{!(markdownPreview||svgPreview)?<button aria-label={'引用选区 '+selection.fromLine+'–'+selection.toLine+' 行'} title="引用选区" disabled={disabled||busy||current.create||current.content!==current.saved} onClick={()=>void referenceSelection()}><TextSelect size={16}/></button>:null}</div>:null}
       {svgPreview?<SvgImagePreview content={current.content} name={current.path}/>:markdownPreview?<article className="markdown-file-preview" aria-label="Markdown 正文">
        <button className="markdown-copy" type="button" aria-label="复制 Markdown" title="复制 Markdown" onClick={()=>void copyMarkdown()}><Copy size={15}/></button>
        <FileDeliveryContext.Provider value={{files:[],disabled:false,scope,basePath:current.path,open:reference=>{
          const path=resolveDocumentLinkPath(current.path,reference.path)
          void open(path,false,reference.line,reference.column)
        }}}>
         <MarkdownMessage content={current.content} document/>
        </FileDeliveryContext.Provider>
       </article>:<CodeEditor stateCache={stateCache.current} path={current.path} value={current.content} newline={current.saved.includes('\r\n')?'\r\n':'\n'} disabled={busy||draftLoading} onChange={content=>{setPreview(value=>value===current.path?null:value);patch(current.path,{content})}} onSelection={setSelection} onSave={()=>void save()} reveal={reveal?.path===current.path?reveal:undefined}/>}
      </>:<div className="file-open-empty"><FolderOpen size={29} strokeWidth={1.5}/><strong>打开文件</strong><span>从工作区目录树中选择文件</span></div>}
      {!artifact&&current&&(!markdownPreview||draftStatus.includes('冲突'))?<small className="draft-status" role="status">{draftStatus}{draftStatus.includes('冲突')?<button onClick={()=>void reloadDraft()}>重新读取已保存草稿</button>:null}</small>:null}
      {error?<div className="dev-error file-error-bar" role="alert"><span>{error}</span>{saveFailed&&current?<span className="file-error-actions"><button type="button" disabled={busy||disabled} onClick={()=>void save()}>重试保存</button><button type="button" disabled={busy||current.create} onClick={()=>reload()}>重新读取</button><button type="button" onClick={()=>void copyCurrentDraft()}>复制草稿</button></span>:null}</div>:null}{notice?<p className="dev-notice" role="status">{notice}</p>:null}{disabled&&current?<small className="dev-notice">模型运行期间可以编辑草稿，结束后保存。</small>:null}
    </div>
    <aside hidden={!showTree} className="file-explorer" aria-label="工作区文件树"><div className="file-tree-resizer" role="separator" aria-label="调整文件树宽度" aria-orientation="vertical" tabIndex={0} aria-valuenow={treeWidth} aria-valuemin={200} aria-valuemax={Math.max(200,Math.floor((container.current?.clientWidth||640)*.6))} onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);treeDrag.current={pointer:event.pointerId,x:event.clientX,width:treeWidth}}} onPointerMove={event=>{const drag=treeDrag.current;if(drag?.pointer===event.pointerId)setTreeWidth(Math.max(200,Math.min(drag.width+drag.x-event.clientX,(container.current?.clientWidth||640)*.6)))}} onPointerUp={()=>{treeDrag.current=null}} onLostPointerCapture={()=>{treeDrag.current=null}} onKeyDown={event=>{const max=Math.max(200,(container.current?.clientWidth||640)*.6),next=event.key==='Home'?250:event.key==='ArrowLeft'?treeWidth+20:event.key==='ArrowRight'?treeWidth-20:null;if(next!==null){event.preventDefault();setTreeWidth(Math.max(200,Math.min(next,max)))}}}/><FileTree scope={scope} visible={visible&&showTree} revision={refresh} entries={listing?.entries||emptyEntries} limited={listing?.limited} selected={activePath||null} navigate={navigate} onOpen={(...args)=>{void open(...args)}} onFolder={setFolder} onReview={onReview} onError={setError}><ArtifactDraftRecovery compact scope={scope} visible={visible&&showTree} onOpen={path=>open(path,true)} activePath={artifact} activeDirty={!!artifact&&dirtyArtifacts.has(artifact)}/></FileTree></aside>
    </div>
    <DialogSurface open={creating} title="新建文件" onClose={()=>{setCreating(false);setNewPathTouched(false)}} className="file-new-dialog"><form onSubmit={event=>{event.preventDefault();create()}}><label>文件相对路径<input autoFocus aria-label="新文件相对路径" placeholder="src/new.ts" value={newPath} onChange={event=>{setNewPath(event.target.value);setNewPathTouched(true)}}/></label>{newPathTouched&&newPathError?<p className="file-form-error" role="alert">{newPathError}</p>:null}<button type="submit" disabled={Boolean(newPathError)||disabled}>创建草稿</button></form></DialogSurface>
    <PromptDialog
      open={texDialogOpen}
      title="新建 TeX 项目"
      description="请输入相对项目根目录的新目录路径（须尚未存在），将自动生成 main.tex。"
      label="TeX 项目目录"
      placeholder="latex-project"
      defaultValue="latex-project"
      confirmLabel="创建项目"
      busy={busy}
      validate={value=>validateRelativePath(value,'目录路径')}
      onCancel={()=>setTexDialogOpen(false)}
      onSubmit={directory=>void createLatexProject(directory)}
    />
    <ConfirmDialog
      open={reloadConfirmOpen}
      title="重新读取文件？"
      message={current?`重新读取 ${current.path} 将替换当前未保存草稿，是否继续？`:'重新读取将替换当前未保存草稿，是否继续？'}
      confirmLabel="重新读取"
      danger
      busy={busy}
      onCancel={()=>setReloadConfirmOpen(false)}
      onConfirm={()=>void executeReload()}
    />
    <ConfirmDialog
      open={!!pendingClose}
      title={pendingClose&&pendingClose.paths.length>1?'关闭多个标签？':'关闭未保存的文件？'}
      message={pendingClose?pendingClose.dirtyCodePaths.length?`以下 ${pendingClose.dirtyCodePaths.length} 个文件有未保存更改${pendingClose.dirtyArtifactPaths.length?`，另有 ${pendingClose.dirtyArtifactPaths.length} 个产物草稿将在关闭后保留`:''}。`:`${pendingClose.dirtyArtifactPaths.length} 个产物有未保存更改，关闭标签后文字草稿会保留，是否继续？`:''}
      detail={pendingClose?[...pendingClose.dirtyCodePaths,...pendingClose.dirtyArtifactPaths].join('、'):undefined}
      confirmLabel={pendingClose?.dirtyCodePaths.length?'丢弃并关闭':'继续关闭'}
      danger={Boolean(pendingClose?.dirtyCodePaths.length)}
      busy={busy}
      onCancel={()=>setPendingClose(null)}
      onConfirm={()=>{if(!pendingClose)return;removeTabs(new Set(pendingClose.paths));setPendingClose(null)}}
    >
      {pendingClose&&pendingClose.dirtyCodePaths.length>0?<div className="file-close-extra-actions"><button type="button" className="surface-btn--primary" disabled={busy||disabled} onClick={()=>void saveAllAndClose()}>{busy?'保存中…':'全部保存并关闭'}</button>{disabled?<small>模型运行期间暂不可保存，可稍后再关闭或选择丢弃。</small>:null}</div>:null}
    </ConfirmDialog>
    {(()=>{
      const externalUnsaved=Boolean(externalPath&&((current?.path===externalPath&&(current.create||current.content!==current.saved))||(dirtyArtifacts.has(externalPath))))
      return <DialogSurface open={externalOpen} title="在外部编辑器打开" onClose={()=>setExternalOpen(false)} className="file-external-dialog">{externalUnsaved?<p className="file-external-hint" role="status">当前文件存在未保存更改，请先保存后再在外部编辑器中打开。</p>:null}<ExternalEditorButton scope={scope} path={externalPath||folder} expectedRoot={current?.path===externalPath?current.root:listing?.root} projectFingerprint={current?.path===externalPath?current.project_fingerprint:listing?.project_fingerprint} line={current?.path===externalPath?selection.fromLine:1} column={current?.path===externalPath?selection.fromColumn:1} disabled={disabled||busy||folder==='@root'||externalUnsaved}/></DialogSurface>
    })()}
    <FileSearch open={searchOpen} scope={scope} onClose={()=>setSearchOpen(false)} onOpen={(...args)=>{void open(...args)}}/>
  </section>
}
