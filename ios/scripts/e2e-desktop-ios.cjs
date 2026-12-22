#!/usr/bin/env node
// Real 3-way E2E test: Swift NexusCore (iPhone) <-> Node task-relay <-> Rust codex-workbench (desktop receiver).
const assert = require('node:assert/strict')
const {spawn} = require('node:child_process')
const {randomBytes} = require('node:crypto')
const {once} = require('node:events')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const {createRelay} = require('../../task-relay/server.cjs')

const repoRoot = path.resolve(__dirname, '../../..')
const workbenchBin = process.env.WORKBENCH_BIN || path.join(repoRoot, 'workbench/bin/debug/codex-workbench')
const webDist = path.join(repoRoot, 'workbench/web/dist')
const desktopToken = randomBytes(32).toString('base64url')
const password = randomBytes(24).toString('base64url')
const username = 'ios_desktop_e2e'
const deviceName = 'RealMacDesktop'

function toolCall(name, args, id, rawName = false) {
  return {
    role: 'assistant',
    tool_calls: [{
      id,
      type: 'function',
      function: {name: rawName ? name : 'wb_' + name, arguments: JSON.stringify(args)}
    }]
  }
}

async function api(baseUrl, endpoint, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(`${baseUrl}/api/${endpoint}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-workbench-desktop-token': desktopToken
    },
    body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  let value = null
  try { value = JSON.parse(text) } catch {}
  if (!res.ok) throw new Error(`${method} /api/${endpoint} -> ${res.status}: ${value?.detail || text}`)
  return value
}

async function run() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-ios-e2e-'))
  const dataDir = path.join(temp, 'data')
  const workspaceDir = path.join(temp, 'workspace')
  await fs.mkdir(workspaceDir, {recursive: true})
  await fs.writeFile(path.join(workspaceDir, 'README.md'), '# Demo Workspace\n')

  const wires = []
  const relay = createRelay(path.join(temp, 'relay-accounts'))
  relay.on('request', req => req.on('data', chunk => wires.push(chunk.toString())))

  let modelError = null
  const model = http.createServer(async (req, res) => {
    try {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const {messages = []} = JSON.parse(raw)
      const joined = JSON.stringify(messages)
      const toolOutputs = messages.filter(m => m.role === 'tool')
      let message
      if (joined.includes('IOS-E2E-FULL-ACCESS')) {
        message = {
          role: 'assistant',
          content: 'FULL_ACCESS_OK'
        }
      } else if (joined.includes('IOS-E2E-CANCEL-TASK')) {
        // Trigger a real approval so the task stays cleanly active/waiting until iPhone cancels it.
        message = toolCall('run_command', {
          command: 'echo SHOULD_NOT_RUN',
          sandbox_permissions: 'require_escalated',
          justification: 'Waiting for remote cancel test'
        }, 'cancel-call-1')
      } else if (toolOutputs.length === 0) {
        message = toolCall('run_command', {
          command: 'echo NEXUS_IOS_E2E_OK',
          sandbox_permissions: 'require_escalated',
          justification: 'Verify remote approval from iPhone'
        }, 'call-1')
      } else if (toolOutputs.length === 1) {
        message = toolCall('request_user_input', {
          questions: [{
            id: 'env',
            header: '部署目标',
            question: '请选择目标环境',
            options: [
              {label: '测试环境', description: '预发验证'},
              {label: '生产环境', description: '正式环境'}
            ]
          }]
        }, 'call-2', true)
      } else {
        const cmdOut = String(toolOutputs[0]?.content || '')
        const ansOut = String(toolOutputs[1]?.content || '')
        assert.ok(cmdOut.includes('NEXUS_IOS_E2E_OK'), 'Expected command output in tool response: ' + cmdOut)
        assert.ok(ansOut.includes('测试环境'), 'Expected user answer in tool response: ' + ansOut)
        message = {
          role: 'assistant',
          content: '执行成功：NEXUS_IOS_E2E_OK，目标=测试环境\n```sh\necho ok\n```\n' + '测'.repeat(1020) + '-IOS-END'
        }
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        id: 'fixture',
        choices: [{index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop'}],
        usage: {prompt_tokens: 10, completion_tokens: 10, total_tokens: 20}
      }))
    } catch (e) {
      modelError = e
      console.error('FIXTURE MODEL ERROR:', e)
      res.writeHead(400).end()
    }
  })

  let child
  try {
    for (const s of [relay, model]) {
      s.listen(0, '127.0.0.1')
      await once(s, 'listening')
    }
    const relayOrigin = `http://127.0.0.1:${relay.address().port}`
    const modelBase = `http://127.0.0.1:${model.address().port}/v1`

    // Start real Rust codex-workbench binary in desktop mode.
    child = spawn(workbenchBin, [
      '--data', dataDir,
      '--workspace', workspaceDir,
      '--web', webDist,
      '--port', '0'
    ], {
      env: {
        ...process.env,
        SHELL: '/bin/sh',
        WORKBENCH_DESKTOP_TOKEN: desktopToken
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const desktopUrl = await new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => reject(new Error(`codex-workbench did not start in time.\nstdout=${stdout}\nstderr=${stderr}`)), 30000)
      child.stdout.on('data', d => {
        stdout += d.toString()
        const m = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)
        if (m) {
          clearTimeout(timer)
          resolve(m[0])
        }
      })
      child.stderr.on('data', d => { stderr += d.toString() })
      child.once('exit', code => {
        clearTimeout(timer)
        reject(new Error(`codex-workbench exited early (${code}).\nstdout=${stdout}\nstderr=${stderr}`))
      })
    })

    // Configure fixture model, register account, and enable receiver on desktop.
    await api(desktopUrl, 'model-settings', {
      provider: 'fixture',
      model: 'fixture',
      base_url: modelBase,
      protocol: 'chat',
      context_tokens: 32000,
      output_tokens: 8192
    }, 'PUT')

    const reg = await api(desktopUrl, 'nexus-tasks', {
      action: 'register',
      origin: relayOrigin,
      username,
      password
    })
    assert.equal(reg.role, 'waiting')
    const defaultProject = reg.projects.find(p => p.id === 'default')
    assert.ok(defaultProject, 'Expected default project in nexus-tasks snapshot')

    const rec = await api(desktopUrl, 'nexus-tasks', {
      action: 'quick_receive',
      session: reg.session,
      device: deviceName,
      permission: 'workspace-write'
    })
    assert.equal(rec.role, 'receiver')

    // Run real Swift NexusCore interop test against live Rust desktop + live Node relay!
    const swiftExit = await new Promise((resolve, reject) => {
      const proc = spawn('swift', ['test', '--filter', 'testLiveDesktopRustInteropIfConfigured'], {
        cwd: path.join(repoRoot, 'workbench/ios/NexusCore'),
        env: {
          ...process.env,
          NEXUS_LIVE_DESKTOP_ORIGIN: relayOrigin,
          NEXUS_LIVE_DESKTOP_USER: username,
          NEXUS_LIVE_DESKTOP_PASS: password,
          NEXUS_LIVE_DESKTOP_DEVICE: deviceName
        },
        stdio: 'inherit'
      })
      proc.once('error', reject)
      proc.once('exit', code => resolve(code))
    })
    assert.equal(swiftExit, 0, 'Swift live desktop interop test failed')
    if (modelError) throw modelError

    // Verify runs on Rust desktop & zero plaintext leakage on the relay wire!
    const {runs} = await api(desktopUrl, 'runs')
    assert.ok(runs.length >= 2, 'Expected at least 2 runs on Rust desktop')
    assert.ok(runs.some(r => r.status === 'completed'), 'Expected a completed run')
    assert.ok(runs.some(r => r.status === 'cancelled'), 'Expected a cancelled run')

    for (const secret of [password, deviceName, 'NEXUS_IOS_E2E_OK', '测试环境', 'IOS-E2E-TASK-1', 'SHOULD_NOT_RUN']) {
      assert.ok(wires.every(w => !w.includes(secret)), `Plaintext leaked on relay wire: ${secret}`)
    }

    console.log('PASS 3-way E2E (Swift NexusCore <-> Node task-relay <-> Rust codex-workbench): login, discovery, ping capabilities, real tool approval, real user question, steps, >1000-char paginated answer, active discovery, remote cancel, zero wire leakage!')
  } finally {
    if (child && child.exitCode === null) {
      child.stdin.end()
      child.kill('SIGTERM')
      await new Promise(r => setTimeout(r, 400))
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    for (const s of [relay, model]) {
      s.close()
      s.closeAllConnections()
    }
    await fs.rm(temp, {recursive: true, force: true})
  }
}

run().catch(e => {
  console.error(e)
  process.exit(1)
})
