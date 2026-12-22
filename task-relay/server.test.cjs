const {test} = require('node:test')
const assert = require('node:assert/strict')
const {createRelay} = require('./server.cjs')
const {once} = require('node:events')
const fs=require('node:fs'), os=require('node:os'), path=require('node:path')

test('first registration is exclusive across concurrent requests and restarts',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-first-'))
  let server
  async function start(){
    server=createRelay(dir,{registration:'first'})
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(()=>{server.close();server.closeAllConnections();fs.rmSync(dir,{recursive:true,force:true})})
  const post=async(username,route='register')=>(await fetch('http://127.0.0.1:'+server.address().port+'/v1/'+route,{
    method:'POST',body:JSON.stringify({username,proof:'x'.repeat(43)})
  })).status
  await start()
  const statuses=await Promise.all([post('one'),post('two')])
  const winner=statuses[0]===200?'one':'two'
  assert.deepEqual(statuses.sort(),[200,403])
  server.close();server.closeAllConnections()
  await start()
  assert.equal(await post('three'),403)
  assert.equal(await post(winner,'login'),200)
})

test('registration, session persistence, device ownership, isolated requests and logout',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-relay-'))
  const account={username:'test-user',proof:'x'.repeat(43)},announcement='a'.repeat(100),data='x'.repeat(100)
  let server
  async function start(registration){
    server=createRelay(dir,{pollMs:180,requestMs:700,registration})
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  t.after(()=>{server.close();server.closeAllConnections();fs.rmSync(dir,{recursive:true,force:true})})
  function post(route,token,body={}){
    return fetch('http://127.0.0.1:'+server.address().port+'/v1/'+route,{method:'POST',
      headers:token?{authorization:'Bearer '+token}:{},body:JSON.stringify(body)})
  }
  await start(true)
  const register=await post('register',null,account)
  assert.equal(register.status,200)
  const a=(await register.json()).token
  assert.equal((await post('register',null,account)).status,409)
  assert.equal((await post('login',null,{...account,proof:'z'.repeat(43)})).status,401)
  const b=(await (await post('login',null,account)).json()).token
  const c=(await (await post('register',null,{...account,username:'other'})).json()).token
  assert.notEqual(a,b)
  const saved=fs.readFileSync(path.join(dir,'accounts.json'),'utf8')
  for(const key of [a,b,c,account.proof])assert.ok(!saved.includes(key))
  server.close();server.closeAllConnections()
  await start(false)
  assert.equal((await post('register',null,{...account,username:'closed'})).status,403)
  assert.equal((await post('device','wrong')).status,401)
  assert.equal((await post('claim',b,{announcement})).status,204)
  assert.equal((await post('claim',a,{announcement})).status,409)
  assert.equal((await post('device',c)).status,204)
  assert.deepEqual(await (await post('device',a)).json(),{announcement})
  assert.equal((await post('ask',a,{data:'not an envelope'})).status,400)
  assert.equal((await post('ask',a,{data:'x'.repeat(132000)})).status,413)
  assert.equal((await post('ask',c,{data})).status,503)
  const request=post('ask',a,{data})
  const item=await (await post('poll',b,{announcement})).json()
  assert.equal(item.data,data)
  assert.equal((await post('reply',c,item)).status,503)
  assert.equal((await post('reply',a,item)).status,403)
  assert.equal((await post('reply',b,item)).status,204)
  assert.deepEqual(await (await request).json(),{data})
  assert.equal((await post('reply',b,item)).status,404)
  assert.equal((await post('ask',a,{data})).status,504)
  assert.equal((await post('poll',b,{announcement})).status,204)
  assert.equal((await post('logout',b)).status,204)
  assert.equal((await post('device',b)).status,401)
  assert.equal((await post('device',a)).status,204)
})
