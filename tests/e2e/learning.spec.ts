import {test, expect, type Page} from '@playwright/test'
import {
    initialState,
    preparePage,
    storedState,
    fixedTime,
} from '../fixtures/rss.mjs'

async function cachedModel(page: Page) {
    return page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('start:data:v2')
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
        })
        const request = db
            .transaction('metadata')
            .objectStore('metadata')
            .get('model-cache:guest')
        db.close()
        return new Promise<any>((resolve, reject) => {
            request.onsuccess = () => resolve(request.result?.value?.artifacts)
            request.onerror = () => reject(request.error)
        })
    })
}

test('one qualified view feeds both models and worker training preserves the reading session', async ({
    page,
}) => {
    const state = initialState(2)
    state.settings.showRecommendedColumn = true
    await preparePage(page, {state})
    await page.clock.pauseAt(new Date(fixedTime + 10000))
    await page.goto('/')
    const picks = page.locator('[data-column-key="recommended"] .feed__item')
    await expect(picks).toHaveCount(40)
    const keys = () =>
        picks.evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute('data-item-key')),
        )
    const initial = await keys()
    const key = initial[0]
    await page.clock.runFor(1150)
    expect((await storedState(page)).observations).toEqual([])
    await page.clock.runFor(300)
    await expect
        .poll(
            async () =>
                (await storedState(page)).observations.filter(
                    (row) => row.itemKey === key,
                ).length,
        )
        .toBe(1)
    const data = await storedState(page)
    const [observation] = data.observations.filter((row) => row.itemKey === key)
    const events = data.modelState.interactionLog.filter(
        (row) => row.itemKey === key,
    )
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe('impression')
    expect(events[0].recordedAt).toBe(observation.firstShownAt)
    expect(events[0].snapshot).toEqual(observation.snapshot)
    expect(observation.context).toMatchObject({
        dwellMs: 1200,
        visibleRatio: 0.6,
        position: 0,
    })
    await picks
        .first()
        .getByRole('button', {name: 'Почему рекомендуем'})
        .click()
    await page.getByRole('button', {name: 'Больше похожего'}).click()
    await expect(page.getByRole('group', {name: 'Ваша оценка'})).toBeVisible()
    await page.clock.runFor(250)
    await expect
        .poll(
            async () =>
                (await cachedModel(page))?.modelArtifacts.positiveSamples,
        )
        .toBe(1)
    expect((await cachedModel(page)).interactionLog).toBeUndefined()
    expect(
        (await storedState(page)).observations.find(
            (row) => row.itemKey === key,
        ).clickAt,
    ).toBeNull()
    expect(await keys()).toEqual(initial)
    await page.getByRole('button', {name: 'Отменить', exact: true}).click()
    await expect(page.getByRole('group', {name: 'Ваша оценка'})).toBeHidden()
    await page.clock.runFor(250)
    await expect
        .poll(
            async () =>
                (await cachedModel(page))?.modelArtifacts.positiveSamples,
        )
        .toBe(0)
})

test('worker failure leaves feeds readable and training can be retried', async ({
    page,
}) => {
    const state = {
        ...initialState(1),
        modelState: {
            schemaVersion: 1,
            interactionLog: [
                {
                    type: 'click',
                    itemKey: 'https://articles.example/a',
                    recordedAt: fixedTime - 60000,
                    snapshot: {
                        link: 'https://articles.example/a',
                        title: 'Новость',
                        source: 'RSS',
                    },
                },
            ],
        },
    }
    await preparePage(page, {state})
    await page.addInitScript(() => {
        const Original = window.Worker
        window.Worker = class extends Original {
            constructor(url: string | URL, options?: WorkerOptions) {
                if (String(url).includes('/worker-')) {
                    window.Worker = Original
                    throw new Error('Unavailable')
                }
                super(url, options)
            }
        }
    })
    await page.goto('/')
    await expect(page.locator('.feed__item')).toHaveCount(40)
    await page.getByRole('button', {name: 'Настройки', exact: true}).click()
    await page.locator('[data-settings-section="interface"]').click()
    const retry = page.getByRole('button', {name: 'Повторить обучение'})
    await retry.click()
    await expect(retry).toBeHidden()
    await expect
        .poll(
            async () =>
                (await cachedModel(page))?.modelArtifacts.positiveSamples,
        )
        .toBe(1)
})
