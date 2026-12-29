import {test, expect} from '@playwright/test'
import {
    initialState,
    preparePage,
    feedXml,
    fixedTime,
    storedState,
} from '../fixtures/rss.mjs'

test('adaptive intervals survive reload and only due URLs refresh', async ({
    page,
}) => {
    await preparePage(page, {state: initialState(2)})
    const calls = [0, 0]
    await page.route('https://cors.kurilov.workers.dev/**', (route) => {
        const url = new URL(route.request().url()).searchParams.get('url')!
        const id = url.endsWith('/0') ? 0 : 1
        calls[id]++
        const body = id
            ? feedXml()
            : feedXml().replace(
                  /<pubDate>(.*?)<\/pubDate>/g,
                  (_, value) =>
                      '<pubDate>' +
                      new Date(
                          fixedTime - (fixedTime - Date.parse(value)) / 6,
                      ).toUTCString() +
                      '</pubDate>',
              )
        return route.fulfill({contentType: 'application/xml', body})
    })
    await page.goto('/')
    await expect(page.locator('.feed__item')).toHaveCount(80)
    const ready = page.locator('[data-action=refresh]')
    await expect(ready).toBeEnabled()
    await page.getByRole('button', {name: 'Настройки', exact: true}).click()
    await page.locator('[data-settings-section="interface"]').click()
    const select = page.getByRole('combobox', {name: 'Обновление лент'})
    await expect(select).toHaveValue('manual')
    await select.selectOption('adaptive')
    await expect
        .poll(async () => (await storedState(page)).settings.refreshInterval)
        .toBe('adaptive')
    await page.screenshot({
        path: 'output/playwright/adaptive.png',
        animations: 'disabled',
    })
    await page.reload()
    await expect(page.locator('.feed__item')).toHaveCount(80)
    await expect(ready).toBeEnabled()
    await expect(page.locator('.fab__updated')).toContainText('Обновлено')
    await expect(page.locator('.fab__updated button')).toHaveCount(0)
    expect(calls).toEqual([1, 1])
    await page.clock.fastForward(301000)
    await expect.poll(() => calls).toEqual([2, 1])
    await expect(ready).toBeEnabled()
    await page.clock.fastForward(601000)
    await expect.poll(() => calls).toEqual([3, 2])
    await expect(ready).toBeEnabled()
    await ready.click()
    await expect.poll(() => calls).toEqual([4, 3])
})

test('background refresh preserves the reading session until new picks are accepted', async ({
    page,
}) => {
    await page.setViewportSize({width: 320, height: 568})
    await page.emulateMedia({reducedMotion: 'reduce'})
    const state = initialState(1)
    state.settings.showRecommendedColumn = true
    state.settings.autoRefreshFeeds = true
    let extra = 0
    await preparePage(page, {state, extra: () => extra})
    await page.goto('/')
    const picks = page.locator('[data-column-key="recommended"]')
    const cards = picks.locator('.feed__item')
    const keys = () =>
        cards.evaluateAll((rows) =>
            rows.map((row) => row.getAttribute('data-item-key')),
        )
    await expect(cards).toHaveCount(40)
    const initial = await keys()
    const content = picks.locator('.columns__content')
    await content.evaluate((el) => (el.scrollTop = 680))
    const top = () => content.evaluate((el) => el.scrollTop)
    expect(await top()).toBeGreaterThan(0)
    const position = await top()
    extra = 2
    await page.clock.fastForward(301000)
    const notice = picks.getByRole('button', {name: /2 новые рекомендации/})
    await expect(notice).toBeVisible()
    await expect(
        page.locator('[data-column-key="folder:folder-0"] .feed__item').first(),
    ).toHaveAttribute('data-item-key', 'https://articles.example/-2')
    expect(await keys()).toEqual(initial)
    expect(await top()).toBe(position)
    await page.screenshot({
        path: 'output/playwright/new-picks.png',
        animations: 'disabled',
    })
    await page.clock.fastForward(301000)
    await expect(page.locator('[data-action=refresh]')).toBeEnabled()
    await expect(notice).toBeVisible()
    expect(await keys()).toEqual(initial)
    await notice.click()
    await expect(notice).toBeHidden()
    const accepted = await keys()
    expect(accepted).toEqual(
        expect.arrayContaining([
            'https://articles.example/-1',
            'https://articles.example/-2',
        ]),
    )
    expect(accepted[0]).not.toEqual(initial[0])
    await expect.poll(top).toBe(0)
    extra = 3
    await page.clock.fastForward(301000)
    await expect(
        picks.getByRole('button', {name: /1 новая рекомендация/}),
    ).toBeVisible()
    await page.locator('[data-action=refresh]').click()
    await expect(
        picks.locator('[data-item-key="https://articles.example/-3"]'),
    ).toHaveCount(1)
    await expect(picks.locator('.columns__new-picks')).toBeHidden()
})

test('automatic checks reuse a newer response from another tab', async ({
    page,
    context,
}) => {
    const state = initialState(1)
    state.settings.autoRefreshFeeds = true
    await preparePage(page, {state})
    let calls = 0
    await context.route('https://cors.kurilov.workers.dev/**', (route) =>
        route.fulfill({
            contentType: 'application/xml',
            body: feedXml(calls++),
        }),
    )
    await page.unroute('https://cors.kurilov.workers.dev/**')
    await page.goto('/')
    await expect(page.locator('.feed__item')).toHaveCount(40)
    await expect(page.locator('[data-action=refresh]')).toBeEnabled()
    const other = await context.newPage()
    await other.goto('/')
    await expect(other.locator('.feed__item')).toHaveCount(40)
    await page.clock.fastForward(301000)
    for (const tab of [page, other]) {
        await tab.evaluate(() => window.dispatchEvent(new Event('focus')))
        await expect(tab.locator('.feed__item').first()).toHaveAttribute(
            'data-item-key',
            'https://articles.example/-1',
        )
    }
    expect(calls).toBe(2)
})

test('failed checks back off across reload, while a retry bypasses the deadline', async ({
    page,
}) => {
    const state = initialState(1)
    state.settings.autoRefreshFeeds = true
    let failed = true
    let calls = 0
    await preparePage(page, {
        state,
        fail: () => {
            calls++
            return failed
        },
    })
    await page.goto('/')
    const status = page.locator('[data-last-updated]')
    await expect(status).toHaveText('Сбой обновления')
    await page.clock.fastForward(301000)
    await expect.poll(() => calls).toBe(2)
    await expect(status).toHaveText('Сбой обновления')
    await page.reload()
    await expect(page.locator('.fab__updated')).toHaveText('Сбой обновления')
    await page.clock.fastForward(301000)
    await page.locator('.fab__updated').click()
    await expect(page.getByText('Следующая проверка')).toBeVisible()
    expect(calls).toBe(2)
    failed = false
    await page
        .getByRole('button', {name: 'Повторить для лент с ошибками'})
        .click()
    await expect(page.locator('.feed__item')).toHaveCount(40)
    expect(calls).toBe(3)
    await page.clock.fastForward(301000)
    await expect.poll(() => calls).toBe(4)
})

test('a stale tab failing a manual check keeps the other tab’s newest articles offline', async ({
    page,
    context,
}) => {
    const state = initialState(1)
    state.settings.autoRefreshFeeds = true
    let extra = 0
    await preparePage(page, {state, extra: () => extra})
    await page.goto('/')
    const refresh = '[data-action=refresh]'
    await expect(page.locator('.feed__item')).toHaveCount(40)
    await expect(page.locator(refresh)).toBeEnabled()
    const stale = await context.newPage()
    await stale.route('https://cors.kurilov.workers.dev/**', (route) =>
        route.fulfill({status: 503}),
    )
    await stale.goto('/')
    const top = stale.locator('.feed__item').first()
    await expect(top).toHaveAttribute(
        'data-item-key',
        'https://articles.example/0',
    )
    extra = 1
    await page.clock.fastForward(10000)
    await page.locator(refresh).click()
    await expect(page.locator('.feed__item').first()).toHaveAttribute(
        'data-item-key',
        'https://articles.example/-1',
    )
    await expect(page.locator(refresh)).toBeEnabled()
    const success = (await storedState(page)).lastUpdated
    await page.clock.fastForward(10000)
    await stale.locator(refresh).click()
    await expect(stale.locator('[data-last-updated]')).toContainText('Сбой')
    await expect(top).toHaveAttribute(
        'data-item-key',
        'https://articles.example/-1',
    )
    await stale.evaluate(async () => {
        await navigator.serviceWorker.ready
    })
    await context.setOffline(true)
    await stale.reload()
    await expect(stale.locator('[data-last-updated]')).toHaveAttribute(
        'data-last-updated-value',
        success,
    )
    await expect(top).toHaveAttribute(
        'data-item-key',
        'https://articles.example/-1',
    )
})

test('opening new articles leaves pending recommendations in place', async ({
    page,
}) => {
    await page.emulateMedia({reducedMotion: 'reduce'})
    const state = initialState(1)
    state.settings.showRecommendedColumn = true
    state.settings.autoRefreshFeeds = true
    let extra = 0
    await preparePage(page, {state, extra: () => extra})
    await page.goto('/')
    const picks = page.locator('[data-column-key="recommended"]')
    const folder = page.locator('[data-column-key="folder:folder-0"]')
    await expect(picks.locator('.feed__item')).toHaveCount(40)
    await expect(page.locator('[data-action=refresh]')).toBeEnabled()
    const content = folder.locator('.columns__content')
    await content.evaluate((el) => (el.scrollTop = 680))
    extra = 1
    await page.clock.fastForward(301000)
    const arrivals = folder.locator('.columns__header .columns__new-picks')
    const recommendations = picks.locator(
        '.columns__header .columns__new-picks',
    )
    await expect(arrivals).toHaveText('↑ 1 новый материал')
    await expect(recommendations).toHaveText('↑ 1 новая рекомендация')
    await page.screenshot({
        path: 'output/playwright/new-arrivals.png',
        animations: 'disabled',
    })
    await arrivals.click()
    await expect(arrivals).toBeHidden()
    await expect.poll(() => content.evaluate((el) => el.scrollTop)).toBe(0)
    await expect(recommendations).toBeVisible()
    await expect(
        picks.locator('[data-item-key="https://articles.example/-1"]'),
    ).toHaveCount(0)
})
