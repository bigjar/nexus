// Single-process account store. Long-lived session tokens are stored only as digests.
const {createHash,randomBytes,scrypt,timingSafeEqual}=require('node:crypto')
const {promisify}=require('node:util')
const fs=require('node:fs'), path=require('node:path')
const derive=promisify(scrypt)
const digest=s=>createHash('sha256').update(s).digest('hex')
const random=()=>randomBytes(32).toString('base64url')

function accounts(directory, registration=true) {
  fs.mkdirSync(directory,{recursive:true,mode:0o700})
  const file=path.join(directory,'accounts.json')
  const users=new Map(fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[])
  const sessions=new Map()
  for(const [username,user] of users)for(const session of user.sessions){
    if(session.expires>Date.now())sessions.set(session.id,{username,...session})
  }
  function save(username,user){
    const next=new Map(users).set(username,user)
    const temp=file+'.'+random()
    fs.writeFileSync(temp,JSON.stringify([...next]),{mode:0o600,flag:'wx'})
    fs.renameSync(temp,file)
    for(const old of users.get(username)?.sessions||[])sessions.delete(old.id)
    users.set(username,user)
    for(const session of user.sessions)sessions.set(session.id,{username,...session})
  }
  let active=0, start=0, attempts=0
  async function authenticate(register,{username,proof},res){
    const end=status=>res.writeHead(status).end()
    if(Date.now()-start>=60000){start=Date.now();attempts=0}
    if(++attempts>60||active>=4)return end(429)
    if(typeof username!=='string'||!/^[a-z0-9_-]{3,48}$/.test(username)||
        typeof proof!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(proof))return end(400)
    if(register&&!registration)return end(403)
    const prior=users.get(username)
    const salt=prior?.salt||random()
    active++
    let hash
    try{hash=await derive(proof,salt,32)}finally{active--}
    const current=users.get(username)
    if(register) {
      // Check after scrypt so concurrent registrations cannot both win.
      if(registration==='first'&&users.size)return end(403)
      if(current||users.size>=1000)return end(409)
    }else if(!prior||!current||!timingSafeEqual(hash,Buffer.from(current.hash,'hex')))return end(401)
    const token=random(), expires=Date.now()+30*86400000
    const valid=(current?.sessions||[]).filter(s=>s.expires>Date.now()).slice(-7)
    save(username,{salt,hash:hash.toString('hex'),sessions:[...valid,{id:digest(token),expires}]})
    res.end(JSON.stringify({token,expires}))
  }
  function resolve(header){
    if(!/^Bearer [A-Za-z0-9_-]{43}$/.test(header||''))return
    const session=sessions.get(digest(header.slice(7)))
    if(session?.expires>Date.now())return session
  }
  function logout({id,username}){
    const user=users.get(username)
    save(username,{...user,sessions:user.sessions.filter(s=>s.id!==id)})
  }
  return {authenticate,resolve,logout}
}
module.exports={accounts}
