import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { devApi, devBody } from '../lib/developer'
import { formatError } from '../lib/errors'
import type { Session } from '../lib/terminals'

export type { Session } from '../lib/terminals'
export { useTerminalSessions, requestTerminalFocus } from '../lib/terminals'

type Props={projectId:string;threadId:string|null;disabled:boolean;session:Session;onSessionChange?:(session:Session)=>void;focusOnMount?:boolean}

type View={terminal:Terminal;addon:FitAddon;seq:number;active:boolean;lastUsed:number;finished:boolean;exitCode?:number|null;inputFailed:boolean;error:string;deleted:boolean;title?:string}
const monoFont='Menlo, "SFMono-Regular", "SF Mono", Monaco, Consolas, "Liberation Mono", monospace'
const FONT_SIZE_KEY='nexus:terminal-font-size'
function readStoredFontSize(){
  try{
    const raw=localStorage.getItem(FONT_SIZE_KEY)
    if(!raw)return 14
    const parsed=Number(raw)
    return Number.isFinite(parsed)?Math.min(22,Math.max(11,Math.round(parsed))):14
  }catch{return 14}
}
function terminalFont(){const preferred=getComputedStyle(document.documentElement).getPropertyValue('--code-font').trim();return !preferred||preferred==='ui-monospace'?monoFont:`${preferred}, ${monoFont}`}
function terminalTheme(){
  const style=getComputedStyle(document.documentElement)
  const bg=style.getPropertyValue('--bg').trim()
  const fg=style.getPropertyValue('--text').trim()
  if(document.documentElement.dataset.theme==='light'){
    return {
      background:bg||'#ffffff',
      foreground:fg||'#1f2328',
      cursor:fg||'#1f2328',
      selectionBackground:'#0969da33',
      black:'#1f2328',
      red:'#cf222e',
      green:'#116329',
      yellow:'#9a6700',
      blue:'#0969da',
      magenta:'#8250df',
      cyan:'#1b7c83',
      white:'#6e7781',
      brightBlack:'#57606a',
      brightRed:'#a40e26',
      brightGreen:'#1a7f37',
      brightYellow:'#7d4e00',
      brightBlue:'#218bff',
      brightMagenta:'#a475f9',
      brightCyan:'#3192aa',
      brightWhite:'#24292f',
    }
  }
  return {
    background:bg||'#181818',
    foreground:fg||'#dfdfdf',
    cursor:'#eeeeee',
    selectionBackground:'#ffffff33',
    black:'#262626',
    red:'#e76b74',
    green:'#8fc78a',
    yellow:'#f5d34f',
    blue:'#3399ff',
    magenta:'#c792ea',
    cyan:'#67cbd4',
    white:'#d8d8d8',
    brightBlack:'#858585',
    brightRed:'#ff8088',
    brightGreen:'#b4df9c',
    brightYellow:'#ffe16b',
    brightBlue:'#73b5ff',
    brightMagenta:'#d9acff',
    brightCyan:'#92e0e8',
    brightWhite:'#ffffff',
  }
}
// Keep renderer state with its scoped PTY, so hiding/docking preserves scroll,
// selection and output parsing. Closed/old inactive views release their memory.
const views=new Map<string,View>()
if(typeof window!=='undefined')window.addEventListener('nexus:terminal-closed',event=>{const key=(event as CustomEvent<{scopeKey:string}>).detail?.scopeKey,view=views.get(key);if(view){view.deleted=true;view.terminal.dispose();views.delete(key)}})
function trimViews(){for(const [key,view]of [...views].sort((a,b)=>a[1].lastUsed-b[1].lastUsed)){if(views.size<=16)break;if(!view.active){view.deleted=true;view.terminal.dispose();views.delete(key)}}}

/** Terminal content only. The shared shell owns tabs, location, size and visibility. */
export function TerminalPanel({projectId,threadId,disabled,session,onSessionChange,focusOnMount=true}:Props) {
  const host=useRef<HTMLDivElement>(null),term=useRef<Terminal|null>(null)
  const [error,setError]=useState('')
  const [fontSize,setFontSize]=useState<number>(readStoredFontSize)
  const [exitState,setExitState]=useState<{finished:boolean;exitCode?:number|null}>(()=>({finished:session.running===false,exitCode:session.exit_code}))
  const disabledRef=useRef(disabled);disabledRef.current=disabled
  const onSessionChangeRef=useRef(onSessionChange);onSessionChangeRef.current=onSessionChange
  const sessionRef=useRef(session);sessionRef.current=session
  const fontSizeRef=useRef(fontSize);fontSizeRef.current=fontSize
  const scopeKey=JSON.stringify([projectId,threadId,session.id])
  const currentKey=useRef(scopeKey);currentKey.current=scopeKey
  const generation=useRef(0),inputQueue=useRef(Promise.resolve()),inputFailed=useRef(false)
  const resizeRef=useRef<(()=>void)|null>(null)
  useEffect(()=>{
    if(!host.current)return
    const identity=++generation.current,scope={projectId,threadId}
    let view=views.get(scopeKey)
    if(!view){const terminal=new Terminal({cursorBlink:true,fontSize:fontSizeRef.current,lineHeight:1.25,letterSpacing:0,fontFamily:terminalFont(),scrollback:5000,theme:terminalTheme(),allowProposedApi:false}),addon=new FitAddon();terminal.loadAddon(addon);view={terminal,addon,seq:0,active:true,lastUsed:Date.now(),finished:sessionRef.current.running===false,exitCode:sessionRef.current.exit_code,inputFailed:false,error:'',deleted:false};views.set(scopeKey,view)}
    const cached=view,{terminal,addon}=cached;cached.active=true;cached.lastUsed=Date.now();trimViews()
    if(terminal.element)host.current.appendChild(terminal.element);else terminal.open(host.current)
    term.current=terminal;terminal.options.fontSize=fontSizeRef.current;addon.fit();terminal.refresh(0,Math.max(0,terminal.rows-1));if(focusOnMount)terminal.focus();setError(cached.error);setExitState({finished:cached.finished,exitCode:cached.exitCode})
    const appearance=()=>{terminal.options.fontFamily=terminalFont();terminal.options.theme=terminalTheme();resizeRef.current?.()}
    appearance();const appearanceObserver=new MutationObserver(appearance);appearanceObserver.observe(document.documentElement,{attributes:true,attributeFilter:['style','data-theme']})
    inputFailed.current=cached.inputFailed;inputQueue.current=Promise.resolve()
    let disposed=false,timer:ReturnType<typeof setTimeout>|undefined,resizeTimer:ReturnType<typeof setTimeout>|undefined,pollFailures=0
    const current=()=>!disposed&&!cached.deleted&&generation.current===identity&&currentKey.current===scopeKey
    const publishTitle=(value:string)=>{const title=value.replace(/[\u0000-\u001f\u007f-\u009f]/g,'').trim().slice(0,200);cached.title=title;if(current()&&sessionRef.current.title!==title)onSessionChangeRef.current?.({...sessionRef.current,title})}
    const onTitle=terminal.onTitleChange(publishTitle)
    if(cached.title)publishTitle(cached.title)
    const showError=(value:string)=>{cached.error=value;setError(value)}
    const path=`terminals/${encodeURIComponent(session.id)}`
    function send(bytes:Uint8Array) {
      if(!current()||disabledRef.current||inputFailed.current)return
      let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte)
      const data=btoa(binary),input_id=crypto.randomUUID()
      inputQueue.current=inputQueue.current.then(async()=>{
        if(!current()||disabledRef.current||inputFailed.current)return
        try {await devApi(scope,`${path}/input`,devBody(scope,{root:session.root,data,input_id}))}
        catch(error) {inputFailed.current=true;cached.inputFailed=true;cached.error=`${formatError(error)}。输入未自动重发；请重新连接并核对终端结果。`;if(current())showError(cached.error)}
      })
    }
    const onData=terminal.onData(data=>{const bytes=new TextEncoder().encode(data);for(let offset=0;offset<bytes.length;offset+=16384)send(bytes.slice(offset,offset+16384))})
    const onBinary=terminal.onBinary(data=>send(Uint8Array.from(data,character=>character.charCodeAt(0))))
    const focus=(event:Event)=>{if(current()&&(event as CustomEvent<{id:string}>).detail?.id===session.id)terminal.focus()}
    window.addEventListener('nexus:terminal-focus',focus)
    const resize=()=>{
      if(!current()||!host.current?.clientWidth||!host.current?.clientHeight)return
      addon.fit();clearTimeout(resizeTimer)
      resizeTimer=setTimeout(()=>{
        if(current()&&!disabledRef.current)void devApi(scope,`${path}/resize`,devBody(scope,{root:session.root,cols:terminal.cols,rows:terminal.rows})).catch(error=>{if(current())showError(formatError(error))})
      },100)
    }
    const observer=new ResizeObserver(resize);observer.observe(host.current);resize()
    resizeRef.current=resize
    async function poll() {
      if(!current()||cached.finished)return
      if(document.hidden){timer=undefined;return}
      let nextDelay=200
      try {
        const result=await devApi(scope,path,undefined,{after:String(cached.seq)})
        if(!current())return
        pollFailures=0
        if(!cached.inputFailed&&cached.error)showError('')
        if(result.truncated){terminal.reset();terminal.writeln('[较早输出已释放，显示保留的最近输出]')}
        for(const chunk of result.chunks){terminal.write(Uint8Array.from(atob(chunk.data),character=>character.charCodeAt(0)));cached.seq=chunk.seq}
        if(result.finished){
          cached.finished=true
          cached.exitCode=result.exit_code??null
          setExitState({finished:true,exitCode:cached.exitCode})
          terminal.writeln(`\r\n[终端已退出：${result.exit_code??'未知'}]`)
          onSessionChangeRef.current?.({...sessionRef.current,running:false,exit_code:result.exit_code})
          return
        }
      } catch(error) {
        pollFailures++
        nextDelay=Math.min(10000,400*Math.pow(2,Math.min(pollFailures-1,5)))
        if(current())showError(formatError(error))
      }
      if(current()&&!document.hidden)timer=setTimeout(()=>void poll(),nextDelay)
    }
    const onVisibility=()=>{
      if(!current()||cached.finished)return
      if(document.hidden){clearTimeout(timer);timer=undefined}
      else{clearTimeout(timer);timer=undefined;void poll()}
    }
    document.addEventListener('visibilitychange',onVisibility)
    if(!cached.finished&&!document.hidden)void poll()
    return()=>{
      appearanceObserver.disconnect()
      document.removeEventListener('visibilitychange',onVisibility)
      disposed=true;generation.current++;clearTimeout(timer);clearTimeout(resizeTimer)
      window.removeEventListener('nexus:terminal-focus',focus);observer.disconnect();onData.dispose();onBinary.dispose();onTitle.dispose();cached.active=false;cached.lastUsed=Date.now();if(!cached.deleted)terminal.blur();trimViews()
      if(resizeRef.current===resize)resizeRef.current=null
      if(term.current===terminal)term.current=null
    }
  // Output/exit updates do not recreate the renderer. Remounting after hiding or
  // docking reuses the scoped renderer and continues from its last output seq.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[scopeKey])
  useEffect(()=>{if(!disabled)resizeRef.current?.()},[disabled])
  useEffect(()=>{
    const terminal=term.current
    if(!terminal)return
    if(terminal.options.fontSize!==fontSize){
      terminal.options.fontSize=fontSize
      resizeRef.current?.()
    }
    try{localStorage.setItem(FONT_SIZE_KEY,String(fontSize))}catch{}
  },[fontSize])
  const updateFontSize=(delta:number)=>setFontSize(size=>Math.min(22,Math.max(11,size+delta)))
  return <div className="terminal-content" data-terminal-id={session.id}>
    <div style={{display:'flex',alignItems:'center',justifyContent:'flex-end',gap:6,padding:'4px 10px',borderBottom:'1px solid var(--line)',fontSize:12,color:'var(--muted)',flex:'none'}}>
      <button type="button" aria-label="清空终端屏幕" title="清屏" onClick={()=>{term.current?.clear();term.current?.focus()}} style={{border:'1px solid var(--line)',borderRadius:5,background:'transparent',color:'var(--text)',padding:'2px 8px',font:'inherit',cursor:'pointer'}}>清屏</button>
      <button type="button" aria-label="减小终端字号" title="减小字号" disabled={fontSize<=11} onClick={()=>updateFontSize(-1)} style={{border:'1px solid var(--line)',borderRadius:5,background:'transparent',color:'var(--text)',padding:'2px 7px',font:'inherit',cursor:'pointer'}}>A-</button>
      <span aria-label="当前终端字号" style={{minWidth:34,textAlign:'center',fontVariantNumeric:'tabular-nums'}}>{fontSize}px</span>
      <button type="button" aria-label="增大终端字号" title="增大字号" disabled={fontSize>=22} onClick={()=>updateFontSize(1)} style={{border:'1px solid var(--line)',borderRadius:5,background:'transparent',color:'var(--text)',padding:'2px 7px',font:'inherit',cursor:'pointer'}}>A+</button>
    </div>
    <div className="terminal-screen" ref={host}/>
    {exitState.finished?<div className="dev-notice" role="status">终端进程已退出（退出码：{exitState.exitCode??'未知'}）。可在标签栏新建终端继续操作。</div>:null}
    {error?<div className="dev-error" role="alert">{error}<button type="button" onClick={()=>{inputFailed.current=false;const view=views.get(scopeKey);if(view){view.inputFailed=false;view.error=''}setError('');term.current?.focus()}}>重新连接输入</button></div>:null}
  </div>
}
