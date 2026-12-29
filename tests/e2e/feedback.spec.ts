import {checkPopup} from '../fixtures/dialog'
import {test, expect} from '@playwright/test'
import {initialState, preparePage, storedState} from '../fixtures/rss.mjs'

for (const width of [1440, 320]) {
    test(`feedback explains ranking, refines dismiss and undoes it at ${width}px`, async ({
        page,
    }) => {
        await page.setViewportSize({width, height: width === 320 ? 568 : 900})
        const state = initialState(2)
        state.settings.showRecommendedColumn = true
        await preparePage(page, {state})
        await page.goto('/')
        const picks = page.locator('[data-column-key="recommended"]')
        const first = picks.locator('.feed__item').first()
        const indicator = first.getByRole('button', {
            name: 'Почему рекомендуем',
        })
        await indicator.click()
        const dialog = page.getByRole('dialog')
        await expect(dialog.getByText('Источник в избранном.')).toBeVisible()
        await expect(dialog.getByText(/Слово «/)).toHaveCount(0)
        await page.screenshot({
            path: `output/playwright/feedback-${width}.png`,
            animations: 'disabled',
        })
        const icons = dialog.locator('.feedback__actions svg')
        await expect(icons).toHaveCount(2)
        expect((await icons.first().boundingBox())!.y).toBe(
            (await icons.last().boundingBox())!.y,
        )
        await checkPopup(page, 1)
        await expect(indicator).toBeFocused()
        await indicator.click()
        await page.keyboard.press('Escape')
        await expect(indicator).toBeFocused()
        await indicator.click()
        await dialog.getByRole('button', {name: 'Больше похожего'}).click()
        const toast = page.getByRole('group', {name: 'Ваша оценка'})
        await expect(toast).toContainText('Больше похожего')
        await expect
            .poll(async () => (await storedState(page)).clickedItemKeys)
            .toEqual([])
        await toast.getByText('Отменить').click()
        await expect(toast).toBeHidden()
        const key = await first.getAttribute('data-item-key')
        await first.getByRole('button', {name: 'Неинтересно'}).click()
        const copy = picks.locator(`[data-item-key="${key}"]`)
        await expect(copy).toHaveCount(0)
        await toast.getByText('Уточнить').click()
        await expect(
            dialog.getByRole('heading', {name: 'Что учесть?'}),
        ).toBeVisible()
        await page.screenshot({
            path: `output/playwright/reasons-${width}.png`,
            animations: 'disabled',
        })
        await dialog.getByRole('button', {name: /Уже видел/}).click()
        await expect(toast).toContainText('Уже видел')
        await page.reload()
        await expect(picks.locator('.feed__item')).toHaveCount(39)
        await expect(copy).toHaveCount(0)
        const original = page.locator(
            `[data-column-key="folder:folder-0"] [data-item-key="${key}"]`,
        )
        await expect(original).toContainText('Уже видел')
        await original.getByRole('button', {name: 'Отменить реакцию'}).click()
        await expect(copy).toHaveCount(1)
        await expect(original).not.toHaveClass(/--dismissed/)
    })
}
