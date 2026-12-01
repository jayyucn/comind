/**
 * 非 text 块 Ctrl+A 分级升级的真机回归。
 *
 * - image / divider：第一次直接整页块全选
 * - code：第一次选全部代码，第二次整页块全选；空代码第一次即整页全选
 * - table：单元格全文 → table block → 整页块全选；空单元格跳过文本阶段
 */
import { test, expect, type Page } from '@playwright/test'

const TEST_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAHgAAAA8CAYAAACtrX6oAAAAlUlEQVR4Ae3BARGAMADEsO51IWIScQo+ek3Oc9+PaI2ojaiNqI2ojaiNqI2ojaiNqI2ojaiNqI2ojaj9TYkCo5/DbF0AAAAASUVORK5CYII='

async function openFreshPage(page: Page) {
  await page.goto('/')
  await page.waitForLoadState('networkidle')
  await page.waitForSelector('.block', { timeout: 15000 })
  await page.locator('.block').first().click()
  await page.waitForTimeout(250)
}

async function chooseSlashBlock(page: Page, command: 'image' | 'divider' | 'code' | 'table') {
  const label = { image: 'Image', divider: 'Divider', code: 'Code block', table: 'Table' }[command]
  await page.keyboard.type(`/${command}`, { delay: 20 })
  const item = page.locator('.slash-command-item').filter({ hasText: label }).first()
  await item.waitFor({ state: 'visible', timeout: 8000 })
  await item.dispatchEvent('click')
  await page.waitForTimeout(300)
}

async function expectAllBlocksSelected(page: Page) {
  await expect.poll(() => page.$$eval('.block', els => els.filter(el =>
    !el.classList.contains('cb-selected') && !el.parentElement?.closest('.block.cb-selected'),
  ).length)).toBe(0)
}

test.describe('非 text 块 Ctrl+A 分级升级', () => {
  test.beforeEach(async ({ page }) => {
    await openFreshPage(page)
  })

  test('image：第一次 Ctrl+A 直接整页块全选', async ({ page }) => {
    const chooser = page.waitForEvent('filechooser')
    await chooseSlashBlock(page, 'image')
    const fileChooser = await chooser
    await fileChooser.setFiles({
      name: 'select-all.png',
      mimeType: 'image/png',
      buffer: Buffer.from(TEST_PNG_BASE64, 'base64'),
    })
    await page.waitForSelector('.image-block img', { timeout: 8000 })
    await page.locator('.image-block').click()
    await page.keyboard.press('Control+a')
    await expectAllBlocksSelected(page)
  })

  test('divider：第一次 Ctrl+A 直接整页块全选', async ({ page }) => {
    await chooseSlashBlock(page, 'divider')
    await page.locator('.divider-render').click()
    await page.keyboard.press('Control+a')
    await expectAllBlocksSelected(page)
  })

  test('code：第一次选全部代码，第二次整页块全选', async ({ page }) => {
    await chooseSlashBlock(page, 'code')
    await page.waitForSelector('.cm-editor', { timeout: 8000 })
    await page.locator('.cm-content').click()
    await page.keyboard.type('const a = 1')

    await page.keyboard.press('Control+a')
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain('const a = 1')
    expect(await page.locator('.block.cb-selected').count()).toBe(0)

    await page.keyboard.press('Control+a')
    await expectAllBlocksSelected(page)
  })

  test('table：单元格全文 → table block → 整页块全选', async ({ page }) => {
    await chooseSlashBlock(page, 'table')
    await page.waitForSelector('.cell-input', { timeout: 8000 })
    const firstCell = page.locator('.cell-input').first()
    await firstCell.click()
    await page.keyboard.type('abc')

    await page.keyboard.press('Control+a')
    expect(await page.locator('.block.cb-selected').count()).toBe(0)

    await page.keyboard.press('Control+a')
    expect(await page.locator('.block.cb-selected').count()).toBe(1)
    await expect(page.locator('.block.cb-selected .table-block')).toHaveCount(1)

    const scrollBox = await page.locator('.table-scroll').boundingBox()
    // 色带由 rAF 调度重算（覆盖层几何测量合帧），断言前先等它渲染出来
    await expect.poll(() => page.locator('.block-selection-rect').count()).toBeGreaterThan(0)
    const maskBox = await page.locator('.block-selection-rect').boundingBox()
    expect(maskBox!.y).toBeCloseTo(scrollBox!.y, 0)
    expect(maskBox!.height).toBeCloseTo(scrollBox!.height, 0)

    await page.keyboard.press('Control+a')
    await expectAllBlocksSelected(page)
    await expect.poll(() => page.evaluate(() => {
      const scroll = document.querySelector('.table-scroll')!.getBoundingClientRect()
      return Array.from(document.querySelectorAll('.block-selection-rect')).some((el) => {
        const rect = el.getBoundingClientRect()
        return rect.top >= scroll.top - 0.5 && rect.bottom <= scroll.bottom + 0.5
      })
    })).toBe(true)
  })
})
