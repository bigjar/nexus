const toggle=document.getElementById('toggle'),controls=document.getElementById('controls'),statusEl=document.getElementById('status')
let lastStatus='空闲',restoreTimer=0

function setExpanded(expanded){
  controls.hidden=!expanded
  toggle.setAttribute('aria-expanded',String(expanded))
  void window.nexusCompanion.command(expanded?'expand':'collapse').catch(()=>{})
}

toggle.addEventListener('click',()=>{setExpanded(controls.hidden)})

document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!controls.hidden){
    event.preventDefault()
    setExpanded(false)
    toggle.focus()
  }
})

for(const button of controls.querySelectorAll('[data-command]'))button.addEventListener('click',()=>{
  const cmd=button.dataset.command
  if(cmd!=='hide')setExpanded(false)
  void window.nexusCompanion.command(cmd).catch(()=>{
    clearTimeout(restoreTimer)
    statusEl.textContent='操作未完成'
    restoreTimer=setTimeout(()=>{statusEl.textContent=lastStatus},2500)
  })
})

window.nexusCompanion.onState(state=>{
  clearTimeout(restoreTimer)
  document.getElementById('cat').hidden=state.mode!=='cat'
  document.getElementById('mini').hidden=state.mode==='cat'
  lastStatus=state.waiting?`${state.waiting} 项待处理`:state.running?`${state.running} 项工作中`:state.failed?`${state.failed} 项需检查`:'空闲'
  statusEl.textContent=lastStatus
  document.body.classList.toggle('busy',state.running>0)
})
