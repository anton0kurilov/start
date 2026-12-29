import {expect, type Page} from '@playwright/test'

export async function checkPopup(page: Page, iconCount: number) {
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    const blur = await dialog.evaluate((element) => {
        const backdrop = getComputedStyle(element, '::backdrop')
        return {
            actual: backdrop.backdropFilter,
            expected:
                'blur(' +
                getComputedStyle(element).getPropertyValue('--blurSm').trim() +
                ')',
        }
    })
    expect(blur.actual).toBe(blur.expected)
    const buttons = dialog.locator('.btn--dialog-icon')
    await expect(buttons).toHaveCount(iconCount)
    for (const button of await buttons.all()) {
        const box = (await button.boundingBox())!
        const svg = (await button.locator('svg').boundingBox())!
        expect(box.width).toBe(box.height)
        expect(svg.x + svg.width / 2).toBeCloseTo(box.x + box.width / 2)
        expect(svg.y + svg.height / 2).toBeCloseTo(box.y + box.height / 2)
    }
    await dialog.click({position: {x: 10, y: 10}})
    await expect(dialog).toBeVisible()
    await page.mouse.click(4, 4)
    await expect(dialog).toBeHidden()
}
