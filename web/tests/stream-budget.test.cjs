const {test}=require('node:test'),assert=require('node:assert/strict')
test('a new composer submission does not inherit the historical run duration',async()=>{
 const {streamGraphRun}=await import('../src/lib/stream.ts'),priorFetch=global.fetch;let submitted
 global.fetch=async(url,init)=>{assert.equal(url,'/api/runs/stream');submitted=JSON.parse(init.body);return new Response(JSON.stringify({kind:'run_complete',run_id:'run-fixture',seq:0,status:'completed'})+'\n',{headers:{'x-workbench-run-id':'run-fixture'}})}
 try{await streamGraphRun('new task','thread-fixture','read-only',false,'native',()=>{},undefined,{workspace_id:'default',isolation:'shared',review:false,acceptance:[],budget_seconds:1800,budget_tokens:2000});assert.equal(Object.hasOwn(submitted,'budget_seconds'),false);assert.equal(submitted.budget_tokens,2000)}finally{global.fetch=priorFetch}
})

test('manual remote send only posts the reviewed text once even if the acknowledgement is lost',async()=>{
 const {streamGraphRun}=await import('../src/lib/stream.ts')
 const prior=global.fetch, posts=[]
 const target={device:'Receiver',name:'Fixture',permission:'read-only'}
 global.fetch=async(url,init)=>{posts.push({url,body:JSON.parse(init.body)});throw Error('lost acknowledgement')}
 try{
  await assert.rejects(streamGraphRun('remote text','fixture','full-access',true,'native',()=>{},undefined,
    {workspace_id:'default',workspace:'/local/private',model:'not-forwarded',acceptance:[{description:'private'}]},
    undefined,undefined,undefined,[],undefined,{pair_id:'selected',target}),/避免重复发送/)
  assert.equal(posts.length,1)
  const [{url,body}]=posts
  assert.equal(url,'/api/nexus-tasks')
  assert.ok(body.client_request_id)
  assert.deepEqual(body,{action:'send',thread_id:'fixture',workspace_id:'default',client_request_id:body.client_request_id,
    pair_id:'selected',target,prompt:'remote text',reviewed:true})
 }finally{global.fetch=prior}
})
