const statusEl=document.getElementById('status')
const retryBtn=document.getElementById('retry')
const dataAccessBtn=document.getElementById('data-access')
const copyErrorBtn=document.getElementById('copy-error')
const logHintEl=document.getElementById('log-hint')
let lastError='',dataDir='',busy=false,copyTimer=0

function setBusy(next){
  busy=next
  for(const btn of [retryBtn,dataAccessBtn])btn.disabled=next
}

function render(state){
  const offline=state.state==='offline'
  const text=state.message || '正在启动工作台…'
  statusEl.textContent=text
  statusEl.classList.toggle('is-error',offline)
  if(state.dataDir)dataDir=state.dataDir
  lastError=offline?text:''
  retryBtn.hidden=!offline
  dataAccessBtn.hidden=!offline&&!state.waitingPermission
  copyErrorBtn.hidden=!offline
  logHintEl.hidden=!offline
  if(offline){
    logHintEl.textContent=dataDir
      ?`可在应用数据目录查看后端日志（logs/backend.log），当前数据目录：${dataDir}`
      :'可在应用数据目录查看后端日志（logs/backend.log）'
  }
}

window.workbenchDesktop.getInfo().then(render).catch(error=>{
  render({state:'offline',message:String(error?.message||error||'无法获取工作台启动状态')})
})
window.workbenchDesktop.onStatus(render)

retryBtn.addEventListener('click',async()=>{
  if(busy)return
  setBusy(true)
  try{
    await window.workbenchDesktop.retryBackend()
  }catch(error){
    render({state:'offline',message:String(error?.message||error||'重试启动失败')})
  }finally{
    setBusy(false)
  }
})

dataAccessBtn.addEventListener('click',async()=>{
  if(busy)return
  setBusy(true)
  try{
    if(await window.workbenchDesktop.pickDirectory('data'))await window.workbenchDesktop.retryBackend()
  }catch(error){
    render({state:'offline',message:String(error?.message||error||'目录访问确认失败')})
  }finally{
    setBusy(false)
  }
})

copyErrorBtn.addEventListener('click',async()=>{
  const text=lastError||statusEl.textContent||''
  if(!text)return
  clearTimeout(copyTimer)
  try{
    if(!navigator.clipboard?.writeText)throw Error('当前环境不支持剪贴板复制')
    await navigator.clipboard.writeText(text)
    copyErrorBtn.textContent='已复制错误信息'
    copyTimer=setTimeout(()=>{copyErrorBtn.textContent='复制错误信息'},1800)
  }catch(error){
    logHintEl.hidden=false
    logHintEl.textContent=`复制失败：${String(error?.message||error)}，请手动选中上方错误信息复制`
  }
})
