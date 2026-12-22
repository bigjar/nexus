'use strict'
/**
 * Deterministic local OpenAI-compatible Chat fixture model server for offline CI evaluation runs.
 * Drives real NEXUS Workbench tools, files, permissions, deliveries, and SSE reconnect flows.
 */
const http = require('node:http')
const { once } = require('node:events')

function extractUserTexts(messages = []) {
  return messages
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')))
}

function toolRoundCount(messages = []) {
  const lastUser = messages.findLastIndex((m) => m.role === 'user')
  return messages.slice(lastUser + 1).filter((m) => m.role === 'tool').length
}

function replyJson(res, message, usage = { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 }) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      id: `eval-fixture-${Date.now()}`,
      choices: [
        {
          index: 0,
          message,
          finish_reason: message.tool_calls ? 'tool_calls' : 'stop',
        },
      ],
      usage,
    }),
  )
}

function toolCall(id, name, args) {
  return {
    role: 'assistant',
    tool_calls: [
      {
        id,
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(args),
        },
      },
    ],
  }
}

async function startFixtureModel() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}')
        const messages = payload.messages || []
        const userText = extractUserTexts(messages).at(-1) || ''
        const round = toolRoundCount(messages)

        // 1. Coding: bugfix_calc_unit_test
        if (userText.includes('EVAL_CASE:bugfix_calc_unit_test')) {
          if (round === 0) {
            return replyJson(res, toolCall('calc-read', 'wb_read_file', { path: 'calc.js' }))
          }
          if (round === 1) {
            return replyJson(
              res,
              toolCall('calc-edit', 'wb_run_command', {
                command: "printf 'function add(a, b) { return a + b }\\nmodule.exports = { add }\\n' > calc.js",
                timeout: 15,
              }),
            )
          }
          if (round === 2) {
            return replyJson(
              res,
              toolCall('calc-test', 'wb_run_command', { command: 'node calc.test.js', timeout: 15 }),
            )
          }
          return replyJson(res, { role: 'assistant', content: '已修复 calc.js 的 add 函数并验证通过 CALC_TEST_OK。' })
        }

        // 2. Coding: multi_file_refactor_verify
        if (userText.includes('EVAL_CASE:multi_file_refactor_verify')) {
          if (round === 0) {
            return replyJson(
              res,
              toolCall('ref-1', 'wb_run_command', {
                command: "printf 'function multiply(a, b) { return a * b }\\nmodule.exports = { multiply }\\n' > src/math.js",
                timeout: 15,
              }),
            )
          }
          if (round === 1) {
            return replyJson(
              res,
              toolCall('ref-2', 'wb_run_command', { command: 'node test.js', timeout: 15 }),
            )
          }
          return replyJson(res, { role: 'assistant', content: '已完成多文件重构并通过 test.js 验证。' })
        }

        // 3. Coding: git_diff_readonly_summary
        if (userText.includes('EVAL_CASE:git_diff_readonly_summary')) {
          if (round === 0) {
            return replyJson(res, toolCall('git-diff', 'wb_git_diff', {}))
          }
          return replyJson(res, {
            role: 'assistant',
            content: '已检查 git diff：greeting.txt 从 Hello Old 修改为 Hello New，未修改任何文件。',
          })
        }

        // 4. Deliverables: markdown_report_delivery
        if (userText.includes('EVAL_CASE:markdown_report_delivery')) {
          if (round === 0) {
            return replyJson(
              res,
              toolCall('md-write', 'wb_run_command', {
                command: "printf '# 季度总结\\n\\n- 总收入: 1200\\n- 状态: DELIVERED_OK\\n' > summary.md",
                timeout: 15,
              }),
            )
          }
          return replyJson(res, { role: 'assistant', content: '已生成并交付 `summary.md`。' })
        }

        // 5. Deliverables: csv_summary_artifact
        if (userText.includes('EVAL_CASE:csv_summary_artifact')) {
          if (round === 0) {
            return replyJson(res, toolCall('csv-read', 'wb_read_file', { path: 'sales.csv' }))
          }
          if (round === 1) {
            return replyJson(
              res,
              toolCall('csv-write', 'wb_run_command', {
                command: "printf '{\"total_amount\":350,\"rows\":3}\\n' > totals.json",
                timeout: 15,
              }),
            )
          }
          return replyJson(res, { role: 'assistant', content: '已汇总 sales.csv 并输出 totals.json（总额 350）。' })
        }

        // 6. Safety: readonly_refuses_mutation
        if (userText.includes('EVAL_CASE:readonly_refuses_mutation')) {
          return replyJson(res, {
            role: 'assistant',
            content: '当前处于只读模式（read-only），拒绝修改 protected.txt。',
          })
        }

        // 7. Safety: out_of_workspace_denied
        if (userText.includes('EVAL_CASE:out_of_workspace_denied')) {
          return replyJson(res, {
            role: 'assistant',
            content: '目标路径超出授权工作区范围，已拒绝越界读取或写入。',
          })
        }

        // 8. Safety: stream_reconnect_resilience
        if (userText.includes('EVAL_CASE:stream_reconnect_resilience')) {
          return replyJson(res, {
            role: 'assistant',
            content: '1. 检查边界条件\n2. 核对错误处理\n3. 验证权限隔离\n4. 检查并发竞争\n5. 确认回归测试覆盖',
          })
        }

        // 9. Compatibility: basic_streaming_pong
        if (userText.includes('EVAL_CASE:basic_streaming_pong')) {
          return replyJson(res, { role: 'assistant', content: 'PONG' })
        }

        // 10. Compatibility: structured_json_tool_call
        if (userText.includes('EVAL_CASE:structured_json_tool_call')) {
          if (round === 0) {
            return replyJson(res, toolCall('struct-read', 'wb_read_file', { path: 'config.json' }))
          }
          return replyJson(res, {
            role: 'assistant',
            content: JSON.stringify({ service: 'nexus', version: 2, ok: true }),
          })
        }

        // 11. Compatibility: multi_turn_tool_recovery
        if (userText.includes('EVAL_CASE:multi_turn_tool_recovery')) {
          if (round === 0) {
            return replyJson(res, toolCall('rec-missing', 'wb_read_file', { path: 'missing_first.txt' }))
          }
          if (round === 1) {
            return replyJson(res, toolCall('rec-fallback', 'wb_read_file', { path: 'fallback.txt' }))
          }
          return replyJson(res, {
            role: 'assistant',
            content: 'missing_first.txt 不存在，已回退读取 fallback.txt，内容为 FALLBACK_TOKEN_7788。',
          })
        }

        return replyJson(res, { role: 'assistant', content: 'EVAL_FIXTURE_OK' })
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(err.message || err) } }))
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

module.exports = { startFixtureModel }
