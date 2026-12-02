/**
 * 查询块整页全选的色带回归（2026-12-02 用户报告）。
 *
 * 根因：.query-block 以 max-height + overflow:hidden 视觉裁剪内嵌表格，其内部
 * TableView 的 .table-scroll（overflow:visible）的 getBoundingClientRect 返回的是
 * **裁剪前的全高布局盒**。块选区覆盖层把它当描边内盒量进色带 ⇒ 整页全选后底部多出一条
 * 远超内容的空白色块，且覆盖层是 rootEl 内的 absolute 元素，把页面滚动区一起撑长。
 *
 * 修复：描边内盒捷径只认表格块自身（.table-block 内）的 .table-scroll；查询块量
 * 内容区整块（卡片盒本身就是裁剪后的真实占位）。
 *
 * 断言锚点：色带必须落在最后一个块行（.block-row）的底部之内——「底部超长空白色带」
 * 的直接反例。表格块不受影响（non-text-select-all.spec 已覆盖描边内盒口径）。
 */
import { test, expect, type Page } from '@playwright/test'
import { insertQueryBlock } from './query-block-helpers'

async function openFreshPage(page: Page) {
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await page.waitForSelector('.block', { timeout: 15000 })
  await page.locator('.block').first().click()
  await page.waitForTimeout(250)
}

test('整页全选：查询块色带不越过卡片底部（页面不被色带拉长）', async ({ page }) => {
  await openFreshPage(page)
  await insertQueryBlock(page)
  await page.waitForSelector('.query-block', { timeout: 10000 })
  await page.waitForTimeout(500)

  // 焦点落回首个文字块再做整页块全选（hello 由 insertQueryBlock 预置）
  await page.locator('.block').first().click()
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+a')
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+a')
  await page.waitForTimeout(800)

  await expect.poll(() => page.locator('.block-selection-rect').count()).toBeGreaterThan(0)

  // 色带不得越过最后一个块行的底部（越界 ⇒ 底部空白色块、页面被拉长）
  const overflow = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.block[data-block-id] > .block-row'))
    const rowsBottom = Math.max(...rows.map((el) => el.getBoundingClientRect().bottom))
    const rootBottom = document.querySelector('.block-root-list')!.getBoundingClientRect().bottom
    return Array.from(document.querySelectorAll('.block-selection-rect'))
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.bottom > Math.min(rowsBottom, rootBottom) + 1)
      .length
  })
  expect(overflow).toBe(0)

  // 查询块自身：色带落在内容区（视觉裁剪后的占位，即 .block-content 盒）之内
  const within = await page.evaluate(() => {
    const content = document
      .querySelector('.query-block')!
      .closest('.block-content')!
      .getBoundingClientRect()
    return Array.from(document.querySelectorAll('.block-selection-rect'))
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.top >= content.top - 2)
      .every((r) => r.top >= content.top - 0.5 && r.bottom <= content.bottom + 0.5)
  })
  expect(within).toBe(true)
})
