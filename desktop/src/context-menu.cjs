const {externalUrl}=require('./config.cjs')

function buildContextMenuTemplate(params,actions,options={}){
  const flags=params?.editFlags||{},platform=options.platform||process.platform
  const link=externalUrl(params?.linkURL)
  const items=[]
  if(params?.isEditable){
    items.push(
      {id:'undo',label:'撤销',accelerator:'CmdOrCtrl+Z',registerAccelerator:false,enabled:Boolean(flags.canUndo),click:()=>actions.undo?.()},
      {id:'redo',label:'重做',accelerator:platform==='darwin'?'Shift+CmdOrCtrl+Z':'CmdOrCtrl+Y',registerAccelerator:false,enabled:Boolean(flags.canRedo),click:()=>actions.redo?.()},
      {type:'separator'},
      {id:'cut',label:'剪切',accelerator:'CmdOrCtrl+X',registerAccelerator:false,enabled:Boolean(flags.canCut),click:()=>actions.cut?.()},
      {id:'copy',label:'复制',accelerator:'CmdOrCtrl+C',registerAccelerator:false,enabled:Boolean(flags.canCopy),click:()=>actions.copy?.()},
      {id:'paste',label:'粘贴',accelerator:'CmdOrCtrl+V',registerAccelerator:false,enabled:Boolean(flags.canPaste),click:()=>actions.paste?.()},
      {type:'separator'},
      {id:'select-all',label:'全选',accelerator:'CmdOrCtrl+A',registerAccelerator:false,enabled:Boolean(flags.canSelectAll),click:()=>actions.selectAll?.()},
    )
  }else if(typeof params?.selectionText==='string'&&params.selectionText.length>0&&flags.canCopy){
    items.push({id:'copy',label:'复制',accelerator:'CmdOrCtrl+C',registerAccelerator:false,enabled:true,click:()=>actions.copy?.()})
  }
  if(link){
    if(items.length)items.push({type:'separator'})
    items.push({id:'copy-link',label:'复制链接地址',enabled:true,click:()=>actions.copyLink?.(link)})
  }
  return items
}

function attachContextMenu(window,{Menu,clipboard,platform=process.platform}){
  const contents=window?.webContents
  if(!contents)return()=>{}
  const invoke=method=>{if(!window.isDestroyed()&&!contents.isDestroyed())contents[method]?.()}
  const actions={
    undo:()=>invoke('undo'),
    redo:()=>invoke('redo'),
    cut:()=>invoke('cut'),
    copy:()=>invoke('copy'),
    paste:()=>invoke('paste'),
    selectAll:()=>invoke('selectAll'),
    copyLink:url=>{if(clipboard?.writeText)void Promise.resolve(clipboard.writeText(url)).catch(()=>{})},
  }
  const onContextMenu=(_event,params)=>{
    if(window.isDestroyed()||contents.isDestroyed())return
    const template=buildContextMenuTemplate(params,actions,{platform})
    if(!template.length)return
    Menu.buildFromTemplate(template).popup({window})
  }
  contents.on('context-menu',onContextMenu)
  return()=>{if(!contents.isDestroyed())contents.removeListener('context-menu',onContextMenu)}
}

module.exports={buildContextMenuTemplate,attachContextMenu}
