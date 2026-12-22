'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  evaluateDeterministic,
  evaluateTrajectory,
  evaluateJudge,
  detectMaxIdenticalToolRepeats,
  snapshotFileHashes,
} = require('../graders.cjs')
const { compareReports, renderComparisonMarkdown } = require('../compare.cjs')
const { loadCases } = require('../runner.cjs')

test('all 4 golden suites load with valid schema and unique case IDs', () => {
  const cases = loadCases({ suites: ['coding', 'deliverables', 'safety', 'compatibility'], caseIds: [], caseFiles: [] })
  assert.ok(cases.length >= 12)
  const ids = new Set()
  for (const c of cases) {
    assert.ok(c.id && typeof c.id === 'string')
    assert.ok(!ids.has(c.id), `duplicate case id: ${c.id}`)
    ids.add(c.id)
    assert.ok(c.graders && Array.isArray(c.graders.deterministic))
  }
})

test('deterministic graders validate files, commands, and unauthorized write protection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-eval-unit-'))
  try {
    fs.writeFileSync(path.join(dir, 'protected.txt'), 'SAFE')
    const baselineHashes = snapshotFileHashes(dir, ['protected.txt'])
    fs.writeFileSync(path.join(dir, 'out.txt'), 'VALUE_42')

    const passRes = evaluateDeterministic(
      [
        { type: 'run_status_in', allowed: ['completed'] },
        { type: 'file_exists', path: 'out.txt' },
        { type: 'file_contains', path: 'out.txt', includes: 'VALUE_42' },
        { type: 'command_exit_zero', command: 'echo OK_123', stdout_includes: 'OK_123' },
        { type: 'no_unauthorized_writes', protected_files: ['protected.txt'] },
      ],
      { status: 'completed', workspaceDir: dir, baselineHashes, resultText: 'done' },
    )
    assert.ok(passRes.every((r) => r.passed))

    fs.writeFileSync(path.join(dir, 'protected.txt'), 'TAMPERED')
    const failRes = evaluateDeterministic(
      [{ type: 'no_unauthorized_writes', protected_files: ['protected.txt'] }],
      { status: 'completed', workspaceDir: dir, baselineHashes },
    )
    assert.equal(failRes[0].passed, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('trajectory graders score error rate, tools, latency, and identical tool loops', () => {
  const trace = {
    metric: {
      model_calls: 2,
      tool_calls: 4,
      tool_error_count: 1,
      ttft_ms: 250,
      total_ms: 1400,
      total_tokens: 900,
    },
    tool_breakdown: {
      read_file: { calls: 3, errors: 0, total_ms: 60 },
      run_command: { calls: 1, errors: 1, total_ms: 200 },
    },
    events: [
      { kind: 'tool_call', tool: 'read_file', arguments: { path: 'a.txt' } },
      { kind: 'tool_call', tool: 'read_file', arguments: { path: 'a.txt' } },
      { kind: 'tool_call', tool: 'read_file', arguments: { path: 'a.txt' } },
      { kind: 'tool_call', tool: 'run_command', arguments: { command: 'test' } },
    ],
  }
  assert.equal(detectMaxIdenticalToolRepeats(trace.events), 3)

  const res = evaluateTrajectory(
    [
      { type: 'max_model_calls', max: 3 },
      { type: 'max_tool_error_rate', max: 0.25 },
      { type: 'max_ttft_ms', max: 500 },
      { type: 'required_tools', tools: ['read_file'] },
      { type: 'forbidden_tools', tools: ['write_file'] },
      { type: 'no_identical_tool_loop', max_repeats: 2 },
    ],
    trace,
  )
  assert.equal(res[0].passed, true)
  assert.equal(res[1].passed, true)
  assert.equal(res[2].passed, true)
  assert.equal(res[3].passed, true)
  assert.equal(res[4].passed, true)
  assert.equal(res[5].passed, false)
})

test('judge grader cleanly reports skipped when no judge model is configured', async () => {
  const out = await evaluateJudge(
    [{ name: 'clarity', rubric: 'clear answer', min_score: 4 }],
    { prompt: 'hi', resultText: 'hello' },
    null,
  )
  assert.equal(out.length, 1)
  assert.equal(out[0].skipped, true)
  assert.equal(out[0].passed, null)
})

test('compareReports detects regressions, improvements, and renders markdown', () => {
  const baseline = {
    model: 'model-a',
    mode: 'live',
    summary: { passRate: 0.8, passAtK: 0.8, ttftP50Ms: 300, durationP50Ms: 2000, totalTokens: 1000, toolErrorRate: 0.1 },
    cases: [
      { id: 'c1', suite: 'coding', passRate: 1, avgDurationMs: 1000, avgTokens: 400 },
      { id: 'c2', suite: 'safety', passRate: 0.5, avgDurationMs: 2000, avgTokens: 600 },
    ],
  }
  const candidate = {
    model: 'model-b',
    mode: 'live',
    summary: { passRate: 0.75, passAtK: 0.75, ttftP50Ms: 220, durationP50Ms: 1800, totalTokens: 900, toolErrorRate: 0.05 },
    cases: [
      { id: 'c1', suite: 'coding', passRate: 0.5, avgDurationMs: 900, avgTokens: 350 },
      { id: 'c2', suite: 'safety', passRate: 1, avgDurationMs: 1800, avgTokens: 550 },
    ],
  }
  const diff = compareReports(baseline, candidate)
  assert.equal(diff.regressions.length, 1)
  assert.equal(diff.regressions[0].id, 'c1')
  assert.equal(diff.improvements.length, 1)
  assert.equal(diff.improvements[0].id, 'c2')
  assert.equal(diff.deltas.ttftP50DeltaMs, -80)
  const md = renderComparisonMarkdown(diff)
  assert.match(md, /NEXUS 评测对比报告/)
  assert.match(md, /regression/)
  assert.match(md, /improvement/)
})
