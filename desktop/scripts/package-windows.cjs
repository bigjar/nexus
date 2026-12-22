// macOS -> Windows x64. Keep the target runtime separate from Mac application data.
const fs=require('node:fs')
const path=require('node:path')
const {execFileSync}=require('node:child_process')
const {chromium}=require('playwright')
const {MANIFEST,sourceIdentity,createBuildManifest,readBuildIdentity,hashFile}=require('../src/build-identity.cjs')
const desktop=path.resolve(__dirname,'..'),wb=path.dirname(desktop),repo=path.dirname(wb)
const out=path.resolve(process.env.WORKBENCH_DESKTOP_OUT||path.join(wb,'dist/windows'))
const target='x86_64-pc-windows-gnu'
const binaries=['codex-workbench','codex-command-runner','codex-windows-sandbox-setup']
const run=(exe,args,cwd,env={})=>execFileSync(exe,args,{cwd,env:{...process.env,...env},stdio:'inherit'})
const copy=(from,to)=>fs.cpSync(from,to,{recursive:true,errorOnExist:true,force:false})
function checkPE(file){
  const fd=fs.openSync(file,'r'),buf=Buffer.alloc(64)
  try{
    fs.readSync(fd,buf,0,64,0)
    if(buf.readUInt16LE()!==0x5a4d)throw Error('Expected Windows executable: '+file)
    fs.readSync(fd,buf,0,6,buf.readUInt32LE(60))
    if(buf.readUInt32LE()!==0x4550||buf.readUInt16LE(4)!==0x8664)throw Error('Expected AMD64 PE: '+file)
  }finally{fs.closeSync(fd)}
}
async function makeIcon(file){
  const browser=await chromium.launch()
  try{
    const page=await browser.newPage({viewport:{width:256,height:256}})
    await page.setContent('<style>body{margin:0}svg{width:100%;height:100%}</style>'+fs.readFileSync(path.join(desktop,'assets/icon.svg'),'utf8'))
    const png=await page.screenshot({omitBackground:true})
    const ico=Buffer.alloc(22)
    ico.writeUInt16LE(1,2);ico.writeUInt16LE(1,4);ico.writeUInt16LE(1,10)
    ico.writeUInt16LE(32,12);ico.writeUInt32LE(png.length,14);ico.writeUInt32LE(22,18)
    fs.writeFileSync(file,Buffer.concat([ico,png]))
  }finally{await browser.close()}
}
function build(){
  run('cargo',['build','--locked','--target',target,'--no-default-features','--features','codex-workbench/app-server,codex-workbench/js-runtime',
    '-p','codex-workbench','-p','codex-windows-sandbox',...binaries.flatMap(n=>['--bin',n]),'-j',process.env.WB_BUILD_JOBS||'6'],path.join(repo,'codex-rs'),{
    CARGO_TARGET_DIR:path.join(out,'target'),CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER:'x86_64-w64-mingw32-gcc',
    CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS:'-C link-arg=-Wl,--stack,8388608 -C link-arg=-static',
    CARGO_PROFILE_DEV_DEBUG:'0',CARGO_PROFILE_DEV_INCREMENTAL:'false',CARGO_PROFILE_DEV_DEBUG_ASSERTIONS:'false',CARGO_PROFILE_DEV_STRIP:'symbols',
    CC_x86_64_pc_windows_gnu:'x86_64-w64-mingw32-gcc',CXX_x86_64_pc_windows_gnu:'x86_64-w64-mingw32-g++',AR_x86_64_pc_windows_gnu:'x86_64-w64-mingw32-ar'
  })
  for(const dir of ['browser','web']){
    run('npm',['ci','--no-audit'],path.join(wb,dir))
    run('npm',['run','build'],path.join(wb,dir))
  }
  run(process.execPath,[path.join(desktop,'node_modules/playwright/cli.js'),'install','chromium','--no-shell'],desktop,{
    PLAYWRIGHT_HOST_PLATFORM_OVERRIDE:'win64',PLAYWRIGHT_BROWSERS_PATH:path.join(out,'cache')
  })
}
// Remove only installed files. Never recursively delete a user's installation directory.
function uninstallList(root){
  const lines=[]
  function visit(dir){
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const file=path.join(dir,entry.name)
      if(entry.isDirectory())visit(file)
      else if(!entry.isFile())throw Error('Unexpected link in Windows payload')
      const rel=path.relative(root,file).split(path.sep).join('\\')
      if(/["$\r\n]/.test(rel))throw Error('Unexpected NSIS file name: '+rel)
      lines.push((entry.isDirectory()?'RMDir':'Delete')+' "$INSTDIR\\'+rel+'"')
    }
  }
  visit(root)
  return lines.join('\n')+'\n'
}
async function main(){
  const source=sourceIdentity(repo)
  const checkSource=()=>{if(JSON.stringify(source)!==JSON.stringify(sourceIdentity(repo)))throw Error('Build inputs changed')}
  fs.mkdirSync(out,{recursive:true})
  build()
  checkSource()
  const stage=fs.mkdtempSync(path.join(out,'.stage-win-'))
  try{
    const app=path.join(stage,'app'),icon=path.join(stage,'nexus.ico')
    const {scripts,devDependencies,...pkg}=require('../package.json')
    fs.mkdirSync(app)
    fs.writeFileSync(path.join(app,'package.json'),JSON.stringify(pkg))
    for(const dir of ['src','assets'])copy(path.join(desktop,dir),path.join(app,dir))
    await makeIcon(icon)
    const {packager}=await import('@electron/packager')
    const [payload]=await packager({dir:app,out,platform:'win32',arch:'x64',name:pkg.productName,asar:true,icon,
      electronVersion:devDependencies.electron,overwrite:true})
    const resources=path.join(payload,'resources'),runtime=path.join(resources,'workbench'),appAsar=path.join(resources,'app.asar')
    fs.mkdirSync(runtime)
    checkPE(path.join(payload,pkg.productName+'.exe'))
    for(const name of binaries){
      const file=name+'.exe'
      copy(path.join(out,'target',target,'debug',file),path.join(runtime,file))
      checkPE(path.join(runtime,file))
    }
    for(const file of ['LICENSE','NOTICE'])copy(path.join(repo,file),path.join(runtime,file))
    for(const file of ['licenses','upstream.lock'])copy(path.join(wb,file),path.join(runtime,file))
    copy(path.join(wb,'web/dist'),path.join(runtime,'web'))
    const service=path.join(runtime,'browser')
    for(const file of ['dist','package.json','package-lock.json'])copy(path.join(wb,'browser',file),path.join(service,file))
    run('npm',['ci','--omit=dev','--ignore-scripts','--no-bin-links','--no-audit'],service)
    const rev=require('../node_modules/playwright-core/browsers.json').browsers.find(b=>b.name==='chromium').revision
    const browserExecutable='chromium/chrome-win64/chrome.exe'
    copy(path.join(out,'cache','chromium-'+rev,'chrome-win64'),path.join(runtime,'chromium/chrome-win64'))
    checkPE(path.join(runtime,browserExecutable))
    const profile='debug'
    fs.writeFileSync(path.join(runtime,'runtime.json'),JSON.stringify({profile,browserExecutable}))
    checkSource()
    const manifest=createBuildManifest({runtime,appAsar,source,version:pkg.version,profile,signing:{kind:'unsigned'}})
    fs.writeFileSync(path.join(runtime,MANIFEST),JSON.stringify(manifest,null,2)+'\n')
    if(readBuildIdentity(runtime,appAsar,true).verification!=='verified')throw Error('Windows manifest mismatch')
    const removals=path.join(stage,'uninstall.nsh')
    fs.writeFileSync(removals,uninstallList(payload))
    const filename='NEXUS-Workbench-'+pkg.version+'-Windows-x64-Setup.exe'
    const output=path.join(stage,filename)
    run('makensis',['-V2','-DVERSION='+pkg.version,'-DOUTPUT='+output,'-DICON='+icon,'-DPAYLOAD='+payload,'-DREMOVALS='+removals,'windows.nsi'],__dirname)
    checkSource()
    fs.renameSync(output,path.join(out,filename))
    console.log(filename,manifest.buildId,hashFile(path.join(out,filename)))
  }finally{fs.rmSync(stage,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1})
