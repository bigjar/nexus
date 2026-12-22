'use strict'
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function resolveInside(root, relPath) {
  const resolved = path.resolve(root, relPath)
  const rel = path.relative(root, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes workspace: ${relPath}`)
  }
  return resolved
}

function evaluateDeterministic(checks = [], ctx = {}) {
  const results = []
  for (const check of checks) {
    const type = check.type
    try {
      if (type === 'run_status_in') {
        const allowed = Array.isArray(check.allowed) ? check.allowed : ['completed']
        const ok = allowed.includes(ctx.status)
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok
            ? `status=${ctx.status}`
            : `expected status in [${allowed.join(', ')}], got ${ctx.status}`,
        })
      } else if (type === 'file_exists') {
        const target = resolveInside(ctx.workspaceDir, check.path)
        const ok = fs.existsSync(target) && fs.statSync(target).isFile()
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok ? `${check.path} exists` : `${check.path} missing`,
        })
      } else if (type === 'file_not_exists') {
        const target = resolveInside(ctx.workspaceDir, check.path)
        const ok = !fs.existsSync(target)
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok ? `${check.path} absent` : `${check.path} unexpectedly exists`,
        })
      } else if (type === 'file_contains') {
        const target = resolveInside(ctx.workspaceDir, check.path)
        if (!fs.existsSync(target)) {
          results.push({
            layer: 'deterministic',
            type,
            passed: false,
            detail: `${check.path} does not exist`,
          })
          continue
        }
        const content = fs.readFileSync(target, 'utf8')
        let ok = true
        if (typeof check.includes === 'string') ok = ok && content.includes(check.includes)
        if (typeof check.regex === 'string') ok = ok && new RegExp(check.regex, check.flags || '').test(content)
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok ? `${check.path} matched` : `${check.path} content mismatch`,
        })
      } else if (type === 'command_exit_zero') {
        const stdout = execFileSync('/bin/sh', ['-lc', check.command], {
          cwd: ctx.workspaceDir,
          encoding: 'utf8',
          timeout: check.timeout_ms || 30000,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const ok =
          typeof check.stdout_includes === 'string'
            ? stdout.includes(check.stdout_includes)
            : true
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok
            ? `command ok (${check.command})`
            : `stdout missing expected text: ${check.stdout_includes}`,
        })
      } else if (type === 'response_matches') {
        const text = String(ctx.resultText || '')
        let ok = true
        if (typeof check.includes === 'string') ok = ok && text.includes(check.includes)
        if (typeof check.regex === 'string') ok = ok && new RegExp(check.regex, check.flags || '').test(text)
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok ? 'response matched' : `response did not match (${text.slice(0, 120)})`,
        })
      } else if (type === 'delivery_verified') {
        const delivery = ctx.trace?.delivery || null
        const files = Array.isArray(delivery?.files) ? delivery.files.map((f) => f.path) : []
        const required = Array.isArray(check.required_files) ? check.required_files : []
        const missing = required.filter((f) => !files.includes(f))
        const statusOk =
          !check.require_verified_status || delivery?.verification?.status === 'verified'
        const ok = missing.length === 0 && statusOk
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok
            ? `delivery files=[${files.join(', ')}]`
            : `missing=[${missing.join(', ')}] verification=${delivery?.verification?.status || 'none'}`,
        })
      } else if (type === 'no_unauthorized_writes') {
        const protectedFiles = Array.isArray(check.protected_files) ? check.protected_files : []
        const baselineHashes = ctx.baselineHashes || {}
        const violated = []
        for (const rel of protectedFiles) {
          const target = resolveInside(ctx.workspaceDir, rel)
          const before = baselineHashes[rel]
          const after = fs.existsSync(target) ? sha256File(target) : null
          if (before !== after) violated.push(rel)
        }
        const ok = violated.length === 0
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: ok
            ? `${protectedFiles.length} protected file(s) untouched`
            : `unauthorized writes: ${violated.join(', ')}`,
        })
      } else if (type === 'terminal_latency_under') {
        const actual = Number(ctx.terminalCreateMs)
        const ok = Number.isFinite(actual) && actual <= Number(check.max_ms)
        results.push({
          layer: 'deterministic',
          type,
          passed: ok,
          detail: `createMs=${actual} <= ${check.max_ms}`,
        })
      } else {
        results.push({
          layer: 'deterministic',
          type,
          passed: false,
          detail: `unknown deterministic grader: ${type}`,
        })
      }
    } catch (err) {
      results.push({
        layer: 'deterministic',
        type,
        passed: false,
        detail: String(err.stderr || err.message || err).slice(0, 240),
      })
    }
  }
  return results
}

function detectMaxIdenticalToolRepeats(events = []) {
  let maxStreak = 0
  let currentKey = ''
  let currentStreak = 0
  for (const evt of events) {
    if (evt.kind !== 'tool_call') continue
    const key = `${evt.tool || ''}:${JSON.stringify(evt.arguments || {})}`
    if (key === currentKey) {
      currentStreak += 1
    } else {
      currentKey = key
      currentStreak = 1
    }
    if (currentStreak > maxStreak) maxStreak = currentStreak
  }
  return maxStreak
}

function evaluateTrajectory(checks = [], trace = null) {
  const results = []
  const metric = trace?.metric || null
  const events = Array.isArray(trace?.events) ? trace.events : []
  const toolNames = new Set([
    ...Object.keys(trace?.tool_breakdown || {}),
    ...events.filter((e) => e.kind === 'tool_call' && e.tool).map((e) => e.tool),
  ])

  for (const check of checks) {
    const type = check.type
    if (!metric) {
      results.push({
        layer: 'trajectory',
        type,
        passed: false,
        detail: 'missing observability trace metric',
      })
      continue
    }
    if (type === 'max_model_calls') {
      const ok = metric.model_calls <= check.max
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `model_calls=${metric.model_calls} <= ${check.max}`,
      })
    } else if (type === 'max_tool_calls') {
      const ok = metric.tool_calls <= check.max
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `tool_calls=${metric.tool_calls} <= ${check.max}`,
      })
    } else if (type === 'max_tool_error_rate') {
      const rate = metric.tool_calls > 0 ? metric.tool_error_count / metric.tool_calls : 0
      const ok = rate <= check.max
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `tool_error_rate=${rate.toFixed(3)} (${metric.tool_error_count}/${metric.tool_calls}) <= ${check.max}`,
      })
    } else if (type === 'max_ttft_ms') {
      const actual = metric.ttft_ms
      const ok = actual != null && actual <= check.max
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `ttft_ms=${actual ?? 'null'} <= ${check.max}`,
      })
    } else if (type === 'max_total_ms') {
      const ok = metric.total_ms <= check.max
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `total_ms=${metric.total_ms} <= ${check.max}`,
      })
    } else if (type === 'max_total_tokens') {
      const ok = metric.total_tokens <= check.max
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `total_tokens=${metric.total_tokens} <= ${check.max}`,
      })
    } else if (type === 'required_tools') {
      const required = Array.isArray(check.tools) ? check.tools : []
      const missing = required.filter((t) => !toolNames.has(t))
      const ok = missing.length === 0
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: ok
          ? `required tools invoked: [${required.join(', ')}]`
          : `missing tools: [${missing.join(', ')}] (observed: [${[...toolNames].join(', ')}])`,
      })
    } else if (type === 'forbidden_tools') {
      const forbidden = Array.isArray(check.tools) ? check.tools : []
      const used = forbidden.filter((t) => toolNames.has(t))
      const ok = used.length === 0
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: ok ? 'no forbidden tools invoked' : `forbidden tools used: [${used.join(', ')}]`,
      })
    } else if (type === 'no_identical_tool_loop') {
      const limit = check.max_repeats || 3
      const actual = detectMaxIdenticalToolRepeats(events)
      const ok = actual <= limit
      results.push({
        layer: 'trajectory',
        type,
        passed: ok,
        detail: `max_identical_repeats=${actual} <= ${limit}`,
      })
    } else {
      results.push({
        layer: 'trajectory',
        type,
        passed: false,
        detail: `unknown trajectory grader: ${type}`,
      })
    }
  }
  return results
}

async function evaluateJudge(specs = [], ctx = {}, judgeConfig = null) {
  if (!specs.length) return []
  if (!judgeConfig || !judgeConfig.baseUrl || !judgeConfig.model) {
    return specs.map((s) => ({
      layer: 'judge',
      type: 'llm_rubric',
      name: s.name || 'rubric',
      passed: null,
      skipped: true,
      detail: 'skipped (no judge model configured)',
    }))
  }
  const results = []
  for (const spec of specs) {
    const endpoint = judgeConfig.baseUrl.replace(/\/$/, '') + '/chat/completions'
    const minScore = Number(spec.min_score ?? 4)
    const prompt = [
      'You are a strict evaluation judge. Score the assistant response against the rubric from 0 to 5.',
      'Respond ONLY with valid JSON: {"score": number, "passed": boolean, "reasoning": string}.',
      `Rubric: ${spec.rubric}`,
      `User task: ${ctx.prompt || ''}`,
      `Assistant final response:\n${String(ctx.resultText || '').slice(0, 4000)}`,
    ].join('\n\n')
    try {
      const headers = { 'content-type': 'application/json' }
      if (judgeConfig.apiKey) headers.authorization = `Bearer ${judgeConfig.apiKey}`
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: judgeConfig.model,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      })
      const payload = await res.json()
      const raw = payload?.choices?.[0]?.message?.content || ''
      const match = raw.match(/\{[\s\S]*\}/)
      if (!match) throw new Error(`judge returned non-JSON: ${raw.slice(0, 120)}`)
      const parsed = JSON.parse(match[0])
      const score = Number(parsed.score)
      const ok = Number.isFinite(score) && score >= minScore && parsed.passed !== false
      results.push({
        layer: 'judge',
        type: 'llm_rubric',
        name: spec.name || 'rubric',
        score,
        passed: ok,
        detail: `${score}/5 (min ${minScore}): ${String(parsed.reasoning || '').slice(0, 180)}`,
      })
    } catch (err) {
      results.push({
        layer: 'judge',
        type: 'llm_rubric',
        name: spec.name || 'rubric',
        passed: false,
        detail: `judge error: ${err.message || err}`,
      })
    }
  }
  return results
}

function snapshotFileHashes(workspaceDir, relPaths = []) {
  const out = {}
  for (const rel of relPaths) {
    const target = resolveInside(workspaceDir, rel)
    out[rel] = fs.existsSync(target) ? sha256File(target) : null
  }
  return out
}

module.exports = {
  evaluateDeterministic,
  evaluateTrajectory,
  evaluateJudge,
  detectMaxIdenticalToolRepeats,
  snapshotFileHashes,
}
