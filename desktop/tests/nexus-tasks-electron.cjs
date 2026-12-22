// Two actual desktop hosts, disposable model endpoints and a loopback relay.
const {_electron:electron}=require('playwright')
const assert=require('node:assert/strict')
const fs=require('node:fs/promises'), http=require('node:http'), os=require('node:os'), path=require('node:path')
const {once}=require('node:events'), {randomBytes}=require('node:crypto')
const {createRelay}=require('../../task-relay/server.cjs')
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const password=randomBytes(32).toString('base64url'),apps=[]
let relay
const wires=[]

let pair,modelError,localCalls=0,remoteCalls=0
function call(name,args,num){
  return {role:'assistant',tool_calls:[{id:'test-'+num,type:'function',function:{name:'wb_'+name,arguments:JSON.stringify(args)}}]}
}
const model=http.createServer(async(req,res)=>{
  try {
    let data=''
    for await(const chunk of req)data+=chunk
    const {messages,tools=[]}=JSON.parse(data)
    const outputs=messages.filter(m=>m.role==='tool')
    const names=tools.map(t=>t.function.name)
    const last=String(outputs.at(-1)?.content||'')
    let message={role:'assistant',content:'finished'}
    if(req.url.startsWith('/b/')){
      assert.ok(!names.includes('wb_nexus_dispatch'))
      remoteCalls++
      assert.ok(data.includes('SYNTHETIC-B-TASK'))
      if(!outputs.length) message=call('read_file',{path:'only-on-b.txt'},1)
      else {
        assert.match(last,/SYNTHETIC-B-RESULT/)
        relay.closeAllConnections()
        await sleep(850)
        message.content='SYNTHETIC-B-RESULT'+'测'.repeat(1010)+'-END'
      }
    }else{
      localCalls++
      assert.ok(!names.some(name=>name.endsWith('nexus_dispatch')||name.endsWith('nexus_status')))
      assert.ok(!data.includes('SYNTHETIC-B-TASK'))
      message.content='LOCAL-ONLY-OK'
    }
    res.setHeader('content-type','application/json')
    res.end(JSON.stringify({id:'fixture',choices:[{index:0,message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}}))
  } catch(e){modelError=e;res.writeHead(400).end()}
})
async function api(page,endpoint,body,method=body?'POST':'GET'){
  return page.evaluate(async({endpoint,method,body})=>{
    const res=await fetch('/api/'+endpoint,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)})
    const value=await res.json()
    if(!res.ok)throw Error(value.detail)
    return value
  },{endpoint,method,body})
}
async function closeApp(app){
  const child=app.process(),timer=setTimeout(()=>{if(child.exitCode===null)child.kill('SIGKILL')},9000)
  timer.unref()
  try { await app.close() } finally {clearTimeout(timer)}
}
async function host(temp,name,restored=false){
  const root=path.join(temp,name)
  await fs.mkdir(root,{recursive:true})
  if(name==='b')await fs.writeFile(path.join(root,'only-on-b.txt'),'SYNTHETIC-B-RESULT')
  const executablePath=(name==='b' && process.env.NEXUS_RECEIVER_EXECUTABLE)||process.env.WORKBENCH_DESKTOP_EXECUTABLE
  const app=await electron.launch({executablePath,args:[...(executablePath?[]:[path.resolve(__dirname,'..')]),'--user-data',root+'-profile','--data',root+'-data','--workspace',root],
    env:{...process.env,SHELL:'/bin/sh',WORKBENCH_BIN:process.env.WORKBENCH_BIN||path.resolve(__dirname,'../../../codex-rs/target/debug/codex-workbench')},timeout:40000})
  apps.push(app)
  const page=await app.firstWindow()
  page.setDefaultTimeout(20000)
  await page.waitForURL('app://workbench/index.html')
  await page.getByLabel('描述你想完成的任务').waitFor()
  await api(page,'model-settings',{provider:'fixture',model:'fixture',base_url:'http://127.0.0.1:'+model.address().port+'/'+name+'/v1',protocol:'chat',context_tokens:32000,output_tokens:8192},'PUT')
  await page.goto('app://workbench/settings/general-settings?section=remote-hosts')
  const panel=page.getByRole('region',{name:'跨电脑任务'})
  if(restored){
    await panel.getByText('退出登录',{exact:true}).waitFor()
    return {page,panel}
  }
  if(name==='b')await panel.getByText('注册新账号').click()
  await panel.getByLabel('中转地址').fill('http://127.0.0.1:'+relay.address().port)
  await panel.getByLabel('账号',{exact:true}).fill('testuser')
  await panel.getByLabel('密码',{exact:true}).fill(password)
  await panel.getByRole('button',{name:name==='b'?'注册并登录':'登录',exact:true}).click()
  await panel.getByText('退出登录',{exact:true}).waitFor()
  return {page,panel}
}
async function manualTurn(page,b,info) {
  const input=page.getByLabel('描述你想完成的任务')
  const button=name=>page.getByRole('button',{name,exact:true})
  const local=button('执行设备：本机'),remote=button('执行设备：OfficeB')
  const send=button('发送任务')
  const select=name=>page.getByRole('menuitemradio',{name:new RegExp(name)}).click()
  await page.goto('app://workbench/index.html')
  await local.click()
  if(process.env.NEXUS_FIXTURE_SCREENSHOT)await page.screenshot({path:process.env.NEXUS_FIXTURE_SCREENSHOT})
  await select('OfficeB')
  await remote.waitFor()
  await input.fill('SYNTHETIC-B-TASK')
  await send.click()
  const dialog=page.getByRole('dialog',{name:'发送到远程设备'})
  await dialog.getByText(/OfficeB.*只读/).waitFor()
  await dialog.getByRole('button',{name:'取消',exact:true}).click()
  assert.equal(await input.inputValue(),'SYNTHETIC-B-TASK')
  assert.equal((await api(b,'runs')).runs.length,0)
  assert.equal(localCalls,0)
  await input.press('Enter')
  await dialog.getByRole('button',{name:'确认发送'}).click()
  await page.locator('.device-state').filter({hasText:/远端执行中|正在重新查询/}).waitFor()
  await page.getByText(/SYNTHETIC-B-RESULT.*-END/).first().waitFor()
  assert.equal(localCalls,0)
  assert.ok(remoteCalls>=2)
  const runs=(await api(page,'runs')).runs
  assert.equal(runs.length,1)
  const {thread_id,request:{client_request_id,workspace_id,prompt}}=runs[0]
  const scope={thread_id,workspace_id}
  const submit={action:'send',...scope,client_request_id,prompt,target:info.target,pair_id:pair,reviewed:true}
  assert.equal((await api(page,'nexus-tasks',submit)).run_id,runs[0].id)
  await assert.rejects(api(page,'nexus-tasks',{...submit,reviewed:false}))
  await assert.rejects(api(page,'nexus-tasks',{...submit,pair_id:'stale'}))
  await assert.rejects(api(page,'runs/stream',{...scope,prompt:'forbidden'}),/远程设备/)
  await button('新聊天').click()
  await local.waitFor()
  await input.fill('请让另一台 Nexus 执行 LOCAL-NO-ROUTING')
  await send.click()
  await page.getByText('LOCAL-ONLY-OK',{exact:true}).first().waitFor()
  assert.ok(localCalls>0)
  if(modelError)throw modelError
  await page.locator('.sidebar').getByText('SYNTHETIC-B-TASK',{exact:true}).first().click()
  await remote.waitFor()
  await remote.click()
  await select('本机')
  await local.waitFor()
  // Leave time for a prediction if switching back wrongly exposes the remote turn.
  await sleep(600)
  if(modelError)throw modelError
  await local.click()
  await select('OfficeB')
  await remote.waitFor()
  assert.equal((await api(page,'nexus-tasks',{action:'devices',...scope})).selected.pair_id,pair)
  return async()=>{
    await button('执行设备：OfficeB（离线）').waitFor()
    await input.fill('offline')
    assert.ok(await send.isDisabled())
    await input.press('Enter')
    assert.equal((await api(page,'runs')).runs.length,2)
    await assert.rejects(api(page,'nexus-tasks',submit))
    await page.goto('app://workbench/settings/general-settings?section=remote-hosts')
  }
}
;(async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'nexus-pair-'))
  try{
    relay=createRelay(path.join(temp,'accounts'))
    relay.on('request',req=>req.on('data',chunk=>wires.push(chunk.toString())))
    for(const server of [model,relay]){server.listen(0,'127.0.0.1');await once(server,'listening')}
    let b=await host(temp,'b')
    const a=await host(temp,'a')
    assert.equal((await api(a.page,'nexus-tasks')).role,'waiting')
    await b.panel.locator('summary').click()
    await b.panel.getByLabel('本机名称').fill('OfficeB')
    await b.panel.getByLabel('接单项目').selectOption('default')
    const enable=b.panel.getByRole('button',{name:'开启接单',exact:true})
    assert.ok(await enable.isDisabled())
    await b.panel.getByRole('checkbox').check()
    await enable.click()
    await b.panel.getByText(/已开启本机远控|本机已开启接单/).waitFor()
    const info=await api(b.page,'nexus-tasks')
    pair=info.pair_id
    assert.ok(pair && !info.secret && !info.token)
    assert.equal(info.target.permission,'read-only')
    assert.equal((await fs.stat(path.join(temp,'b-data/nexus-tasks.json'))).mode&0o077,0)
    await a.page.bringToFront()
    await a.panel.getByText(/发现.*电脑.*OfficeB/).waitFor({timeout:50000})
    await closeApp(apps.shift())
    b=await host(temp,'b',true)
    assert.equal((await api(b.page,'nexus-tasks')).pair_id,pair)
    await a.panel.getByText('测试连接').click()
    await a.panel.getByText('接单电脑已响应，项目与权限一致。').waitFor()
    assert.equal((await api(a.page,'nexus-tasks')).pair_id,pair)
    const checkOffline=await manualTurn(a.page,b.page,info)
    const bRuns=(await api(b.page,'runs')).runs
    assert.equal(bRuns.length,1)
    assert.equal(bRuns[0].request.permission_mode,'read-only')
    assert.match(bRuns[0].result,/SYNTHETIC-B-RESULT.*-END/)
    assert.ok(wires.every(w=>!w.includes('SYNTHETIC')&&!w.includes(password)&&!w.includes('OfficeB')))
    await assert.rejects(api(b.page,'nexus-tasks',{action:'disable',session:'stale'}))
    await b.panel.getByRole('button',{name:/关闭远控|关闭接单/}).click()
    await b.panel.getByText('确认关闭',{exact:true}).click()
    await a.page.bringToFront()
    await checkOffline()
    await a.panel.locator('summary').waitFor()
    for(const {panel,page} of [b,a]){
      await panel.getByText('退出登录',{exact:true}).click()
      await panel.getByText('确认退出',{exact:true}).click()
      await panel.getByText('注册新账号').waitFor()
      assert.equal((await api(page,'nexus-tasks')).role,'off')
    }
    if(modelError)throw modelError
    console.log('PASS two Electron hosts: register, login, auto-discovery, B restart, cancel, manual routing, no local inference, B-only file, reconnect, progress, paged answer, thread selection, offline, logout')
  }finally{
    if(modelError){console.error(modelError);process.exitCode=1}
    await Promise.all(apps.map(closeApp))
    for(const server of [model,relay]){server.close();server.closeAllConnections()}
    await fs.rm(temp,{recursive:true,force:true})
  }
})().catch(e=>{console.error(e);process.exitCode=1})
