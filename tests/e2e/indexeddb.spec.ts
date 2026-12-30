import {test, expect} from '@playwright/test'
import {storedState} from '../fixtures/rss.mjs'

test('fresh profile persists settings across reload with localStorage blocked', async ({
    page,
}) => {
    const accesses: string[] = []
    await page.exposeFunction('recordAccess', () => accesses.push('access'))
    await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
            get() {
                void (window as any).recordAccess()
                throw new DOMException('Blocked', 'SecurityError')
            },
        })
    })
    await page.goto('/')
    await expect(
        page.getByRole('button', {name: 'Настройки', exact: true}),
    ).toBeVisible()
    expect((await storedState(page)).folders).toEqual([])
    await page.getByRole('button', {name: 'Настройки', exact: true}).click()
    await page.locator('[data-settings-section="transfer"]').click()
    page.on('dialog', (dialog) => void dialog.accept())
    await page.getByLabel('JSON-файл для импорта').setInputFiles({
        name: 'sample.json',
        mimeType: 'application/json',
        buffer: Buffer.from(
            JSON.stringify({
                folders: [{name: 'Чтение', feeds: []}],
                settings: {autoMarkReadOnScroll: true},
            }),
        ),
    })
    await expect(page.locator('#import-status')).toContainText(
        'Импорт завершён',
    )
    await page.reload()
    await expect(page.getByText('Чтение', {exact: true}).first()).toBeVisible()
    expect((await storedState(page)).settings.autoMarkReadOnScroll).toBe(true)
    expect(
        await page.evaluate(async () =>
            (await indexedDB.databases()).map((db) => db.name),
        ),
    ).toEqual(['start:data:v2'])
    expect(accesses).toEqual([])
})
