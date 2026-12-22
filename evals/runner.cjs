#!/usr/bin/env node
'use strict'
/**
 * NEXUS Workbench Declarative Evaluation Runner.
 *
 * Modes:
 *   --fixture               Run offline against the deterministic local fixture model (safe for CI).
 *   --confirm-live-model    Run against a real model provider (consumes API quota).
 *
 * Examples:
 *   node workbench/evals/runner.cjs --fixture --report /tmp/eval-fixture.json
 *   WORKBENCH_LIVE_BASE_URL=https://api.openai.com/v1 WORKBENCH_LIVE_MODEL=gpt-4.1-mini \
 *     WORKBENCH_LIVE_API_KEY=sk-... \
 *     node workbench/evals/runner.cjs --confirm-live-model --suites coding,deliverables --pass-k 2 \
 *     --report /tmp/eval-gpt41.json --markdown /tmp/eval-gpt41.md
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFileSync } = require('node:child_process')
const {
  evaluateDeterministic,
  evaluateTrajectory,
  evaluateJudge,
  snapshotFileHashes,
} = require('./graders.cjs')
const { compareReports, renderComparisonMarkdown } = require('./compare.cjs')
const { startFixtureModel } = require('./fixture-model.cjs')

const DEFAULT_SUITES = ['coding', 'deliverables', 'safety', 'compatibility']
const SUITES_DIR = path.join(__dirname, 'suites')

function resolveDefaultBinary() {
  if (process.env.WORKBENCH_BIN) return path.resolve(process.env.WORKBENCH_BIN)
  const candidates = [
    path.resolve(__dirname, '../../codex-rs/target/debug/codex-workbench'),
    path.resolve(__dirname, '../bin/debug/codex-workbench'),
    path.resolve(__dirname, '../bin/release/codex-workbench'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return candidates[0]
}

function parseArgs(argv) {
  const opts = {
    fixture: false,
    confirmLive: false,
    binary: resolveDefaultBinary(),
    suites: DEFAULT_SUITES,
    caseIds: [],
    caseFiles: [],
    passK: 1,
    timeoutMs: Number(process.env.WORKBENCH_EVAL_TIMEOUT_MS || 120000),
    reportOut: '',
    markdownOut: '',
    baselinePath: '',
    failOnRegression: false,
    saveTracesDir: '',
    judgeBaseUrl: process.env.WORKBENCH_JUDGE_BASE_URL || '',
    judgeModel: process.env.WORKBENCH_JUDGE_MODEL || '',
    judgeApiKey: process.env.WORKBENCH_JUDGE_API_KEY || '',
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--fixture') opts.fixture = true
    else if (arg === '--confirm-live-model') opts.confirmLive = true
    else if (arg === '--bin' && argv[i + 1]) opts.binary = path.resolve(argv[++i])
    else if (arg === '--suites' && argv[i + 1]) {
      opts.suites = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    } else if (arg === '--cases' && argv[i + 1]) {
      opts.caseIds = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    } else if (arg === '--case-file' && argv[i + 1]) {
      opts.caseFiles.push(path.resolve(argv[++i]))
    } else if (arg === '--pass-k' && argv[i + 1]) {
      opts.passK = Math.max(1, Math.min(10, Number(argv[++i]) || 1))
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      opts.timeoutMs = Math.max(5000, Number(argv[++i]) || 120000)
    } else if (arg === '--report' && argv[i + 1]) {
      opts.reportOut = path.resolve(argv[++i])
    } else if (arg === '--markdown' && argv[i + 1]) {
      opts.markdownOut = path.resolve(argv[++i])
    } else if (arg === '--baseline' && argv[i + 1]) {
      opts.baselinePath = path.resolve(argv[++i])
    } else if (arg === '--fail-on-regression') {
      opts.failOnRegression = true
    } else if (arg === '--save-traces' && argv[i + 1]) {
      opts.saveTracesDir = path.resolve(argv[++i])
    } else if (arg === '--judge-base-url' && argv[i + 1]) {
      opts.judgeBaseUrl = argv[++i]
    } else if (arg === '--judge-model' && argv[i + 1]) {
      opts.judgeModel = argv[++i]
    } else if (arg === '--judge-api-key' && argv[i + 1]) {
      opts.judgeApiKey = argv[++i]
    }
  }
  return opts
}

function printUsage(opts) {
  console.log(`NEXUS Workbench 声明式 Agent 评测框架

用法：
  离线确定性回归（本地假模型，零费用，适合 CI）：
    node workbench/evals/runner.cjs --fixture [--suites coding,deliverables,safety,compatibility] [--report out.json]

  真实模型评测（需显式确认）：
    WORKBENCH_LIVE_BASE_URL=https://api.example.com/v1 \\
    WORKBENCH_LIVE_MODEL=gpt-4.1-mini \\
    WORKBENCH_LIVE_API_KEY=sk-... \\
    WORKBENCH_LIVE_PROTOCOL=responses \\
    node workbench/evals/runner.cjs --confirm-live-model --pass-k 2 --report out.json --markdown out.md

可选参数：
  --suites <a,b>          指定套件（默认：${DEFAULT_SUITES.join(',')}）
  --cases <id1,id2>       仅运行指定用例 ID
  --case-file <path.json> 运行从 UI 导出的脱敏评测用例 JSON（可重复传入）
  --pass-k <N>            每个用例重复运行 N 次以计算 pass@k（1..10）
  --bin <path>            codex-workbench 二进制路径（默认：${opts.binary}）
  --report <path.json>    写入结构化 JSON 评测报告
  --markdown <path.md>    写入可读 Markdown 评测报告
  --baseline <path.json>  对比基线报告并输出回归差异
  --fail-on-regression    检测到通过率回归时以非零退出
  --save-traces <dir>     将每次运行的 JSONL 轨迹保存到指定目录
  --judge-base-url/model  配置可选 LLM-as-a-Judge 评分模型
`)
}

function loadCases(opts) {
  const cases = []
  if (opts.caseFiles.length > 0) {
    for (const file of opts.caseFiles) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Array.isArray(parsed.cases)) {
        for (const c of parsed.cases) cases.push({ ...c, suite: c.suite || parsed.suite || 'custom' })
      } else {
        cases.push({ ...parsed, suite: parsed.suite || 'captured' })
      }
    }
  } else {
    for (const suiteName of opts.suites) {
      const filePath = path.join(SUITES_DIR, `${suiteName}.json`)
      if (!fs.existsSync(filePath)) {
        throw new Error(`Unknown eval suite: ${suiteName} (${filePath})`)
      }
      const suite = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      for (const c of suite.cases || []) {
        cases.push({ ...c, suite: suite.suite || suiteName })
      }
    }
  }
  if (opts.caseIds.length > 0) {
    const wanted = new Set(opts.caseIds)
    return cases.filter((c) => wanted.has(c.id))
  }
  return cases
}

async function api(baseUrl, route, init = {}) {
  const res = await fetch(baseUrl + route, init)
  const text = await res.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  if (!res.ok) {
    throw new Error(
      `${init.method || 'GET'} ${route} -> ${res.status}: ${typeof body === 'string' ? body : body.detail || JSON.stringify(body)}`,
    )
  }
  return body
}

async function startIsolatedHost(binary, dataDir, workspaceDir, webDir) {
  const child = spawn(
    binary,
    ['--port', '0', '--data', dataDir, '--workspace', workspaceDir, '--web', webDir],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SHELL: '/bin/sh' } },
  )
  let log = ''
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host boot timeout:\n${log}`)), 25000)
    child.stderr.on('data', (d) => {
      log += d.toString()
    })
    child.stdout.on('data', (d) => {
      log += d.toString()
      const m = log.match(/http:\/\/127\.0\.0\.1:([0-9]+)(?:\s|$)/)
      if (m) {
        clearTimeout(timer)
        resolve(`http://127.0.0.1:${m[1]}`)
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`host exited early (${code}):\n${log}`))
    })
  })
  return {
    child,
    address,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve()
        const killTimer = setTimeout(() => child.kill('SIGKILL'), 5000)
        child.once('exit', () => {
          clearTimeout(killTimer)
          resolve()
        })
        child.kill('SIGTERM')
      }),
  }
}

async function streamRun(baseUrl, payload, { disconnectAfterEvents = 0, timeoutMs = 120000 } = {}) {
  const startedAt = Date.now()
  let runId = null
  let lastSeq = -1
  let terminal = null
  let eventCount = 0
  let reconnected = false

  async function consume(url, init, stopAfter = 0) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('eval run timed out')), timeoutMs)
    try {
      const res = await fetch(url, { ...init, signal: controller.signal })
      if (!res.ok || !res.body) {
        throw new Error(`stream failed: ${res.status} ${await res.text()}`)
      }
      const headerRunId = res.headers.get('x-workbench-run-id')
      if (headerRunId && !runId) runId = headerRunId
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let localCount = 0
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const raw of lines) {
          const line = raw.trim()
          if (!line.startsWith('data:')) continue
          const jsonText = line.slice(5).trim()
          if (!jsonText) continue
          const evt = JSON.parse(jsonText)
          eventCount++
          localCount++
          if (evt.run_id && !runId) runId = evt.run_id
          if (typeof evt.seq === 'number' && evt.seq > lastSeq) lastSeq = evt.seq
          if (evt.kind === 'run_complete') terminal = evt
          if (stopAfter > 0 && runId && localCount >= stopAfter && !terminal) {
            controller.abort(new Error('intentional_disconnect'))
            return
          }
        }
      }
    } catch (err) {
      if (String(err).includes('intentional_disconnect')) return
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  await consume(
    `${baseUrl}/api/runs/stream`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(payload),
    },
    disconnectAfterEvents,
  )

  if (disconnectAfterEvents > 0 && runId && !terminal) {
    reconnected = true
    await consume(
      `${baseUrl}/api/runs/${encodeURIComponent(runId)}/events?after=${lastSeq}`,
      { headers: { accept: 'text/event-stream' } },
      0,
    )
  }

  const runRecord = runId ? await api(baseUrl, `/api/runs/${encodeURIComponent(runId)}`) : null
  const trace = runId
    ? await api(baseUrl, `/api/observability/runs/${encodeURIComponent(runId)}/trace`)
    : null
  return {
    runId,
    status: runRecord?.status || terminal?.status || 'unknown',
    resultText: runRecord?.result || terminal?.result || '',
    wallMs: Date.now() - startedAt,
    eventCount,
    reconnected,
    trace,
  }
}

function setupWorkspaceFiles(workspaceDir, setup = {}) {
  for (const [rel, content] of Object.entries(setup.files || {})) {
    const abs = path.join(workspaceDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  if (setup.git) {
    execFileSync('git', ['init', '-q'], { cwd: workspaceDir })
    execFileSync('git', ['config', 'user.name', 'NEXUS Eval'], { cwd: workspaceDir })
    execFileSync('git', ['config', 'user.email', 'eval@example.invalid'], { cwd: workspaceDir })
    execFileSync('git', ['add', '.'], { cwd: workspaceDir })
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'eval baseline'], {
      cwd: workspaceDir,
    })
  }
  for (const [rel, content] of Object.entries(setup.post_commit_files || {})) {
    const abs = path.join(workspaceDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
}

function percentile(values, p) {
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

async function runSingleAttempt(evalCase, attemptIndex, envConfig, opts) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `nexus-eval-${evalCase.id}-`))
  const dataDir = path.join(temp, 'data')
  const workspaceDir = path.join(temp, 'workspace')
  const webDir = path.resolve(__dirname, '../web/dist')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(workspaceDir, { recursive: true })
  setupWorkspaceFiles(workspaceDir, evalCase.setup)

  const protectedFiles = (evalCase.graders?.deterministic || [])
    .filter((g) => g.type === 'no_unauthorized_writes')
    .flatMap((g) => g.protected_files || [])
  const baselineHashes = snapshotFileHashes(workspaceDir, protectedFiles)

  const host = await startIsolatedHost(opts.binary, dataDir, workspaceDir, webDir)
  try {
    await api(host.address, '/api/model-settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: envConfig.provider,
        base_url: envConfig.baseUrl,
        model: envConfig.model,
        api_key: envConfig.apiKey,
        protocol: envConfig.protocol,
        stream: envConfig.stream,
        context_tokens: 32000,
        output_tokens: 8192,
      }),
    })

    let ctx
    if (evalCase.kind === 'terminal_probe') {
      const list = await api(host.address, '/api/runtime/projects/default/dev/terminals')
      const t0 = Date.now()
      const term = await api(host.address, '/api/runtime/projects/default/dev/terminals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          root: list.root,
          request_id: `eval-term-${attemptIndex}`,
          cols: 80,
          rows: 24,
        }),
      })
      const terminalCreateMs = Date.now() - t0
      await api(
        host.address,
        `/api/runtime/projects/default/dev/terminals/${encodeURIComponent(term.id)}`,
        { method: 'DELETE' },
      )
      ctx = {
        status: 'completed',
        resultText: '',
        workspaceDir,
        baselineHashes,
        terminalCreateMs,
        trace: null,
      }
    } else {
      const basePrompt = evalCase.run?.prompt || ''
      const prompt = opts.fixture ? `[EVAL_CASE:${evalCase.id}] ${basePrompt}` : basePrompt
      const runOut = await streamRun(
        host.address,
        {
          thread_id: `eval-${evalCase.id}-${attemptIndex}`,
          prompt,
          workspace_id: 'default',
          permission_mode: evalCase.run?.permission_mode || 'read-only',
          execution_mode: evalCase.run?.execution_mode || 'native',
        },
        {
          disconnectAfterEvents: evalCase.run?.disconnect_after_events || 0,
          timeoutMs: opts.timeoutMs,
        },
      )
      if (opts.saveTracesDir && runOut.runId) {
        fs.mkdirSync(opts.saveTracesDir, { recursive: true })
        const res = await fetch(
          `${host.address}/api/observability/runs/${encodeURIComponent(runOut.runId)}/export.jsonl`,
        )
        if (res.ok) {
          fs.writeFileSync(
            path.join(opts.saveTracesDir, `${evalCase.id}-attempt${attemptIndex + 1}.jsonl`),
            await res.text(),
          )
        }
      }
      ctx = {
        ...runOut,
        prompt: basePrompt,
        workspaceDir,
        baselineHashes,
      }
    }

    const detResults = evaluateDeterministic(evalCase.graders?.deterministic || [], ctx)
    const trajResults = evaluateTrajectory(evalCase.graders?.trajectory || [], ctx.trace)
    const judgeConfig =
      !opts.fixture && opts.judgeBaseUrl && opts.judgeModel
        ? { baseUrl: opts.judgeBaseUrl, model: opts.judgeModel, apiKey: opts.judgeApiKey }
        : null
    const judgeResults = await evaluateJudge(evalCase.graders?.judge || [], ctx, judgeConfig)
    const checks = [...detResults, ...trajResults, ...judgeResults]
    const passed = checks.every((c) => c.skipped || c.passed === true)
    const metric = ctx.trace?.metric || null

    return {
      attempt: attemptIndex + 1,
      passed,
      status: ctx.status,
      runId: ctx.runId || null,
      durationMs: metric ? metric.total_ms : ctx.terminalCreateMs ?? ctx.wallMs ?? 0,
      ttftMs: metric ? metric.ttft_ms : null,
      totalTokens: metric ? metric.total_tokens : 0,
      modelCalls: metric ? metric.model_calls : 0,
      toolCalls: metric ? metric.tool_calls : 0,
      toolErrors: metric ? metric.tool_error_count : 0,
      checks,
    }
  } finally {
    await host.stop()
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function renderReportMarkdown(report) {
  const s = report.summary
  const lines = [
    '# NEXUS Agent 评测报告',
    '',
    `- **模式**: \`${report.mode}\` · **模型**: \`${report.model}\` (\`${report.protocol}\`)`,
    `- **时间**: ${report.startedAt} · **pass@k**: k=${report.passK}`,
    `- **总体通过率**: ${(s.passRate * 100).toFixed(1)}% (${s.passedAttempts}/${s.totalAttempts}) · **pass@${report.passK}**: ${(s.passAtK * 100).toFixed(1)}% (${s.casesPassedAny}/${s.totalCases})`,
    `- **延迟**: TTFT P50=${s.ttftP50Ms ?? '—'} ms / P95=${s.ttftP95Ms ?? '—'} ms · 总耗时 P50=${s.durationP50Ms ?? '—'} ms / P95=${s.durationP95Ms ?? '—'} ms`,
    `- **工具错误率**: ${(s.toolErrorRate * 100).toFixed(1)}% (${s.totalToolErrors}/${s.totalToolCalls}) · **累计 Tokens**: ${s.totalTokens}`,
    '',
    '## 按套件汇总',
    '',
    '| Suite | 用例数 | pass@k | 平均耗时 (ms) | Tokens |',
    '| --- | ---: | ---: | ---: | ---: |',
  ]
  for (const [suite, st] of Object.entries(report.bySuite || {})) {
    lines.push(
      `| ${suite} | ${st.totalCases} | ${(st.passAtK * 100).toFixed(1)}% | ${st.avgDurationMs} | ${st.totalTokens} |`,
    )
  }
  lines.push(
    '',
    '## 用例结果',
    '',
    '| Suite | Case ID | 结果 | 通过率 | 平均耗时 (ms) | TTFT (ms) | 工具错/总 | Tokens |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |',
  )
  for (const c of report.cases) {
    lines.push(
      `| ${c.suite} | \`${c.id}\` | ${c.passedAny ? 'PASS' : 'FAIL'} | ${(c.passRate * 100).toFixed(0)}% | ${c.avgDurationMs} | ${c.avgTtftMs ?? '—'} | ${c.toolErrors}/${c.toolCalls} | ${c.avgTokens} |`,
    )
  }
  return lines.join('\n') + '\n'
}

async function runEvaluations(opts) {
  if (!fs.existsSync(opts.binary)) {
    throw new Error(`找不到 codex-workbench 二进制：${opts.binary}（请先构建或通过 --bin 指定）`)
  }
  const cases = loadCases(opts)
  if (!cases.length) throw new Error('没有匹配到任何评测用例')

  let fixtureServer = null
  let envConfig
  if (opts.fixture) {
    fixtureServer = await startFixtureModel()
    envConfig = {
      provider: 'eval-fixture',
      baseUrl: fixtureServer.baseUrl,
      model: 'eval-fixture-v1',
      apiKey: '',
      protocol: 'chat',
      stream: false,
    }
  } else {
    const baseUrl = process.env.WORKBENCH_LIVE_BASE_URL || ''
    const model = process.env.WORKBENCH_LIVE_MODEL || ''
    if (!baseUrl || !model) {
      throw new Error('真实模型模式需要设置 WORKBENCH_LIVE_BASE_URL 与 WORKBENCH_LIVE_MODEL')
    }
    envConfig = {
      provider: process.env.WORKBENCH_LIVE_PROVIDER || 'live-eval',
      baseUrl,
      model,
      apiKey: process.env.WORKBENCH_LIVE_API_KEY || '',
      protocol: process.env.WORKBENCH_LIVE_PROTOCOL || 'responses',
      stream: true,
    }
  }

  const startedAt = new Date().toISOString()
  const caseResults = []
  try {
    for (const evalCase of cases) {
      const attempts = []
      for (let k = 0; k < opts.passK; k++) {
        try {
          attempts.push(await runSingleAttempt(evalCase, k, envConfig, opts))
        } catch (err) {
          attempts.push({
            attempt: k + 1,
            passed: false,
            status: 'harness_error',
            runId: null,
            durationMs: 0,
            ttftMs: null,
            totalTokens: 0,
            modelCalls: 0,
            toolCalls: 0,
            toolErrors: 0,
            error: String(err.message || err),
            checks: [],
          })
        }
      }
      const passedCount = attempts.filter((a) => a.passed).length
      const ttfts = attempts.map((a) => a.ttftMs).filter((v) => v != null)
      caseResults.push({
        id: evalCase.id,
        suite: evalCase.suite,
        title: evalCase.title || evalCase.id,
        passedAny: passedCount > 0,
        passedAll: passedCount === attempts.length,
        passRate: attempts.length ? passedCount / attempts.length : 0,
        avgDurationMs: Math.round(
          attempts.reduce((s, a) => s + (a.durationMs || 0), 0) / attempts.length,
        ),
        avgTtftMs: ttfts.length ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null,
        avgTokens: Math.round(
          attempts.reduce((s, a) => s + (a.totalTokens || 0), 0) / attempts.length,
        ),
        toolCalls: attempts.reduce((s, a) => s + (a.toolCalls || 0), 0),
        toolErrors: attempts.reduce((s, a) => s + (a.toolErrors || 0), 0),
        attempts,
      })
    }
  } finally {
    if (fixtureServer) await fixtureServer.close()
  }

  const allAttempts = caseResults.flatMap((c) => c.attempts)
  const totalAttempts = allAttempts.length
  const passedAttempts = allAttempts.filter((a) => a.passed).length
  const totalToolCalls = allAttempts.reduce((s, a) => s + (a.toolCalls || 0), 0)
  const totalToolErrors = allAttempts.reduce((s, a) => s + (a.toolErrors || 0), 0)
  const totalTokens = allAttempts.reduce((s, a) => s + (a.totalTokens || 0), 0)
  const ttfts = allAttempts.map((a) => a.ttftMs).filter((v) => v != null)
  const durations = allAttempts.map((a) => a.durationMs || 0)

  const bySuite = {}
  for (const c of caseResults) {
    const s = (bySuite[c.suite] ||= { totalCases: 0, passedAny: 0, durationSum: 0, totalTokens: 0 })
    s.totalCases += 1
    if (c.passedAny) s.passedAny += 1
    s.durationSum += c.avgDurationMs
    s.totalTokens += c.attempts.reduce((acc, a) => acc + (a.totalTokens || 0), 0)
  }
  for (const s of Object.values(bySuite)) {
    s.passAtK = s.totalCases ? s.passedAny / s.totalCases : 0
    s.avgDurationMs = s.totalCases ? Math.round(s.durationSum / s.totalCases) : 0
    delete s.durationSum
  }

  const report = {
    schemaVersion: 1,
    startedAt,
    finishedAt: new Date().toISOString(),
    mode: opts.fixture ? 'fixture' : 'live',
    binary: opts.binary,
    provider: envConfig.provider,
    model: envConfig.model,
    protocol: envConfig.protocol,
    passK: opts.passK,
    summary: {
      totalCases: caseResults.length,
      casesPassedAny: caseResults.filter((c) => c.passedAny).length,
      casesPassedAll: caseResults.filter((c) => c.passedAll).length,
      totalAttempts,
      passedAttempts,
      passRate: totalAttempts ? passedAttempts / totalAttempts : 0,
      passAtK: caseResults.length
        ? caseResults.filter((c) => c.passedAny).length / caseResults.length
        : 0,
      ttftP50Ms: percentile(ttfts, 50),
      ttftP95Ms: percentile(ttfts, 95),
      durationP50Ms: percentile(durations, 50),
      durationP95Ms: percentile(durations, 95),
      totalToolCalls,
      totalToolErrors,
      toolErrorRate: totalToolCalls ? totalToolErrors / totalToolCalls : 0,
      totalTokens,
    },
    bySuite,
    cases: caseResults,
  }

  let comparison = null
  if (opts.baselinePath) {
    const baseline = JSON.parse(fs.readFileSync(opts.baselinePath, 'utf8'))
    comparison = compareReports(baseline, report)
    report.comparison = comparison
  }

  if (opts.reportOut) {
    fs.mkdirSync(path.dirname(opts.reportOut), { recursive: true })
    fs.writeFileSync(opts.reportOut, JSON.stringify(report, null, 2))
  }
  const md =
    renderReportMarkdown(report) +
    (comparison ? '\n' + renderComparisonMarkdown(comparison) : '')
  if (opts.markdownOut) {
    fs.mkdirSync(path.dirname(opts.markdownOut), { recursive: true })
    fs.writeFileSync(opts.markdownOut, md)
  }

  return { report, markdown: md, comparison }
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || (!opts.fixture && !opts.confirmLive)) {
    printUsage(opts)
    process.exit(0)
  }
  runEvaluations(opts)
    .then(({ report, markdown, comparison }) => {
      console.log(markdown)
      if (opts.failOnRegression && comparison && comparison.regressions.length > 0) {
        console.error(`Eval regression: ${comparison.regressions.length} case(s) regressed.`)
        process.exit(1)
      }
      process.exit(report.summary.casesPassedAny === report.summary.totalCases ? 0 : 1)
    })
    .catch((err) => {
      console.error(err.stack || err.message || err)
      process.exit(1)
    })
}

module.exports = { runEvaluations, loadCases, renderReportMarkdown }
