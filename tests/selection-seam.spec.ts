/**
 * 选区色块连续性回归（ADR-0065）。
 *
 * 锚定行为：一段选区**内部不得出现 1px 的异色行**。
 *
 * 为什么需要这层网：选区色是半透明的一层，凡是「逐块 / 逐行」各画一层，相邻两层
 * 在相切处就有两道独立边界。DPR = 1 时覆盖率正好拼满（看不出来）；Windows 125%/150%
 * 或浏览器缩放下边界落在分数设备像素上，覆盖率会差一点（露一条浅缝）或多一点（叠一条
 * 深线）。所以本 spec 只在 `dpr125` project 里跑 —— 100% 缩放下它本来就是绿的。
 *
 * 判据用「孤行检测」而不是「整段同色」：选区下面可能压着不同衬底（代码块底色、
 * 表头），那是合法的台阶；真正的缺陷是**只有一行**与众不同的尖刺。
 *
 * 运行：`npx playwright test tests/selection-seam.spec.ts --project=dpr125`
 */
import { test, expect, type Page } from '@playwright/test'
import { createRequire } from 'node:module'

// Playwright 自带 pngjs（utilsBundle 内部打包），不额外引依赖
const { PNG } = createRequire(`${process.cwd()}/`)('playwright-core/lib/utilsBundle') as {
  PNG: { sync: { read: (b: Buffer) => { width: number; height: number; data: Buffer } } }
}

/** 单行异色判据：与上下邻居都不同、而上下邻居彼此相同（= 一条 1px 线，不是衬底台阶） */
const SPIKE_DELTA = 8
const NEIGHBOR_DELTA = 4

async function build(page: Page) {
  await page.locator('.block').first().click()
  await page.waitForTimeout(300)
  const line = async (text: string) => {
    await page.keyboard.type(text, { delay: 8 })
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
  }
  await line('1. 第一项')
  await line('2. 第二项')
  await page.keyboard.press('Tab')
  // 这个块会折成多行 —— 「block 内多行」的那一类
  await line('水电费撒旦法水电费撒旦法水电费撒旦法水电费撒旦法水电费撒旦法水电费撒旦法水电费撒旦法水电费撒旦法')
  await line('子项甲')
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.type('/code', { delay: 20 })
  await page.waitForTimeout(400)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  await line('#include iostream;')
  await line('# 标题一')
  await line('## 标题二')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
}

/** 逐行取「主色」（一行里出现次数最多的 RGB），再找 1px 尖刺行 */
function spikeRows(png: { width: number; height: number; data: Buffer }) {
  const { width, height, data } = png
  const rowColor: Array<[number, number, number] | null> = []
  for (let y = 0; y < height; y++) {
    const tally = new Map<string, number>()
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const key = `${data[i]},${data[i + 1]},${data[i + 2]}`
      tally.set(key, (tally.get(key) ?? 0) + 1)
    }
    let best: string | null = null
    let bestN = 0
    for (const [k, n] of tally) if (n > bestN) { best = k; bestN = n }
    rowColor.push(best ? (best.split(',').map(Number) as [number, number, number]) : null)
  }
  const dist = (a: [number, number, number], b: [number, number, number]) =>
    Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))
  const spikes: number[] = []
  for (let y = 1; y < rowColor.length - 1; y++) {
    const [p, c, n] = [rowColor[y - 1], rowColor[y], rowColor[y + 1]]
    if (!p || !c || !n) continue
    if (dist(p, c) > SPIKE_DELTA && dist(c, n) > SPIKE_DELTA && dist(p, n) <= NEIGHBOR_DELTA) spikes.push(y)
  }
  return { spikes, rowColor }
}

/**
 * minHeight：跳过太矮的矩形。默认 30 —— 文本行带只有一行文字宽时，字形本身就能在窄矩形
 * 里造出「孤行」（不是绘制缺陷，是文字），窄条扫描只会假红。块选区色带虽然也是行带，
 * 但横向撑满整行（≈700px），字形被平均掉，可以放心用 16 的门槛真扫。
 */
async function scanRects(page: Page, selector: string, minHeight = 30) {
  const rects = await page.$$eval(selector, els =>
    els.map(el => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    }),
  )
  expect(rects.length, `${selector} 应当渲染出矩形`).toBeGreaterThan(0)
  for (const r of rects) {
    if (r.width < 40 || r.height < minHeight) continue
    // 只取矩形内部一窄条，避开左右端点与圆角
    const clip = {
      x: Math.round(r.left + 4),
      y: Math.round(r.top + 2),
      width: Math.max(8, Math.round(r.width - 8)),
      height: Math.max(8, Math.round(r.height - 4)),
    }
    const png = PNG.sync.read(await page.screenshot({ clip }))
    const { spikes } = spikeRows(png)
    expect(spikes, `选区矩形 (${clip.x},${clip.y},${clip.width}x${clip.height}) 内部出现 1px 异色行：${spikes.join(',')}`)
      .toEqual([])
  }
}

test('块全选：单层矩形 + 段内无 1px 缝 / 叠线', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'dpr125', '只在 DPR 1.25 project 跑')
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(600)
  await build(page)

  await page.locator('.block-text').first().click()
  await page.waitForTimeout(250)
  await page.keyboard.press('Control+a')
  await page.waitForTimeout(80)
  await page.keyboard.press('Control+a')
  await page.waitForTimeout(400)
  expect(await page.locator('.block.cb-selected').count()).toBeGreaterThan(1)

  // 结构断言：连续段已合并——不存在「左右同缘且纵向相切」的两条矩形
  const rects = await page.$$eval('.block-selection-rect', els =>
    els.map(el => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
    }),
  )
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i]
      const b = rects[j]
      const sameEdges = Math.abs(a.left - b.left) <= 0.5 && Math.abs(a.right - b.right) <= 0.5
      const touching = Math.abs(a.bottom - b.top) <= 0.5 || Math.abs(b.bottom - a.top) <= 0.5
      expect(sameEdges && touching, `矩形 ${i}/${j} 相邻同缘却未合并`).toBe(false)
    }
  }

  // 块选区色带是行带高（≈24px）：门槛降到 16 才真的扫得到（默认 30 会整条跳过）
  await scanRects(page, '.block-selection-rect', 16)
})

test('文本拖选（跨多行块）：行带压成单层后无 1px 缝 / 叠线', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'dpr125', '只在 DPR 1.25 project 跑')
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(600)
  await build(page)

  // 从第一块的文字拖到最后一块：走的是 useCrossBlockSelection 的文本拖拽路径
  const first = await page.locator('.block-text').first().boundingBox()
  const last = await page.locator('.block-text').last().boundingBox()
  if (!first || !last) throw new Error('量不到文本块')
  await page.mouse.move(first.x + 2, first.y + first.height / 2)
  await page.mouse.down()
  await page.mouse.move(first.x + 40, first.y + first.height / 2, { steps: 4 })
  await page.mouse.move(last.x + last.width - 2, last.y + last.height / 2, { steps: 20 })
  await page.mouse.up()
  await page.waitForTimeout(400)

  await scanRects(page, '.text-selection-rect')
})

/** 120×60 不透明 PNG：用固定字节避免测试夹具文件与 git LFS 依赖 */
const TEST_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAHgAAAA8CAYAAACtrX6oAAAAlUlEQVR4Ae3BARGAMADEsO51IWIScQo+ek3Oc9+PaI2ojaiNqI2ojaiNqI2ojaiNqI2ojaiNqI2ojaiNqI2ojaiNqI2ojaj9TYkCo5/DbF0AAAAASUVORK5CYII='

async function buildWithImage(page: Page) {
  await page.locator('.block').first().click()
  await page.waitForTimeout(300)
  const line = async (text: string) => {
    await page.keyboard.type(text, { delay: 6 })
    await page.keyboard.press('Enter')
    await page.waitForTimeout(80)
  }
  await line('上方一')
  await line('上方二')

  // 用内存 File 顶掉原生文件对话框：本用例只关心图片尺寸变化，不测文件选择器。
  // （Playwright 的 filechooser 事件在浮层重叠时会偶发漏接，stub 掉更稳。）
  await page.evaluate((base64: string) => {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const original = HTMLInputElement.prototype.click
    HTMLInputElement.prototype.click = function () {
      if (this.type === 'file' && this.accept === 'image/*') {
        const dt = new DataTransfer()
        dt.items.add(new File([bytes], 'selection-seam.png', { type: 'image/png' }))
        Object.defineProperty(this, 'files', { value: dt.files, configurable: true })
        this.dispatchEvent(new Event('change'))
        return
      }
      return original.call(this)
    }
  }, TEST_PNG_BASE64)

  // 在空块上用 /image 建图片块：回车触发命令，避免浮层重叠导致点击被吞
  await page.keyboard.type('/image', { delay: 20 })
  await page.waitForTimeout(400)
  await page.keyboard.press('Enter')
  await expect(page.locator('.image-block')).toBeVisible()
  await page.waitForTimeout(300)

  // 图片块的通用菜单「下方插入」补出文本块，做色带跟随断言
  const imageBlock = page.locator('.block:has(.image-block)').first()
  await imageBlock.locator('.image-block').hover()
  await imageBlock.locator('.block-entry-icon').click()
  await expect(page.locator('.block-entry-menu')).toBeVisible()
  await page.locator('[data-block-menu-item="insert-below"]').click()
  await page.waitForTimeout(400)
  await line('下方一')
  await page.keyboard.type('下方二')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
}

/** 逐块量 .block-content 的左右缘 + Range 行带，断言色带贴着当前 DOM 位置 */
async function expectBandsFollowBlocks(page: Page, phase: string) {
  const { expected, overlay } = await page.evaluate(() => {
    interface Rect { left: number; top: number; width: number; height: number }
    const allBlocks = Array.from(document.querySelectorAll<HTMLElement>('.block[data-block-id]'))
    const selected = new Set(allBlocks.filter(el => el.classList.contains('cb-selected')))
    const overlay = Array.from(document.querySelectorAll('.block-selection-rect')).map(el => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, width: r.width, height: r.height }
    })
    const expected: Rect[] = []
    const rowBoxOf = (el: HTMLElement) => {
      const row = el.querySelector<HTMLElement>(':scope > .block-row')
      const box = row?.getBoundingClientRect()
      return box && box.height > 0 ? box : el.getBoundingClientRect()
    }
    const selectionInsetOfNeighbor = (el: HTMLElement, delta: number) => {
      const neighbor = allBlocks[allBlocks.indexOf(el) + delta]
      if (!neighbor || !selected.has(neighbor) || !(rowBoxOf(neighbor).height > 0)) return 0
      return neighbor.querySelector('.image-block') ? 4 : 2
    }
    for (const el of selected) {
      if (el.querySelector('.image-block')) continue
      const content = el.querySelector<HTMLElement>(':scope > .block-row .block-content')
      const textHost = el.querySelector<HTMLElement>('.block-text')
      if (!content || !textHost) continue
      const range = document.createRange()
      range.selectNodeContents(textHost)
      const rawLines = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0)
      if (!rawLines.length) continue
      const lines = rawLines.filter((line, i) => i === 0 || Math.abs(line.top - rawLines[i - 1].top) > 1)
      const col = content.getBoundingClientRect()
      const rowBox = rowBoxOf(el)
      const topInset = selectionInsetOfNeighbor(el, -1)
      const bottomInset = selectionInsetOfNeighbor(el, 1)
      const height = Math.max(...rawLines.map(r => r.height))
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const top = i === 0 && topInset > 0 ? rowBox.top + topInset : line.top
        const bottom = i === lines.length - 1 && bottomInset > 0 ? rowBox.bottom - bottomInset : line.top + height
        expected.push({ left: col.left, top, width: col.width, height: bottom - top })
      }
    }
    return { expected, overlay }
  })
  expect(expected.length, `${phase}: 至少要有两个被选中的文本块`).toBeGreaterThan(1)
  for (const want of expected) {
    const hit = overlay.some(got =>
      Math.abs(got.left - want.left) <= 1 &&
      Math.abs(got.top - want.top) <= 1 &&
      Math.abs(got.width - want.width) <= 1 &&
      // 相邻块间隙最多让色带让出 4px；行盒本身仍有分数像素，高度容差略放宽。
      Math.abs(got.height - want.height) <= 2,
    )
    expect(hit, `${phase}: 色带未贴住 block（期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(overlay)}）`).toBe(true)
  }
}

test('图片缩放跟手：块选区色带随 ResizeObserver 重算', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'dpr125', '只在 DPR 1.25 project 跑')
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(600)
  await buildWithImage(page)

  // 先把焦点交回 BlockList 上下文：菜单/浮层残留焦点会让 Ctrl+Shift+A 被判为外部
  await page.locator('.block-text').first().click()
  await page.keyboard.press('Escape')
  await page.waitForTimeout(100)
  await page.keyboard.press('Control+Shift+A')
  await page.waitForTimeout(300)
  expect(await page.locator('.block.cb-selected').count()).toBeGreaterThan(2)
  await expectBandsFollowBlocks(page, '缩放前')

  const handle = page.locator('.image-block .resize-handle.se')
  await expect(handle).toBeVisible()
  const h = await handle.boundingBox()
  if (!h) throw new Error('量不到图片缩放手柄')
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2 + 120, h.y + h.height / 2 + 60, { steps: 8 })

  // RO 回调 → rAF 调度 → 重绘；等两帧让断言读到最终几何
  await page.evaluate(() => new Promise<void>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  await expectBandsFollowBlocks(page, '拖拽中')

  await page.mouse.up()
  await page.waitForTimeout(200)
  await expectBandsFollowBlocks(page, '松手后')
})
