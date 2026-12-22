const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { addProjectFolder, waitProject } = require('./ui-navigation.cjs')

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQ6vj/HwAFIgKpyfy9eQAAAABJRU5ErkJggg==',
  'base64',
)
const SVG_SAMPLE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><rect width="24" height="24" fill="#339cff"/></svg>'

;(async () => {
  const base = process.env.TEST_BASE_URL
  if (!base) throw Error('Use tests/run.cjs deliverable-images-and-new-chat')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-img-newchat-'))
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true })
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(root, 'assets/chart.png'), PNG_1X1)
  fs.writeFileSync(path.join(root, 'docs/nested.svg'), SVG_SAMPLE)
  fs.writeFileSync(
    path.join(root, 'docs/report.md'),
    [
      '# 图表交付报告',
      '',
      '![折线图](../assets/chart.png)',
      '',
      '![向量图](./nested.svg)',
      '',
      '![越权路径](file:///etc/passwd)',
    ].join('\n'),
  )
  fs.writeFileSync(
    path.join(root, 'docs/dashboard.html'),
    [
      '<!doctype html>',
      '<html><head><style>.bg{width:20px;height:20px;background-image:url("../assets/chart.png")}</style></head>',
      '<body>',
      '<img alt="HTML位图" src="../assets/chart.png">',
      '<img alt="HTML矢量图" src="./nested.svg">',
      '<div class="bg"></div>',
      '</body></html>',
    ].join('\n'),
  )

  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  })

  try {
    // 1. Verify Markdown, HTML, and standalone image deliverables against the real Rust backend.
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    page.setDefaultTimeout(15000)

    await page.goto(base, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: '打开项目文件夹', exact: true }).click()
    await addProjectFolder(page, root)
    await page.getByRole('dialog').getByRole('button', { name: '创建项目', exact: true }).click()
    const projectName = path.basename(root)
    await waitProject(page, projectName)

    // Open content panel and choose 文件 (FileEditor) from the new-tab launcher.
    await page.getByRole('button', { name: '显示内容面板', exact: true }).click()
    await page.getByRole('button', { name: '文件', exact: true }).click()
    const files = page.getByRole('region', { name: '文件编辑器', exact: true })
    await files.waitFor()
    const byPath = (p) => files.locator(`.explorer-entry[data-path="${p}"]`)

    // 1a. Markdown deliverable with relative PNG + SVG images and blocked file:///etc/passwd
    await byPath('docs').click()
    await byPath('docs/report.md').click()
    const markdown = files.getByRole('article', { name: 'Markdown 正文' })
    await markdown.getByRole('heading', { name: '图表交付报告', exact: true }).waitFor()
    await page.waitForFunction(() => {
      const png = document.querySelector('.markdown-file-preview img[alt="折线图"]')
      const svg = document.querySelector('.markdown-file-preview img[alt="向量图"]')
      return Boolean(
        png &&
          png.complete &&
          png.naturalWidth === 1 &&
          png.src.startsWith('blob:') &&
          svg &&
          svg.complete &&
          svg.naturalWidth > 0 &&
          svg.src.startsWith('blob:'),
      )
    })
    assert.equal(await page.locator('img[src^="file:"]').count(), 0, 'file: image URIs must never render')

    // 1b. HTML deliverable with local relative PNG + SVG images inlined into sandboxed iframe
    const treeToggle = files.getByRole('button', { name: '切换文件树', exact: true })
    if (!(await files.getByRole('complementary', { name: '工作区文件树' }).isVisible())) {
      await treeToggle.click()
    }
    await byPath('docs/dashboard.html').click()
    const htmlViewer = files.getByRole('region', { name: 'HTML产物预览', exact: true })
    const frame = htmlViewer.frameLocator('iframe')
    await frame.locator('img[alt="HTML位图"]').waitFor()
    await frame.locator('img[alt="HTML矢量图"]').waitFor()
    const htmlImages = await frame.locator('body').evaluate(() => {
      const png = document.querySelector('img[alt="HTML位图"]')
      const svg = document.querySelector('img[alt="HTML矢量图"]')
      const bg = getComputedStyle(document.querySelector('.bg')).backgroundImage
      return {
        pngOk: Boolean(png && png.complete && png.naturalWidth === 1 && png.src.startsWith('data:image/png;base64,')),
        svgOk: Boolean(svg && svg.complete && svg.naturalWidth > 0 && svg.src.startsWith('data:image/svg+xml;base64,')),
        bgInlined: bg.includes('data:image/png;base64,'),
      }
    })
    assert.deepEqual(htmlImages, { pngOk: true, svgOk: true, bgInlined: true })

    // 1c. Standalone PNG and SVG opened directly in FileEditor from FileTree
    if (!(await files.getByRole('complementary', { name: '工作区文件树' }).isVisible())) {
      await treeToggle.click()
    }
    await byPath('assets').click()
    await byPath('assets/chart.png').click()
    await files.getByRole('article', { name: '图片预览', exact: true }).waitFor()
    await page.waitForFunction(() => {
      const img = document.querySelector('.image-file-preview img[alt="chart.png"]')
      return Boolean(img && img.complete && img.naturalWidth === 1 && img.src.startsWith('blob:'))
    })

    if (!(await files.getByRole('complementary', { name: '工作区文件树' }).isVisible())) {
      await treeToggle.click()
    }
    await byPath('docs/nested.svg').click()
    await files.getByRole('article', { name: '图片预览', exact: true }).waitFor()
    await page.waitForFunction(() => {
      const img = document.querySelector('.image-file-preview img')
      return Boolean(img && img.complete && img.naturalWidth > 0 && img.src.startsWith('blob:'))
    })
    await files.getByRole('button', { name: '查看源代码', exact: true }).click()
    await files.getByRole('textbox', { name: '编辑文件 docs/nested.svg', exact: true }).waitFor()

    // 2. Verify creating a new conversation while another conversation is actively running.
    const page2 = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    page2.on('pageerror', (e) => errors.push(String(e)))
    page2.setDefaultTimeout(10000)

    const project = {
      id: 'proj-running',
      name: '运行中项目',
      path: root,
      available: true,
      closed: false,
    }
    const runningThread = {
      id: 'thread-running',
      title: '正在运行的对话',
      workspace_id: 'proj-running',
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-10-20T00:00:00Z',
      active_run: { id: 'run-live-1', status: 'running' },
    }
    await page2.addInitScript(() => {
      localStorage.setItem('agent-thread', 'thread-running')
      localStorage.setItem('agent-project', 'proj-running')
    })
    await page2.route('**/api/**', async (route) => {
      const url = new URL(route.request().url())
      const pathname = url.pathname
      if (pathname === '/api/runs/run-live-1/events') {
        // Keep the stream open as a live running conversation (send one delta, stay open).
        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
          body: JSON.stringify({ kind: 'model_delta', seq: 1, text: '正在处理中…' }) + '\n',
        })
        return
      }
      if (pathname === '/api/events/stream') {
        await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: '' })
        return
      }
      let data = {}
      if (pathname === '/api/health') data = { model: { provider: 'fixture', model: 'fixture', configured: true } }
      else if (pathname === '/api/runtime/sidebar') {
        data = { revision: 0, sort: 'updated_at', pinned_order: [], project_order: [], thread_order: [], sections: [], thread_sections: {} }
      } else if (pathname === '/api/runtime/projects') data = { projects: [project] }
      else if (pathname === '/api/threads') data = { threads: [runningThread] }
      else if (pathname === '/api/threads/thread-running') {
        data = {
          thread: runningThread,
          active_run: { id: 'run-live-1', status: 'running', created_at: '2026-10-20T00:00:00Z', request: { workspace_id: 'proj-running' } },
          messages: [
            { id: 'u1', role: 'user', content: '生成图表报告', run_id: 'run-live-1' },
            {
              id: 'a1',
              role: 'assistant',
              content: '已生成报告图片：\n\n![聊天交付图](assets/chart.png)',
              run_id: 'run-live-0',
              delivery: {
                version: 1,
                run_id: 'run-live-0',
                files: [{ path: 'assets/chart.png', name: 'chart.png', size: PNG_1X1.length, change: 'created' }],
                changes: [],
              },
            },
          ],
          memory: { summary_count: 0 },
          run_options: { workspace_id: 'proj-running', isolation: 'shared', review: false, acceptance: [] },
        }
      } else if (pathname === '/api/runtime/options') data = { workspaces: [{ id: 'proj-running', path: root }], profiles: {}, models: { roles: {} } }
      else if (pathname === '/api/runtime/memories') data = { memories: [] }
      else if (pathname === '/api/runs') data = { runs: [] }
      else if (pathname === '/api/scheduled-tasks') data = { tasks: [] }
      else if (pathname === '/api/schedule-notices') data = { notices: [] }
      else if (pathname === '/api/integrations/plugins') data = { installed: [], catalog: [], errors: [] }
      else if (pathname === '/api/integrations/skills') data = { skills: [], errors: [] }
      else if (pathname === '/api/integrations/connectors') data = { connectors: [] }
      else if (pathname === '/api/runtime/projects/proj-running/dev/file-target') {
        data = { path: 'assets/chart.png', name: 'chart.png', size: PNG_1X1.length, kind: 'image', version: 'v1', mime_type: 'image/png' }
      } else if (pathname === '/api/runtime/projects/proj-running/dev/file-download') {
        data = { path: 'assets/chart.png', name: 'chart.png', size: PNG_1X1.length, kind: 'image', version: 'v1', mime_type: 'image/png', data: PNG_1X1.toString('base64') }
      } else if (pathname.includes('/dev/drafts/')) {
        data = { root, revision: null, data: null, drafts: [] }
      }
      await route.fulfill({ status: 200, json: data })
    })

    await page2.goto(base, { waitUntil: 'networkidle' })
    await page2.locator('.sidebar').waitFor()

    // Also confirm chat Markdown image rendered cleanly!
    await page2.waitForFunction(() => {
      const img = document.querySelector('.markdown-message img[alt="聊天交付图"]')
      return Boolean(img && img.complete && img.naturalWidth === 1 && img.src.startsWith('blob:'))
    })

    // Confirm project "新建任务" button is ENABLED even while a conversation in this project is running!
    const projectNewBtn = page2.getByRole('button', { name: '在 运行中项目 新建任务', exact: true })
    assert.equal(await projectNewBtn.isEnabled(), true, 'project new-task button must stay enabled while a run is active')

    // Confirm project menu stays accessible, while destructive archive/remove stay disabled.
    const projectMenuBtn = page2.getByRole('button', { name: '项目菜单 运行中项目', exact: true })
    assert.equal(await projectMenuBtn.isEnabled(), true)
    await projectMenuBtn.click()
    assert.equal(await page2.getByRole('menuitem', { name: '归档全部聊天', exact: true }).isDisabled(), true)
    assert.equal(await page2.getByRole('menuitem', { name: '移除项目', exact: true }).isDisabled(), true)
    await page2.keyboard.press('Escape')

    // Click project "新建任务" button -> must immediately open a blank new conversation with enabled composer!
    await projectNewBtn.click()
    await page2.getByRole('heading', { name: /运行中项目/ }).waitFor()
    await page2.getByLabel('描述你想完成的任务').fill('并行新对话草稿 1')
    assert.equal(await page2.getByLabel('描述你想完成的任务').inputValue(), '并行新对话草稿 1')

    // Switch back to running thread, then click top-left "新聊天" button -> must also immediately open a blank new conversation!
    await page2.getByRole('button', { name: '正在运行的对话', exact: true }).click()
    await page2.getByText('生成图表报告', { exact: true }).waitFor()
    const topNewBtn = page2.getByRole('button', { name: '新聊天', exact: true })
    assert.equal(await topNewBtn.isEnabled(), true)
    await topNewBtn.click()
    await page2.getByRole('heading', { name: /运行中项目/ }).waitFor()
    await page2.getByLabel('描述你想完成的任务').fill('并行新对话草稿 2')
    assert.equal(await page2.getByLabel('描述你想完成的任务').inputValue(), '并行新对话草稿 2')

    assert.deepEqual(errors, [])
    console.log(
      'PASS: Markdown/HTML/standalone/chat deliverable images render cleanly and new conversation works while another run is active',
    )
  } finally {
    await browser.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
