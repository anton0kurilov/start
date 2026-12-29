import {readFile} from 'node:fs/promises'
import {test, expect, type Page} from '@playwright/test'
import {initialState, preparePage, storedState} from '../fixtures/rss.mjs'

async function transfer(page: Page) {
    await page.goto('/')
    await page.getByRole('button', {name: 'Настройки', exact: true}).click()
    await page.locator('[data-settings-section="transfer"]').click()
}

test('migration copy can be compared without import, restored and reopened in a clean browser', async ({
    page,
    browser,
}) => {
    await page.setViewportSize({width: 320, height: 568})
    await preparePage(page, {state: initialState(2)})
    await transfer(page)
    const source = await storedState(page)
    const download = page.waitForEvent('download')
    await page.getByRole('button', {name: 'Скачать копию профиля'}).click()
    const file = await download
    expect(file.suggestedFilename()).toMatch(/^start-profile-guest-/)
    const path = await file.path()
    const copy = JSON.parse(await readFile(path!, 'utf8'))
    expect(copy.version).toBe(3)
    const corrupt = {
        name: 'broken.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({...copy, records: []})),
    }
    const compare = async (target: Page, input: string | typeof corrupt) => {
        const choosing = target.waitForEvent('filechooser')
        await target.getByRole('button', {name: 'Проверить копию'}).click()
        await (await choosing).setFiles(input)
    }
    await compare(page, corrupt)
    await expect(page.getByText(/Не удалось проверить копию/)).toBeVisible()
    await compare(page, path!)
    await expect(
        page.getByText(/Копия совпадает.*Колонок — 2, подписок — 2/),
    ).toBeVisible()
    expect(await storedState(page)).toEqual(source)
    expect(
        await page
            .locator('.settings__transfer-grid')
            .evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true)
    await page.screenshot({
        path: 'output/playwright/profile-transfer-mobile.png',
        animations: 'disabled',
    })
    const target = await browser.newPage()
    try {
        await preparePage(target, {state: initialState(0)})
        await transfer(target)
        await compare(target, path!)
        await expect(target.getByText(/данные отличаются/)).toBeVisible()
        expect((await storedState(target)).folders).toHaveLength(0)
        target.on('dialog', (dialog) => void dialog.accept())
        const input = target.getByLabel('JSON-файл для импорта')
        await input.setInputFiles(corrupt)
        await expect(target.locator('#import-error')).toBeVisible()
        expect((await storedState(target)).folders).toHaveLength(0)
        await input.setInputFiles(path!)
        await expect(target.locator('#import-status')).toContainText(
            'Импорт завершён',
        )
        await transfer(target)
        await compare(target, path!)
        await expect(target.getByText(/Копия совпадает/)).toBeVisible()
        expect((await storedState(target)).folders).toEqual(source.folders)
        await target.screenshot({
            path: 'output/playwright/profile-transfer-desktop.png',
            animations: 'disabled',
        })
    } finally {
        await target.close()
    }
})
