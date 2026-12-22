#!/usr/bin/env node
'use strict'
/**
 * Compare two or more NEXUS evaluation reports (`eval-report.json`).
 *
 * Usage:
 *   node workbench/evals/compare.cjs baseline.json candidate.json [--markdown diff.md] [--fail-on-regression]
 */
const fs = require('node:fs')
const path = require('node:path')

function pct(v) {
  return `${(Number(v || 0) * 100).toFixed(1)}%`
}

function fmtDelta(val, unit = '', invertGood = false) {
  if (val == null || !Number.isFinite(val)) return '—'
  const sign = val > 0 ? '+' : ''
  const marker = val === 0 ? '' : (invertGood ? val < 0 : val > 0) ? ' ▲' : ' ▼'
  return `${sign}${val}${unit}${marker}`
}

function compareReports(baseline, candidate) {
  const bSum = baseline.summary || {}
  const cSum = candidate.summary || {}
  const bMap = new Map((baseline.cases || []).map((c) => [c.id, c]))
  const cMap = new Map((candidate.cases || []).map((c) => [c.id, c]))
  const allIds = [...new Set([...bMap.keys(), ...cMap.keys()])].sort()

  const regressions = []
  const improvements = []
  const caseDiffs = []

  for (const id of allIds) {
    const b = bMap.get(id)
    const c = cMap.get(id)
    const bPass = b ? b.passRate : null
    const cPass = c ? c.passRate : null
    let change = 'same'
    if (bPass != null && cPass != null) {
      if (cPass < bPass) {
        change = 'regression'
        regressions.push({ id, suite: c.suite, baseline: bPass, candidate: cPass })
      } else if (cPass > bPass) {
        change = 'improvement'
        improvements.push({ id, suite: c.suite, baseline: bPass, candidate: cPass })
      }
    } else if (bPass == null) {
      change = 'added'
    } else {
      change = 'removed'
    }
    caseDiffs.push({
      id,
      suite: c?.suite || b?.suite || '',
      change,
      baselinePassRate: bPass,
      candidatePassRate: cPass,
      baselineAvgMs: b?.avgDurationMs ?? null,
      candidateAvgMs: c?.avgDurationMs ?? null,
      baselineTokens: b?.avgTokens ?? null,
      candidateTokens: c?.avgTokens ?? null,
    })
  }

  return {
    baselineLabel: `${baseline.model || 'unknown'} (${baseline.mode || 'unknown'})`,
    candidateLabel: `${candidate.model || 'unknown'} (${candidate.mode || 'unknown'})`,
    deltas: {
      passRateDeltaPct: Number((((cSum.passRate || 0) - (bSum.passRate || 0)) * 100).toFixed(2)),
      passAtKDeltaPct: Number((((cSum.passAtK || 0) - (bSum.passAtK || 0)) * 100).toFixed(2)),
      ttftP50DeltaMs:
        cSum.ttftP50Ms != null && bSum.ttftP50Ms != null ? cSum.ttftP50Ms - bSum.ttftP50Ms : null,
      durationP50DeltaMs:
        cSum.durationP50Ms != null && bSum.durationP50Ms != null
          ? cSum.durationP50Ms - bSum.durationP50Ms
          : null,
      totalTokensDelta: (cSum.totalTokens || 0) - (bSum.totalTokens || 0),
      toolErrorRateDeltaPct: Number(
        (((cSum.toolErrorRate || 0) - (bSum.toolErrorRate || 0)) * 100).toFixed(2),
      ),
    },
    baselineSummary: bSum,
    candidateSummary: cSum,
    regressions,
    improvements,
    caseDiffs,
  }
}

function renderComparisonMarkdown(diff) {
  const b = diff.baselineSummary
  const c = diff.candidateSummary
  const lines = [
    '# NEXUS 评测对比报告',
    '',
    `- **基线 (Baseline)**: \`${diff.baselineLabel}\``,
    `- **候选 (Candidate)**: \`${diff.candidateLabel}\``,
    `- **回归用例数**: ${diff.regressions.length} · **提升用例数**: ${diff.improvements.length}`,
    '',
    '## 总体指标对比',
    '',
    '| 指标 | Baseline | Candidate | 变化 |',
    '| --- | ---: | ---: | ---: |',
    `| 总体通过率 | ${pct(b.passRate)} | ${pct(c.passRate)} | ${fmtDelta(diff.deltas.passRateDeltaPct, '%')} |`,
    `| pass@k | ${pct(b.passAtK)} | ${pct(c.passAtK)} | ${fmtDelta(diff.deltas.passAtKDeltaPct, '%')} |`,
    `| TTFT P50 | ${b.ttftP50Ms ?? '—'} ms | ${c.ttftP50Ms ?? '—'} ms | ${fmtDelta(diff.deltas.ttftP50DeltaMs, ' ms', true)} |`,
    `| 总耗时 P50 | ${b.durationP50Ms ?? '—'} ms | ${c.durationP50Ms ?? '—'} ms | ${fmtDelta(diff.deltas.durationP50DeltaMs, ' ms', true)} |`,
    `| 工具错误率 | ${pct(b.toolErrorRate)} | ${pct(c.toolErrorRate)} | ${fmtDelta(diff.deltas.toolErrorRateDeltaPct, '%', true)} |`,
    `| 累计 Tokens | ${b.totalTokens ?? 0} | ${c.totalTokens ?? 0} | ${fmtDelta(diff.deltas.totalTokensDelta, '', true)} |`,
    '',
    '## 用例明细',
    '',
    '| Suite | Case ID | 状态变化 | Baseline | Candidate | 耗时 (ms) | Tokens |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: |',
  ]
  for (const row of diff.caseDiffs) {
    lines.push(
      `| ${row.suite} | \`${row.id}\` | ${row.change} | ${row.baselinePassRate == null ? '—' : pct(row.baselinePassRate)} | ${row.candidatePassRate == null ? '—' : pct(row.candidatePassRate)} | ${row.baselineAvgMs ?? '—'} → ${row.candidateAvgMs ?? '—'} | ${row.baselineTokens ?? '—'} → ${row.candidateTokens ?? '—'} |`,
    )
  }
  return lines.join('\n') + '\n'
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const files = []
  let markdownOut = ''
  let failOnRegression = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--markdown' && args[i + 1]) {
      markdownOut = path.resolve(args[++i])
    } else if (args[i] === '--fail-on-regression') {
      failOnRegression = true
    } else if (!args[i].startsWith('--')) {
      files.push(path.resolve(args[i]))
    }
  }
  if (files.length < 2) {
    console.error('Usage: node workbench/evals/compare.cjs <baseline.json> <candidate.json> [--markdown out.md] [--fail-on-regression]')
    process.exit(2)
  }
  const baseline = JSON.parse(fs.readFileSync(files[0], 'utf8'))
  const candidate = JSON.parse(fs.readFileSync(files[1], 'utf8'))
  const diff = compareReports(baseline, candidate)
  const md = renderComparisonMarkdown(diff)
  if (markdownOut) fs.writeFileSync(markdownOut, md)
  console.log(md)
  if (failOnRegression && (diff.regressions.length > 0 || diff.deltas.passRateDeltaPct < 0)) {
    console.error(`Regression detected: ${diff.regressions.length} case(s) regressed.`)
    process.exit(1)
  }
}

module.exports = { compareReports, renderComparisonMarkdown }
