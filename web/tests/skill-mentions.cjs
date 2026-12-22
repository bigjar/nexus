const draftFixture = require('./draft-fixture.cjs')()
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')

;(async () => {
  const screenshots = process.env.SCREENSHOT_DIR || '/tmp/codex-workbench-skill-mentions'
  fs.mkdirSync(screenshots, { recursive: true })
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
    const errors = []
    page.on('pageerror', error => errors.push(String(error)))

    const skills = [
      {
        id: 'skill:ppt-maker',
        name: 'ppt-maker',
        display_name: 'PPT 制作助手',
        description: '生成精美的演示文稿与旅游攻略幻灯片',
        path: 'skills/ppt-maker/SKILL.md',
        source: 'imported',
        enabled: true,
        parent_enabled: true,
        removable: true,
      },
      {
        id: 'skill:finance-crawler',
        name: 'finance-crawler',
        display_name: '金融爬虫',
        description: '抓取财报与行情数据',
        path: 'skills/finance-crawler/SKILL.md',
        source: 'local',
        enabled: true,
        parent_enabled: true,
        removable: false,
      },
      {
        id: 'skill:disabled-demo',
        name: 'disabled-demo',
        display_name: '已停用技能',
        description: '不应出现在补全中',
        path: 'skills/disabled-demo/SKILL.md',
        source: 'imported',
        enabled: false,
        parent_enabled: true,
        removable: true,
      },
    ]

    await page.addInitScript(() => localStorage.setItem('agent-thread', 'skill-mention-thread'))
    await page.route('**/api/**', async route => {
      if (await draftFixture(route)) return
      const url = new URL(route.request().url())
      const pathname = url.pathname
      let data = {}
      if (pathname === '/api/health') data = { model: { provider: 'fixture', model: 'fixture', configured: true } }
      else if (pathname === '/api/threads') data = { threads: [{ id: 'skill-mention-thread', title: '技能引用测试', workspace_id: 'default' }] }
      else if (pathname === '/api/threads/skill-mention-thread') {
        data = {
          thread: { id: 'skill-mention-thread', title: '技能引用测试', workspace_id: 'default' },
          messages: [
            { id: 1, role: 'user', content: '用 $ppt-maker 整理 @README.md 并保留 $HOME 与 test@example.com' },
            { id: 2, role: 'assistant', content: '好的，已按要求加载技能。' },
          ],
          memory: { summary_count: 0 },
          run_options: { workspace_id: 'default', isolation: 'shared', review: false, acceptance: [] },
        }
      }
      else if (pathname === '/api/runtime/projects') data = { projects: [{ id: 'default', name: 'demo-repo', path: '/tmp/demo', available: true }] }
      else if (pathname === '/api/runtime/options') data = { workspaces: [{ id: 'default', path: '/tmp/demo' }], profiles: {}, models: { roles: {} } }
      else if (pathname === '/api/runtime/memories') data = { memories: [] }
      else if (pathname === '/api/runs') data = { runs: [] }
      else if (pathname === '/api/scheduled-tasks') data = { tasks: [] }
      else if (pathname === '/api/integrations/plugins') data = { installed: [], catalog: [], errors: [] }
      else if (pathname === '/api/integrations/skills') data = { skills, errors: [] }
      else if (pathname === '/api/integrations/connectors') data = { connectors: [] }
      else if (pathname.endsWith('/dev/files')) {
        data = {
          entries: [
            { name: 'README.md', path: 'README.md', directory: false },
            { name: 'src', path: 'src', directory: true },
          ],
        }
      } else if (pathname.endsWith('/dev/files/search')) {
        const q = (url.searchParams.get('q') || '').toLowerCase()
        const all = [{ path: 'README.md' }, { path: 'src/App.tsx' }]
        data = { results: all.filter(f => f.path.toLowerCase().includes(q)) }
      }
      await route.fulfill({ status: 200, json: data })
    })

    await page.goto(process.env.TEST_BASE_URL, { waitUntil: 'networkidle' })
    const input = page.getByLabel('描述你想完成的任务')
    await input.waitFor()
    await input.click()

    // 0. Sent user message renders skill and file mentions as badges while leaving $HOME and email plain
    const bubble = page.locator('.user-message-bubble').first()
    await bubble.waitFor()
    assert.deepEqual(await bubble.locator('.skill-mention').allInnerTexts(), ['ppt-maker'])
    assert.deepEqual(await bubble.locator('.file-mention').allInnerTexts(), ['README.md'])
    assert.ok((await bubble.innerText()).includes('$HOME'))
    assert.ok((await bubble.innerText()).includes('test@example.com'))

    // 1. Typing @ right after Chinese text (without space) shows enabled skills + files, excluding disabled
    await input.type('帮我用@')
    const menu = page.locator('.composer-mention-menu')
    await menu.waitFor()
    await menu.getByText('PPT 制作助手', { exact: true }).waitFor()
    await menu.getByText('金融爬虫', { exact: true }).waitFor()
    await menu.getByText('README.md', { exact: true }).waitFor()
    assert.equal(await menu.getByText('已停用技能', { exact: true }).count(), 0)
    await page.screenshot({ path: screenshots + '/at-mention-menu.png' })

    // 2. Filtering by Chinese description matches skill and inserts $skill-name with inline highlight
    await input.type('旅游')
    await page.waitForFunction(() => document.querySelectorAll('.composer-mention-item').length === 1)
    await page.keyboard.press('Enter')
    assert.equal(await input.inputValue(), '帮我用$ppt-maker ')
    assert.equal(await menu.count(), 0)
    assert.equal(await input.getAttribute('spellcheck'), 'false')
    assert.deepEqual(await page.locator('.composer-inline-skill').allInnerTexts(), ['$ppt-maker'])

    // 3. Typing $ shows skills only (no files) and Tab inserts $skill-name
    await input.type('配合$金融')
    await menu.waitFor()
    await menu.getByText('金融爬虫', { exact: true }).waitFor()
    assert.equal(await menu.getByText('README.md', { exact: true }).count(), 0)
    await page.keyboard.press('Tab')
    assert.equal(await input.inputValue(), '帮我用$ppt-maker 配合$finance-crawler ')
    assert.deepEqual(await page.locator('.composer-inline-skill').allInnerTexts(), ['$ppt-maker', '$finance-crawler'])

    // 4. File mention via @ highlights inline, and email address does not trigger mention or highlight
    await input.type('发给test@example.com参考@READ')
    await menu.waitFor()
    await menu.getByText('README.md', { exact: true }).waitFor()
    await page.keyboard.press('Enter')
    assert.equal(await input.inputValue(), '帮我用$ppt-maker 配合$finance-crawler 发给test@example.com参考@README.md ')
    assert.deepEqual(await page.locator('.composer-inline-file').allInnerTexts(), ['@README.md'])
    await page.screenshot({ path: screenshots + '/composer-inline-highlight.png' })

    // 5. Invalidating a skill name removes its inline highlight immediately
    await input.fill('$ppt-make')
    assert.equal(await page.locator('.composer-inline-skill').count(), 0)

    assert.deepEqual(errors, [])
    console.log('PASS: composer @ and $ skill mentions, inline highlights, and user message badges verified')
  } finally {
    await browser.close()
  }
})().catch(error => {
  console.error(error)
  process.exitCode = 1
})
