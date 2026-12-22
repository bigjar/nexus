const fs=require('node:fs/promises')
const path=require('node:path')
const {spawnSync}=require('node:child_process')
const {chromium}=require('playwright')
const {MANIFEST,hashTree,sourceIdentity,referenceIdentity,createBuildManifest,readBuildIdentity}=require('../src/build-identity.cjs')
const {classifySignatureDetails,collectFrameworkTargets,resolveSigningIdentity,signingFlags}=require('../src/signing.cjs')
const {verifyBuildReceipt}=require('../src/build-receipt.cjs')
const {pruneDesktopPackages}=require('./prune-packages.cjs')

function run(binary,args,cwd) {
  const result=spawnSync(binary,args,{cwd,stdio:'inherit'})
  if(result.status!==0)throw Error(`${binary} failed: ${result.status}`)
}
;(async()=>{
  if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('当前打包入口只验证 macOS arm64；其他平台需构建对应 Rust 二进制并验证后再启用。')
  const desktop=path.resolve(__dirname,'..'),workbench=path.resolve(desktop,'..'),repo=workbench
  const sourceIdentityAtStart=sourceIdentity(repo)
  const reference=referenceIdentity(process.env.WORKBENCH_REFERENCE_FILE)
  const profile=process.env.WORKBENCH_DESKTOP_PROFILE || 'debug'
  const signingPlan=resolveSigningIdentity(process.env.WORKBENCH_SIGN_IDENTITY ?? 'auto')
  const signingIdentity=signingPlan.identity
  const notaryProfile=process.env.WORKBENCH_NOTARY_PROFILE
  if(notaryProfile&&signingPlan.kind!=='developer-id')throw Error('Notarization requires a Developer ID signing identity')
  if(!['debug','release'].includes(profile))throw Error('Invalid Rust profile')
  const binary=path.join(workbench,'bin',profile,'nexus')
  const compilation=verifyBuildReceipt(repo,binary,profile)
  const info=spawnSync(binary,['--build-info'],{encoding:'utf8'})
  if(info.status!==0 || !JSON.parse(info.stdout).desktop_host)throw Error('请先运行 scripts/build.sh')
  if(JSON.stringify(compilation.build)!==JSON.stringify(JSON.parse(info.stdout)))throw Error('Kernel build info does not match the successful build receipt')
  const out=process.env.WORKBENCH_DESKTOP_OUT?path.resolve(process.env.WORKBENCH_DESKTOP_OUT):path.join(workbench,'dist/desktop');await fs.mkdir(out,{recursive:true})
  const staging=await fs.mkdtemp(path.join(out,'.stage-'))
  try {
    const entitlements=path.join(staging,'entitlements.plist')
    await fs.writeFile(entitlements,'<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/><key>com.apple.security.device.audio-input</key><true/><key>com.apple.security.device.camera</key><true/><key>com.apple.security.personal-information.location</key><true/></dict></plist>')
    const signingOptions=signingFlags(signingPlan.kind,entitlements)
    const helperSigningOptions=signingFlags(signingPlan.kind)
    const source=path.join(staging,'app'),runtime=path.join(staging,'workbench')
    await fs.mkdir(source);await fs.mkdir(runtime)
    const pkg=JSON.parse(await fs.readFile(path.join(desktop,'package.json'),'utf8')),electronVersion=pkg.devDependencies.electron;delete pkg.devDependencies;delete pkg.scripts
    await fs.writeFile(path.join(source,'package.json'),JSON.stringify(pkg,null,2))
    await fs.cp(path.join(desktop,'src'),path.join(source,'src'),{recursive:true})
    await fs.cp(path.join(desktop,'assets'),path.join(source,'assets'),{recursive:true})
    await fs.copyFile(binary,path.join(runtime,'nexus'));await fs.chmod(path.join(runtime,'nexus'),0o755)
    await fs.mkdir(path.join(runtime,'computer-use'))
    await fs.cp(path.join(workbench,'computer-use/bin/NEXUS Computer Use.app'),path.join(runtime,'computer-use/NEXUS Computer Use.app'),{recursive:true})
    run('/usr/bin/strip',['-S',path.join(runtime,'nexus')])
    await fs.cp(path.join(workbench,'web/dist'),path.join(runtime,'web'),{recursive:true})
    await fs.mkdir(path.join(runtime,'browser'))
    for(const file of ['package.json','package-lock.json'])await fs.copyFile(path.join(workbench,'browser',file),path.join(runtime,'browser',file))
    await fs.cp(path.join(workbench,'browser/dist'),path.join(runtime,'browser/dist'),{recursive:true})
    run('npm',['ci','--omit=dev','--ignore-scripts','--prefer-offline'],path.join(runtime,'browser'))
    const browserExecutable=chromium.executablePath()
    await fs.access(browserExecutable)
    let browserRoot=path.dirname(browserExecutable)
    while(!path.basename(browserRoot).startsWith('chromium-')){const next=path.dirname(browserRoot);if(next===browserRoot)throw Error('无法定位 Playwright Chromium 安装目录');browserRoot=next}
    await fs.cp(browserRoot,path.join(runtime,'chromium'),{recursive:true,dereference:false,verbatimSymlinks:true})
    await fs.writeFile(path.join(runtime,'runtime.json'),JSON.stringify({profile,browserExecutable:path.join('chromium',path.relative(browserRoot,browserExecutable))},null,2))
    await fs.cp(path.join(workbench,'licenses'),path.join(runtime,'licenses'),{recursive:true})
    for(const file of ['LICENSE','NOTICE'])await fs.copyFile(path.join(repo,file),path.join(runtime,file))
    await fs.copyFile(path.join(workbench,'docs/desktop.md'),path.join(runtime,'README-desktop.md'))
    const iconset=path.join(staging,'icon.iconset');await fs.mkdir(iconset)
    const browser=await chromium.launch({headless:true})
    try {const page=await browser.newPage({viewport:{width:1024,height:1024}});await page.setContent('<style>body{margin:0}</style>'+await fs.readFile(path.join(desktop,'assets/icon.svg'),'utf8'));await page.screenshot({path:path.join(staging,'icon.png'),omitBackground:true})}finally{await browser.close()}
    for(const size of [16,32,128,256,512])for(const scale of [1,2])run('/usr/bin/sips',['-z',String(size*scale),String(size*scale),path.join(staging,'icon.png'),'--out',path.join(iconset,`icon_${size}x${size}${scale===2?'@2x':''}.png`)])
    const icon=path.join(staging,'icon.icns');run('/usr/bin/iconutil',['-c','icns',iconset,'-o',icon])
    const {packager}=await import('@electron/packager')
    const destinations=await packager({dir:source,out,name:'NEXUS',appBundleId:'com.nexus.app',appCategoryType:'public.app-category.developer-tools',platform:'darwin',arch:'arm64',electronVersion,asar:true,overwrite:true,icon,extendInfo:{NSMicrophoneUsageDescription:'Use the microphone only for voice or a separately approved App request.',NSCameraUsageDescription:'Use the camera only for an explicitly approved App request.',NSLocationWhenInUseUsageDescription:'Share location only with an explicitly approved App request.',NSLocationUsageDescription:'Share location only with an explicitly approved App request.'},extraResource:[runtime]})
    const appPath=path.join(destinations[0],'NEXUS.app')
    const packagedRuntime=path.join(appPath,'Contents/Resources/workbench')
    // Node cp rewrites relative symlinks to its source when extraResource is
    // copied. Rebase those links into the bundle before sealing it.
    async function rebase(dir) {
      for(const entry of await fs.readdir(dir,{withFileTypes:true})) {
        const file=path.join(dir,entry.name)
        if(entry.isDirectory())await rebase(file)
        else if(entry.isSymbolicLink()) {
          const link=await fs.readlink(file)
          if(path.isAbsolute(link)) {
            if(!link.startsWith(runtime+path.sep))throw Error(`Unexpected absolute runtime symlink: ${file}`)
            const target=path.join(packagedRuntime,path.relative(runtime,link))
            await fs.unlink(file);await fs.symlink(path.relative(path.dirname(file),target),file)
          }
        }
      }
    }
    await rebase(packagedRuntime)
    const appRealPath=await fs.realpath(appPath)
    async function verifyLinks(dir) {
      for(const entry of await fs.readdir(dir,{withFileTypes:true})) {
        const file=path.join(dir,entry.name)
        if(entry.isDirectory())await verifyLinks(file)
        else if(entry.isSymbolicLink()) {
          const target=await fs.realpath(file)
          if(!target.startsWith(appRealPath+path.sep))throw Error(`Runtime dependency escapes the app: ${file}`)
        }
      }
    }
    await verifyLinks(appPath)
    // Preserve the native helper's existing ad-hoc designated requirement.
    // --force --deep would otherwise re-sign that separately built bundle.
    // Seal the other nested code with the helper outside the app, then restore
    // its exact signed bytes before recording artifacts and sealing the parent.
    const packagedHelper=path.join(packagedRuntime,'computer-use/NEXUS Computer Use.app')
    const preservedHelper=path.join(staging,'preserved-computer-use.app')
    run('/usr/bin/codesign',['--verify','--strict',packagedHelper])
    if(signingPlan.kind!=='ad-hoc'){
      run('/usr/bin/codesign',['--force',...helperSigningOptions,'--sign',signingIdentity,packagedHelper])
      // Sign nested framework dylibs/helpers, frameworks, helper apps and bundled
      // Rust binaries inside-out so Hardened Runtime Team ID checks succeed.
      const {innerFiles,bundles}=collectFrameworkTargets(path.join(appPath,'Contents/Frameworks'))
      for(const file of innerFiles)run('/usr/bin/codesign',['--force',...helperSigningOptions,'--sign',signingIdentity,file])
      for(const bundle of bundles){
        const opts=bundle.endsWith('.app')?signingOptions:helperSigningOptions
        run('/usr/bin/codesign',['--force',...opts,'--sign',signingIdentity,bundle])
      }
      run('/usr/bin/codesign',['--force',...helperSigningOptions,'--sign',signingIdentity,path.join(packagedRuntime,'nexus')])
    }
    const helperIdentity=hashTree(packagedHelper).sha256
    await fs.rename(packagedHelper,preservedHelper)
    if(signingPlan.kind==='ad-hoc'){
      run('/usr/bin/codesign',['--force','--deep',...signingOptions,'--sign',signingIdentity,appPath])
    }else{
      run('/usr/bin/codesign',['--force',...signingOptions,'--sign',signingIdentity,appPath])
    }
    await fs.rename(preservedHelper,packagedHelper)
    const sourceIdentityAtEnd=sourceIdentity(repo)
    if(JSON.stringify(sourceIdentityAtStart)!==JSON.stringify(sourceIdentityAtEnd))throw Error('Product sources changed during packaging; rebuild before packaging again')
    // Deep signing changes Mach-O bytes. Record the final nested signatures,
    // then seal only the outer app so the recorded runtime digests stay valid.
    const appAsar=path.join(appPath,'Contents/Resources/app.asar')
    const signing={kind:signingPlan.kind,identity:signingPlan.label}
    const manifest=createBuildManifest({runtime:packagedRuntime,appAsar,source:sourceIdentityAtEnd,reference,version:pkg.version,profile,signing,compilation})
    await fs.writeFile(path.join(packagedRuntime,MANIFEST),JSON.stringify(manifest,null,2)+'\n')
    run('/usr/bin/codesign',['--force',...signingOptions,'--sign',signingIdentity,appPath])
    run('/usr/bin/codesign',['--verify','--deep','--strict',appPath])
    if(hashTree(packagedHelper).sha256!==helperIdentity)throw Error('Packaging changed the native helper signed bytes')
    if(readBuildIdentity(packagedRuntime,appAsar,true).verification!=='verified')throw Error('Packaged build identity mismatch after signing')
    const archive=path.join(out,'NEXUS-darwin-arm64.zip')
    await fs.rm(archive,{force:true})
    run('/usr/bin/ditto',['-c','-k','--sequesterRsrc','--keepParent',appPath,archive])
    if(signingPlan.kind!=='ad-hoc'){
      const signature=spawnSync('/usr/bin/codesign',['-dv','--verbose=4',appPath],{encoding:'utf8',maxBuffer:64000})
      const verifiedKind=signature.status===0?classifySignatureDetails(signature.stderr):'unknown'
      if(verifiedKind!==signingPlan.kind)throw Error(`Expected ${signingPlan.kind} signature, got ${verifiedKind}`)
      if(notaryProfile&&verifiedKind!=='developer-id')throw Error('Distribution notarization requires Developer ID Application')
    }
    if(notaryProfile){
      run('/usr/bin/xcrun',['notarytool','submit',archive,'--keychain-profile',notaryProfile,'--wait'])
      run('/usr/bin/xcrun',['stapler','staple',appPath])
      run('/usr/bin/xcrun',['stapler','validate',appPath])
      await fs.rm(archive);run('/usr/bin/ditto',['-c','-k','--sequesterRsrc','--keepParent',appPath,archive])
    }
    if(JSON.stringify(sourceIdentityAtStart)!==JSON.stringify(sourceIdentity(repo)))throw Error('Product sources changed before packaging completed; rebuild before installing')
    if(path.dirname(out)===path.join(workbench,'dist'))console.log('Package retention: '+JSON.stringify(await pruneDesktopPackages(path.join(workbench,'dist'),out)))
    console.log(`Desktop app: ${appPath}\nDesktop archive: ${archive}\nSigning: ${signingPlan.kind} (${signingPlan.label})\nBuild: ${manifest.buildId}\nManifest: ${path.join(packagedRuntime,MANIFEST)}`)
  }finally{await fs.rm(staging,{recursive:true,force:true})}
})().catch(error=>{console.error(error);process.exitCode=1})
