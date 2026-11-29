import {test, expect, type Page} from '@playwright/test'
import {readFile} from 'node:fs/promises'
import {
    initialState,
    feedXml,
    fixedTime,
    storedState,
} from '../fixtures/rss.mjs'

async function history(page: Page) {
    return (await storedState(page)).observations
}

test('click history survives reload and preserves click followed by dismiss', async ({
    page,
}) => {
    await page.clock.install({time: fixedTime})
    await page.addInitScript((state) => {
        if (!localStorage.getItem('start:rss:v1'))
            localStorage.setItem('start:rss:v1', JSON.stringify(state))
    }, initialState(1))
    await page.route('https://cors.kurilov.workers.dev/**', (route) =>
        route.fulfill({
            contentType: 'application/xml',
            body: feedXml(),
        }),
    )
    await page.goto('/')
    await expect
        .poll(async () => (await history(page)).length)
        .toBeGreaterThan(0)
    const first = page.locator('.feed__item').first()
    const key = await first.getAttribute('data-item-key')
    const before = (await history(page)).find((row) => row.itemKey === key)
    const popupPromise = page.waitForEvent('popup')
    await first.locator('.feed__item-link').click()
    const popup = await popupPromise
    await popup.close()
    await first.locator('[data-action="dismiss-feed-item"]').click()
    await expect
        .poll(async () => {
            const row = (await history(page)).find((row) => row.itemKey === key)
            return !!row?.clickAt && !!row?.dismissAt
        })
        .toBe(true)
    await page.reload()
    await expect(page.locator('.feed__item').first()).toBeVisible()
    await expect
        .poll(async () => {
            const row = (await history(page)).find((row) => row.itemKey === key)
            return row?.observationId
        })
        .toBe(before.observationId)
    const row = (await history(page)).find((row) => row.itemKey === key)
    expect(row.clickAt).not.toBeNull()
    expect(row.dismissAt).not.toBeNull()
    expect(row.outcome).toBeNull()
    expect(row.deadlineAt - row.firstShownAt).toBe(86400000)
    expect(row.predictions.legacy).toBeNull()
    expect(row.context.exposureSource).toBe('exposure')
    expect(row.context.bMissingReason).toBe('semantic-disabled')

    await page.clock.setSystemTime(row.deadlineAt + 1)
    await page.getByRole('button', {name: 'Настройки', exact: true}).click()
    await page.locator('[data-settings-section="transfer"]').click()
    const download = page.waitForEvent('download')
    await page.getByRole('button', {name: 'Экспортировать в JSON'}).click()
    const path = await (await download).path()
    const {predictionData} = JSON.parse(await readFile(path!, 'utf8'))
    const exported = predictionData.observations.find(
        (observation: {itemKey: string}) => observation.itemKey === key,
    )
    expect(exported.context).toEqual(row.context)
    expect(predictionData.evaluation.all.b.eligibleCount).toBeGreaterThan(0)
    expect(predictionData.evaluation.all.b.allObservedCtr).toBeGreaterThan(0)
    expect(predictionData.evaluation.bMissingReasons['semantic-disabled']).toBe(
        predictionData.evaluation.all.b.missingCount,
    )
})
