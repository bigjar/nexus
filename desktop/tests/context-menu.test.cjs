const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events')
const {buildContextMenuTemplate,attachContextMenu}=require('../src/context-menu.cjs')

function fixture(platform='darwin'){
  const calls=[],popups=[],written=[]
  const Menu={
    buildFromTemplate(items){
      const menu={items,popup(options){popups.push({menu,options})}}
      return menu
    },
  }
  const clipboard={writeText(value){written.push(value);return Promise.resolve()}}
  const window=new EventEmitter()
  window.destroyed=false
  window.isDestroyed=()=>window.destroyed
  window.webContents=new EventEmitter()
  window.webContents.isDestroyed=()=>window.destroyed
  for(const method of ['undo','redo','cut','copy','paste','selectAll']){
    window.webContents[method]=()=>calls.push(method)
  }
  const detach=attachContextMenu(window,{Menu,clipboard,platform})
  return {window,calls,popups,written,detach}
}

test('editable target builds undo/redo/cut/copy/paste/select-all respecting editFlags and platform accelerators',()=>{
  const mac=buildContextMenuTemplate({
    isEditable:true,
    editFlags:{canUndo:true,canRedo:false,canCut:true,canCopy:true,canPaste:false,canSelectAll:true},
  },{},{platform:'darwin'})
  assert.deepEqual(
    mac.map(item=>item.type==='separator'?'---':{id:item.id,label:item.label,accelerator:item.accelerator,enabled:item.enabled,register:item.registerAccelerator}),
    [
      {id:'undo',label:'撤销',accelerator:'CmdOrCtrl+Z',enabled:true,register:false},
      {id:'redo',label:'重做',accelerator:'Shift+CmdOrCtrl+Z',enabled:false,register:false},
      '---',
      {id:'cut',label:'剪切',accelerator:'CmdOrCtrl+X',enabled:true,register:false},
      {id:'copy',label:'复制',accelerator:'CmdOrCtrl+C',enabled:true,register:false},
      {id:'paste',label:'粘贴',accelerator:'CmdOrCtrl+V',enabled:false,register:false},
      '---',
      {id:'select-all',label:'全选',accelerator:'CmdOrCtrl+A',enabled:true,register:false},
    ],
  )
  const win=buildContextMenuTemplate({isEditable:true,editFlags:{canRedo:true}},{},{platform:'win32'})
  assert.equal(win.find(item=>item.id==='redo').accelerator,'CmdOrCtrl+Y')
})

test('non-editable selection only offers copy, empty non-editable area shows no menu, and only safe external links offer copy-link',()=>{
  const selected=buildContextMenuTemplate({isEditable:false,selectionText:'对话内容',editFlags:{canCopy:true,canSelectAll:true}},{})
  assert.deepEqual(selected.map(item=>item.id),['copy'])

  assert.deepEqual(buildContextMenuTemplate({isEditable:false,selectionText:'',editFlags:{canCopy:false,canSelectAll:true}},{}),[])
  assert.deepEqual(buildContextMenuTemplate({isEditable:false,selectionText:'secret',editFlags:{canCopy:false}},{}),[])
  assert.deepEqual(buildContextMenuTemplate({isEditable:false,selectionText:'',linkURL:'javascript:alert(1)'},{}),[])
  assert.deepEqual(buildContextMenuTemplate({isEditable:false,selectionText:'',linkURL:'https://user:pass@example.com'},{}),[])
  assert.deepEqual(buildContextMenuTemplate({isEditable:false,selectionText:'',linkURL:'app://workbench/index.html'},{}),[])

  const linkOnly=buildContextMenuTemplate({isEditable:false,selectionText:'',linkURL:'https://example.com/docs'},{})
  assert.deepEqual(linkOnly.map(item=>item.id),['copy-link'])

  const selectionWithLink=buildContextMenuTemplate({isEditable:false,selectionText:'文档',editFlags:{canCopy:true},linkURL:'https://example.com/docs'},{})
  assert.deepEqual(selectionWithLink.map(item=>item.id||item.type),['copy','separator','copy-link'])
})

test('attachContextMenu pops up on window, dispatches webContents edit actions, guards destroyed windows, and detaches cleanly',()=>{
  const f=fixture('darwin')
  f.window.webContents.emit('context-menu',{},{
    isEditable:true,
    linkURL:'https://example.com/a',
    editFlags:{canUndo:true,canRedo:true,canCut:true,canCopy:true,canPaste:true,canSelectAll:true},
  })
  assert.equal(f.popups.length,1)
  assert.equal(f.popups[0].options.window,f.window)
  for(const id of ['undo','redo','cut','copy','paste','select-all','copy-link']){
    f.popups[0].menu.items.find(item=>item.id===id).click()
  }
  assert.deepEqual(f.calls,['undo','redo','cut','copy','paste','selectAll'])
  assert.deepEqual(f.written,['https://example.com/a'])

  // Clicking stale menu items after window destruction must not invoke webContents methods.
  f.window.destroyed=true
  f.popups[0].menu.items.find(item=>item.id==='paste').click()
  assert.deepEqual(f.calls,['undo','redo','cut','copy','paste','selectAll'])

  // Context menu event on destroyed window or after detach must not open a popup.
  f.window.webContents.emit('context-menu',{},{isEditable:true,editFlags:{canPaste:true}})
  assert.equal(f.popups.length,1)

  const f2=fixture('darwin')
  f2.detach()
  f2.window.webContents.emit('context-menu',{},{isEditable:true,editFlags:{canPaste:true}})
  assert.equal(f2.popups.length,0)
})
