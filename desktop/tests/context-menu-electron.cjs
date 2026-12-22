// Actual Electron BrowserWindow context-menu event + Menu/MenuItem + webContents edit command interop.
const {_electron:electron}=require('playwright'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path')
;(async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'nexus-context-menu-')),modulePath=path.resolve(__dirname,'../src/context-menu.cjs')
  let app,savedClipboard
  try{
    await fs.writeFile(path.join(root,'main.cjs'),`
      const {app,BrowserWindow,Menu,clipboard}=require('electron')
      app.setPath('userData',${JSON.stringify(path.join(root,'profile'))})
      app.on('window-all-closed',()=>{})
      global.popups=[]
      global.ready=app.whenReady().then(async()=>{
        const {attachContextMenu}=require(${JSON.stringify(modulePath)})
        global.win=new BrowserWindow({show:false,width:640,height:420,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}})
        attachContextMenu(global.win,{
          clipboard,
          Menu:{
            buildFromTemplate(items){
              const menu=Menu.buildFromTemplate(items)
              menu.popup=options=>{global.popups.push({menu,ownerId:options.window.id,items:menu.items.map(i=>({id:i.id,label:i.label,type:i.type,enabled:i.enabled,accelerator:i.accelerator}))})}
              return menu
            },
          },
        })
        await global.win.loadURL('data:text/html,'+encodeURIComponent(\`
          <!doctype html><meta charset="utf-8">
          <textarea id="composer" style="width:360px;height:80px"></textarea>
          <input id="secret" type="password" value="token123" />
          <p id="message">NEXUS 对话回复正文</p>
          <a id="extlink" href="https://example.com/nexus">外部链接</a>
          <div id="custom" oncontextmenu="event.preventDefault()">自定义右键区域</div>
          <div id="blank" style="width:120px;height:40px"></div>
        \`))
      })
    `)
    app=await electron.launch({args:[path.join(root,'main.cjs')],timeout:15000})
    const page=await app.firstWindow()
    await app.evaluate(()=>global.ready)
    savedClipboard=await app.evaluate(({clipboard})=>clipboard.readText())

    const pop=async index=>{
      await page.waitForTimeout(80)
      return app.evaluate((_electron,i)=>global.popups[i]?.items||null,index)
    }
    const clickItem=async(index,id)=>{
      await app.evaluate((_electron,{i,id})=>{global.popups[i].menu.getMenuItemById(id).click()},{i:index,id})
      await page.waitForTimeout(80)
    }

    // 1. Composer textarea: select all -> copy -> cut -> paste -> undo -> redo
    await app.evaluate(({clipboard})=>clipboard.writeText('剪贴板文本'))
    await page.locator('#composer').fill('你好 NEXUS 对话框')
    await page.locator('#composer').evaluate(el=>{el.focus();el.setSelectionRange(3,8)})
    await page.locator('#composer').click({button:'right'})
    const editItems=await pop(0)
    assert.deepEqual(editItems.map(i=>i.label||i.type),['撤销','重做','separator','剪切','复制','粘贴','separator','全选'])
    assert.equal(editItems.find(i=>i.id==='paste').enabled,true)
    assert.equal(editItems.find(i=>i.id==='select-all').enabled,true)

    await clickItem(0,'select-all')
    assert.deepEqual(await page.locator('#composer').evaluate(el=>({start:el.selectionStart,end:el.selectionEnd})),{start:0,end:12})

    await page.locator('#composer').click({button:'right'})
    const afterSelectAll=await pop(1)
    assert.equal(afterSelectAll.find(i=>i.id==='copy').enabled,true)
    assert.equal(afterSelectAll.find(i=>i.id==='cut').enabled,true)
    await clickItem(1,'copy')
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),'你好 NEXUS 对话框')

    await clickItem(1,'cut')
    assert.equal(await page.locator('#composer').inputValue(),'')

    await app.evaluate(({clipboard})=>clipboard.writeText('重新粘贴的内容'))
    await page.locator('#composer').click({button:'right'})
    const emptyEditable=await pop(2)
    assert.equal(emptyEditable.find(i=>i.id==='cut').enabled,false)
    assert.equal(emptyEditable.find(i=>i.id==='copy').enabled,false)
    assert.equal(emptyEditable.find(i=>i.id==='paste').enabled,true)
    await clickItem(2,'paste')
    assert.equal(await page.locator('#composer').inputValue(),'重新粘贴的内容')

    // Undo and redo via context menu
    await page.locator('#composer').click({button:'right'})
    const afterPaste=await pop(3)
    assert.equal(afterPaste.find(i=>i.id==='undo').enabled,true)
    await clickItem(3,'undo')
    assert.equal(await page.locator('#composer').inputValue(),'')
    await page.locator('#composer').click({button:'right'})
    const afterUndo=await pop(4)
    assert.equal(afterUndo.find(i=>i.id==='redo').enabled,true)
    await clickItem(4,'redo')
    assert.equal(await page.locator('#composer').inputValue(),'重新粘贴的内容')

    // 2. Password input must keep cut/copy disabled while allowing paste/select-all
    await page.locator('#secret').evaluate(el=>{el.focus();el.select()})
    await page.locator('#secret').click({button:'right'})
    const secretItems=await pop(5)
    assert.equal(secretItems.find(i=>i.id==='cut').enabled,false)
    assert.equal(secretItems.find(i=>i.id==='copy').enabled,false)
    assert.equal(secretItems.find(i=>i.id==='paste').enabled,true)
    assert.equal(secretItems.find(i=>i.id==='select-all').enabled,true)

    // 3. Selected message text offers copy and copies text to clipboard
    await page.locator('#message').evaluate(el=>{const range=document.createRange();range.selectNodeContents(el);const sel=window.getSelection();sel.removeAllRanges();sel.addRange(range)})
    await page.locator('#message').click({button:'right'})
    const msgItems=await pop(6)
    assert.deepEqual(msgItems.map(i=>i.id),['copy'])
    await clickItem(6,'copy')
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),'NEXUS 对话回复正文')

    // 4. External link offers copy-link (macOS may also smart-select the link label and offer copy)
    await page.evaluate(()=>window.getSelection().removeAllRanges())
    await page.locator('#extlink').click({button:'right'})
    const linkItems=await pop(7)
    assert.equal(linkItems.at(-1)?.id,'copy-link')
    await clickItem(7,'copy-link')
    assert.equal(await app.evaluate(({clipboard})=>clipboard.readText()),'https://example.com/nexus')

    // 5. Custom preventDefault contextmenu and empty non-editable areas do not trigger default context menu
    const beforeIgnored=await app.evaluate(()=>global.popups.length)
    await page.locator('#custom').click({button:'right'})
    await page.locator('#blank').click({button:'right'})
    await page.waitForTimeout(100)
    assert.equal(await app.evaluate(()=>global.popups.length),beforeIgnored)

    console.log('PASS: actual Electron context-menu in textarea (cut/copy/paste/select-all), password protection, selected message copy, link copy, and custom menu non-interference')
  }finally{
    if(app){
      if(typeof savedClipboard==='string')await app.evaluate(({clipboard},text)=>clipboard.writeText(text),savedClipboard).catch(()=>{})
      await app.evaluate(({BrowserWindow})=>{for(const win of BrowserWindow.getAllWindows())win.destroy()}).catch(()=>{})
      await app.close()
    }
    await fs.rm(root,{recursive:true,force:true})
  }
})().catch(error=>{console.error(error);process.exitCode=1})
