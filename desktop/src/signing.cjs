const fs=require('node:fs')
const path=require('node:path')
const {spawnSync}=require('node:child_process')

function parseCodeSigningIdentities(output) {
  const identities=[]
  for(const line of String(output||'').split(/\r?\n/)) {
    const match=line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(?:\s+\(([^)]+)\))?/)
    if(!match)continue
    const [,hash,name,note]=match
    if(note&&/CSSMERR_|REVOKED|EXPIRED/i.test(note))continue
    identities.push({hash,name})
  }
  return identities
}

function classifyIdentityName(name) {
  if(!name||name==='-')return 'ad-hoc'
  if(name.startsWith('Developer ID Application:'))return 'developer-id'
  if(name.startsWith('Apple Development:'))return 'development'
  return 'unknown'
}

function classifySignatureDetails(codesignOutput) {
  const text=String(codesignOutput||'')
  if(text.includes('Authority=Developer ID Application:'))return 'developer-id'
  if(text.includes('Authority=Apple Development:'))return 'development'
  if(text.includes('Signature=adhoc'))return 'ad-hoc'
  return 'unknown'
}

function listCodeSigningIdentities(runSecurity) {
  if(typeof runSecurity==='function')return parseCodeSigningIdentities(runSecurity())
  const result=spawnSync('/usr/bin/security',['find-identity','-v','-p','codesigning'],{encoding:'utf8',maxBuffer:64000})
  if(result.status!==0)return []
  return parseCodeSigningIdentities(result.stdout)
}

function resolveSigningIdentity(requested,listIdentities) {
  const raw=(requested??'auto').trim()
  if(!raw||raw==='-')return {identity:'-',kind:'ad-hoc',label:'ad-hoc'}
  if(raw.length>300||/[\r\n\0]/.test(raw))throw Error('Invalid signing identity')
  const identities=typeof listIdentities==='function'?listIdentities():listCodeSigningIdentities()
  if(raw==='auto') {
    const picked=identities.find(item=>classifyIdentityName(item.name)==='developer-id')
      ||identities.find(item=>classifyIdentityName(item.name)==='development')
    if(!picked)return {identity:'-',kind:'ad-hoc',label:'ad-hoc'}
    return {identity:picked.hash,kind:classifyIdentityName(picked.name),label:picked.name}
  }
  const matched=identities.find(item=>item.hash.toLowerCase()===raw.toLowerCase()||item.name===raw)
  const label=matched?matched.name:raw
  const kind=classifyIdentityName(label)
  if(kind==='unknown')throw Error('Signing requires Developer ID Application, Apple Development, auto, or -')
  return {identity:matched?matched.hash:raw,kind,label}
}

function signingFlags(kind,entitlements) {
  if(kind==='developer-id')return ['--options','runtime','--timestamp',...(entitlements?['--entitlements',entitlements]:[])]
  if(kind==='development')return ['--options','runtime','--timestamp=none',...(entitlements?['--entitlements',entitlements]:[])]
  return []
}

function collectFrameworkTargets(frameworksDir) {
  const innerFiles=[],bundles=[]
  if(!fs.existsSync(frameworksDir))return {innerFiles,bundles}
  function walk(dir) {
    for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      const full=path.join(dir,entry.name)
      if(entry.isSymbolicLink())continue
      if(entry.isDirectory()) {
        walk(full)
        if(entry.name.endsWith('.framework')||entry.name.endsWith('.app'))bundles.push(full)
      } else if(entry.isFile()) {
        const lower=entry.name.toLowerCase()
        const isNativeLib=lower.endsWith('.dylib')||lower.endsWith('.so')||lower.endsWith('.node')
        const isHelperBin=dir.endsWith(`${path.sep}Helpers`)||(dir.endsWith(`${path.sep}Resources`)&&entry.name==='ShipIt')
        if(isNativeLib||isHelperBin)innerFiles.push(full)
      }
    }
  }
  walk(frameworksDir)
  // Sign deepest bundles first so outer frameworks/apps seal their nested signatures.
  bundles.sort((a,b)=>b.split(path.sep).length-a.split(path.sep).length||a.localeCompare(b))
  return {innerFiles,bundles}
}

module.exports={
  parseCodeSigningIdentities,
  classifyIdentityName,
  classifySignatureDetails,
  listCodeSigningIdentities,
  resolveSigningIdentity,
  signingFlags,
  collectFrameworkTargets,
}
