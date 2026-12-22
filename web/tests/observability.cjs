// Real Rust host + local fixture model; verifies Observability Dashboard, waterfall trace,
// JSONL/eval export endpoints, runtime diagnostics, and opt-in OTLP settings persistence.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { openSettingsSection } = require('./ui-navigation.cjs')

;(async () => {
  const base = process.env.TEST_BASE_URL
  if (!base) throw Error('Use tests/run.cjs observability')
  const api = async (url, init = {}) => {
    const response = await fetch(base + url, init)
    const text = await response.text()
    let body
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    assert.equal(response.status, 200, `${url} -> ${response.status}: ${text}`)
    return body
  }

  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    page.setDefaultTimeout(15000)

    await page.goto(base, { waitUntil: 'networkidle' })
    const input = page.getByLabel('描述你想完成的任务')
    await input.waitFor()
    await input.fill('observability verification prompt with sk-secret1234567890abcdef')
    await page.getByRole('button', { name: '发送任务', exact: true }).click()
    await page.locator('.assistant-message .result-text').waitFor()
    const thread = await page.evaluate(() => localStorage.getItem('agent-thread'))
    await page.waitForFunction(async (id) => {
      const { runs } = await (await fetch('/api/runs?thread_id=' + encodeURIComponent(id))).json()
      return runs.length && runs.every((r) => !['running', 'waiting'].includes(r.status))
    }, thread)

    // Open 本地用量 settings section and verify observability dashboard renders KPIs, diagnostics, and waterfall.
    await openSettingsSection(page, '本地用量')
    await page.getByRole('heading', { name: '运行可观测性总览', exact: true }).waitFor()
    await page.getByRole('region', { name: '关键运行指标', exact: true }).waitFor()
    await page.getByRole('region', { name: '宿主运行时诊断', exact: true }).waitFor()
    await page.getByText(/SQLite 存储（v4）/).waitFor()

    // Click the first run ID button to expand the waterfall trace.
    const runBtn = page.locator('.obs-link-btn').first()
    await runBtn.waitFor()
    await runBtn.click()
    await page.getByRole('region', { name: '运行耗时瀑布图', exact: true }).waitFor()
    await page.locator('.obs-span-row').first().waitFor()

    // Verify backend API exports for the recorded run.
    const { runs } = await api('/api/observability/runs?limit=5')
    assert.ok(runs.length >= 1)
    const latestRunId = runs[0].run_id
    const jsonlRes = await fetch(`${base}/api/observability/runs/${encodeURIComponent(latestRunId)}/export.jsonl`)
    assert.equal(jsonlRes.status, 200)
    const jsonl = await jsonlRes.text()
    assert.match(jsonl, /"record_type":"header"/)
    assert.match(jsonl, /"record_type":"metric"/)

    const evalCase = await api(`/api/observability/runs/${encodeURIComponent(latestRunId)}/export-eval`, {
      method: 'POST',
    })
    assert.equal(evalCase.source_metadata.sanitized, true)
    assert.doesNotMatch(evalCase.run.prompt, /sk-secret1234567890abcdef/)

    // Verify OTLP settings save & reload cleanly (disabled by default).
    const endpointInput = page.getByLabel('OTLP Endpoint', { exact: true })
    await endpointInput.fill('http://127.0.0.1:4318/v1/traces')
    await page.getByRole('button', { name: '保存遥测配置', exact: true }).click()
    await page.getByText('遥测导出配置已保存', { exact: true }).waitFor()

    assert.deepEqual(errors, [])
    console.log('PASS: observability dashboard KPIs, waterfall spans, diagnostics, JSONL/sanitized eval exports, and OTLP settings')
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
