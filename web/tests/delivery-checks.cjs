// A verified output, a failing input check and a separate failed generation step.
const assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {execFileSync}=require('node:child_process')
const {chromium}=require('playwright')
const {addProjectFolder,waitProject}=require('./ui-navigation.cjs')

function writeDocument(file,text){
  const parts={
    '[Content_Types].xml':'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    'word/document.xml':`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  }
  execFileSync('python3',['-c','import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w") as z:\n for name,text in json.loads(sys.argv[2]).items(): z.writestr(name,text)',file,JSON.stringify(parts)])
}

;(async()=>{
  if(!process.env.TEST_BASE_URL)throw Error('Use tests/run.cjs delivery-checks')
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-acceptance-'))
  const source=path.join(root,'template.docx'),output=path.join(root,'report.docx')
  const browser=await chromium.launch({headless:true,...process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{}})
  try{
    writeDocument(source,'VERIFIED_OUTPUT')
    const page=await browser.newPage({viewport:{width:1440,height:950}})
    const errors=[]
    page.on('pageerror',error=>errors.push(String(error)))
    page.setDefaultTimeout(20000)
    await page.goto(process.env.TEST_BASE_URL,{waitUntil:'networkidle'})
    await page.getByRole('button',{name:'打开项目文件夹',exact:true}).click()
    await addProjectFolder(page,root)
    await page.getByRole('dialog').getByRole('button',{name:'创建项目',exact:true}).click()
    await waitProject(page,path.basename(root))
    await page.getByLabel('描述你想完成的任务').fill('FILE_RECEIPT_AUDIT')
    await page.getByRole('button',{name:'发送任务',exact:true}).click()
    const files=page.getByRole('region',{name:'本轮交付文件',exact:true})
    const checks=page.getByRole('region',{name:'文件验收',exact:true})
    await files.waitFor({timeout:90000})
    await page.getByRole('button',{name:'停止任务',exact:true}).waitFor({state:'hidden'})
    const open=files.getByRole('button',{name:'打开 report.docx 的已验证版本',exact:true})
    await open.waitFor()
    assert.doesNotMatch(await files.innerText(),/template\.docx/)
    const failed=checks.getByRole('listitem').filter({hasText:'template.docx'})
    await failed.getByText('未通过',{exact:true}).waitFor()
    assert.match(await failed.innerText(),/输入文件/)
    assert.match(await failed.innerText(),/APPROVED_INPUT/)
    const blockers=checks.getByRole('region',{name:'仍需处理的任务操作'})
    await blockers.getByText(/BUNDLE_RENDER_FAILED/).waitFor()
    assert.equal(await blockers.getByRole('listitem').count(),1)
    assert.equal(await blockers.getByRole('button').count(),0)
    await open.click()
    const preview=page.getByRole('dialog',{name:'已验证版本 · report.docx'})
    await preview.getByText('VERIFIED_OUTPUT',{exact:true}).first().waitFor()
    await preview.getByRole('button',{name:'关闭',exact:true}).click()
    const sourceThread=await page.evaluate(()=>localStorage.getItem('agent-thread'))
    const workflow=process.env.TEST_BASE_URL+'/api/threads/'+sourceThread+'/workflow'
    const request={action:'fork',isolation:'shared'}
    async function post(url,data){
      const response=await page.request.post(url,{data})
      assert.ok(response.ok(),await response.text())
      return response.json()
    }
    const plan=await post(workflow+'/preview',{request})
    const fork=await post(workflow,{request,digest:plan.digest,reviewed:true,operation_id:'receipt-history-fork'})
    const child=await browser.newPage()
    await child.goto(process.env.TEST_BASE_URL+'/?thread='+encodeURIComponent(fork.thread_id))
    const inherited=child.getByRole('region',{name:'文件验收',exact:true})
    await inherited.getByText(/BUNDLE_RENDER_FAILED/).waitFor()
    await inherited.getByText('未通过',{exact:true}).waitFor()
    assert.equal(await inherited.getByRole('button',{name:/重新验证/}).count(),0)
    await child.close()
    writeDocument(source,'APPROVED_INPUT')
    const retry=failed.getByRole('button',{name:/重新验证 template.docx/})
    const attempts=[]
    await page.route('**/dev/delivery-checks/retry?*',async route=>{
      attempts.push(route.request().postDataJSON())
      const response=await route.fetch()
      await route.fulfill({response})
    })
    await retry.evaluate(button=>{button.click();button.click()})
    await checks.locator('summary').filter({hasText:'通过的检查 · 2'}).waitFor()
    assert.equal(attempts.length,1,'double click sends one recheck')
    assert.equal(typeof attempts[0].check_id,'string')
    await page.reload({waitUntil:'networkidle'})
    await checks.locator('summary').filter({hasText:'通过的检查 · 2'}).click()
    await checks.getByText('重验通过',{exact:true}).waitFor()
    await blockers.getByText(/BUNDLE_RENDER_FAILED/).waitFor()
    const verifiedBytes=fs.readFileSync(output)
    writeDocument(output,'NEW_OUTPUT')
    await open.click()
    await page.getByText(/无法打开交付文件/).waitFor()
    assert.equal(await preview.isVisible(),false)
    await checks.getByRole('button',{name:'刷新验收记录'}).click()
    await files.getByText('文件已变化',{exact:true}).waitFor()
    assert.equal(await open.count(),0)
    await page.setViewportSize({width:430,height:820})
    await page.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth)
    await page.setViewportSize({width:1440,height:950})
    const readRoute='**/dev/delivery-checks?*'
    await page.route(readRoute,route=>route.fulfill({status:403,json:{detail:'项目目录授权已变化'}}))
    await checks.getByRole('button',{name:'刷新验收记录'}).click()
    await checks.getByRole('alert').filter({hasText:'项目目录授权已变化'}).waitFor()
    assert.equal(await checks.getByRole('button',{name:/重新验证/}).count(),0)
    await page.unroute(readRoute)
    fs.writeFileSync(output,verifiedBytes)
    await checks.getByRole('button',{name:'刷新验收记录'}).click()
    await open.waitFor()
    let sendPreview
    const gate=new Promise(resolve=>{sendPreview=resolve})
    await page.route('**/dev/artifacts?*',async route=>{
      const response=await route.fetch()
      await gate
      await route.fulfill({response})
    })
    const requested=page.waitForRequest(request=>request.url().includes('/dev/artifacts?'))
    await open.click()
    await requested
    const sidebar=page.getByRole('button',{name:'显示侧边栏',exact:true})
    if(await sidebar.isVisible())await sidebar.click()
    await page.getByRole('button',{name:'新聊天',exact:true}).click()
    await files.waitFor({state:'detached'})
    const finished=page.waitForResponse(response=>response.url().includes('/dev/artifacts?'))
    sendPreview()
    await finished
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.equal(await preview.isVisible(),false,'late preview belongs only to the original thread')
    assert.equal(await checks.count(),0)
    // A read-only turn whose tool call failed transiently and later recovered must not render an empty 文件验收 card,
    // while an actual unresolved blocker on an otherwise file-less turn still renders.
    const threadRoute='**/api/threads/'+sourceThread
    await page.route(threadRoute,async route=>{
      const response=await route.fetch(),body=await response.json()
      for(const message of body.messages||[]){
        if(message.delivery){
          message.delivery={...message.delivery,files:[],changes:[]}
          delete message.delivery.verification
        }
        if(message.run_trace?.events){
          message.run_trace.events=message.run_trace.events.filter(event=>event.kind!=='verification')
          if(!message.run_trace.events.some(event=>event.kind==='tool_result'&&event.ok===false)){
            message.run_trace.events.push({kind:'tool_result',tool:'run_code',ok:false,run_id:message.run_id})
          }
        }
      }
      await route.fulfill({response,json:body})
    })
    let probeBlockers=[]
    await page.route(readRoute,async route=>{
      const runId=new URL(route.request().url()).searchParams.get('run_id')
      await route.fulfill({status:200,json:{run_id:runId,files:[],checks:[],blockers:probeBlockers}})
    })
    const emptyProbe=page.waitForResponse(response=>response.url().includes('/dev/delivery-checks?'))
    await page.goto(process.env.TEST_BASE_URL+'/?thread='+encodeURIComponent(sourceThread),{waitUntil:'networkidle'})
    await emptyProbe
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    assert.equal(await checks.count(),0,'empty probe-only turn must not show empty 文件验收 card')
    probeBlockers=[{id:'b1',tool:'run_command',reason:'PROBE_BLOCKER'}]
    await page.reload({waitUntil:'networkidle'})
    await checks.getByText(/PROBE_BLOCKER/).waitFor()
    await page.unroute(readRoute)
    await page.unroute(threadRoute)
    assert.deepEqual(errors,[])
    console.log('PASS: verified output, failed input, unresolved generation step, inherited read-only checks, version-bound preview, one recheck, reload, changed-file rejection, mobile layout, revoked access and late preview after thread switch')
  }finally{await browser.close();fs.rmSync(root,{recursive:true,force:true})}
})().catch(error=>{console.error(error);process.exitCode=1})
