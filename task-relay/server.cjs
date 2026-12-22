// Run behind an HTTPS reverse proxy. Only an outstanding RPC lives in memory.
const http = require('node:http')
const {randomUUID} = require('node:crypto')

const {accounts}=require('./accounts.cjs')

function createRelay(directory, {pollMs = 20000, requestMs = 12000, registration=true} = {}) {
  const auth=accounts(directory,registration), devices=new Map()
  function release(username) {
    devices.delete(username)
    polls.get(username)?.res.writeHead(409).end()
    polls.delete(username)
    for(const [key,item] of pending)if(item.channel===username){
      pending.delete(key)
      item.res.writeHead(409).end()
    }
  }
  const polls = new Map(), pending = new Map()
  function deliver(channel) {
    const poll = polls.get(channel)
    if (!poll) return
    for (const [id, item] of pending) {
      if (item.channel !== channel || item.sent) continue
      polls.delete(channel)
      item.sent = true
      poll.res.end(JSON.stringify({id, data:item.data}))
      break
    }
  }
  function hold(map, key, item, ms, status) {
    const {res} = item
    map.set(key, item)
    const clean = () => {
      clearTimeout(timer)
      if (map.get(key) === item) map.delete(key)
    }
    const timer = setTimeout(() => {clean(); res.writeHead(status).end()}, ms)
    res.once('close', clean)
  }
  return http.createServer({requestTimeout:10000, headersTimeout:8000}, async (req, res) => {
    const end = status => res.writeHead(status).end()
    res.setHeader('cache-control','no-store')
    res.setHeader('content-type','application/json')
    if (req.method !== 'POST') return end(405)
    try {
      const chunks = []
      let size = 0
      for await (const part of req) {
        size += part.length
        if (size > 131072) return end(413)
        chunks.push(part)
      }
      if (res.destroyed) return
      const body=JSON.parse(Buffer.concat(chunks))
      if(req.url==='/v1/register'||req.url==='/v1/login'){
        return await auth.authenticate(req.url==='/v1/register',body,res)
      }
      const session=auth.resolve(req.headers.authorization)
      if(!session)return end(401)
      const channel=session.username
      const {id,data,announcement}=body
      let device=devices.get(channel)
      if(device && device.until<Date.now()){release(channel);device=undefined}
      if(req.url==='/v1/logout'){
        auth.logout(session)
        if(device?.owner===session.id)release(channel)
        return end(204)
      }
      if(req.url==='/v1/release'){
        if(device?.owner===session.id)release(channel)
        return end(204)
      }
      if(req.url==='/v1/device'){
        if(!device||device.owner===session.id)return end(204)
        return res.end(JSON.stringify({announcement:device.announcement}))
      }
      if(req.url==='/v1/claim'||req.url==='/v1/poll'){
        if(device && device.owner!==session.id)return end(409)
        if(typeof announcement!=='string'||!/^[A-Za-z0-9_-]{54,4096}$/.test(announcement))return end(400)
        devices.set(channel,{owner:session.id,announcement,until:Math.min(session.expires,Date.now()+45000)})
        if(req.url==='/v1/claim')return end(204)
      }else if(!device)return end(503)
      if (req.url === '/v1/poll') {
        if (polls.has(channel) || polls.size >= 64) return end(409)
        hold(polls, channel, {res}, pollMs, 204)
        deliver(channel)
        return
      }
      if (typeof data !== 'string' || !/^[A-Za-z0-9_-]{54,120000}$/.test(data)) return end(400)
      if (req.url === '/v1/ask') {
        if(device.owner===session.id)return end(403)
        if (pending.size >= 128) return end(429)
        hold(pending, randomUUID(), {res, channel, data, sent:false}, requestMs, 504)
        deliver(channel)
        return
      }
      if (req.url === '/v1/reply') {
        if(device.owner!==session.id)return end(403)
        const item = pending.get(id)
        if (!item?.sent || item.channel !== channel) return end(404)
        pending.delete(id)
        item.res.end(JSON.stringify({data}))
        return end(204)
      }
      end(404)
    } catch {
      if (!res.destroyed) end(400)
    }
  })
}

module.exports = {createRelay}
if (require.main === module) {
  const mode=process.env.NEXUS_REGISTRATION
  const registration=mode==='first'?'first':mode===undefined||mode==='open'
  const server = createRelay(process.env.NEXUS_RELAY_DATA||'./nexus-relay-data',{registration})
  server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => console.log('Nexus task relay on 127.0.0.1:' + server.address().port))
}
