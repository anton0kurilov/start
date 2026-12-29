import {checkPopup} from '../fixtures/dialog'
import {test, expect} from '@playwright/test'
import {
    initialState,
    preparePage,
    feedXml,
    storedState,
} from '../fixtures/rss.mjs'

test('fast feeds render while slow feeds wait, duplicate URLs share requests, retry targets failures', async ({
    page,
}) => {
    const state = initialState(3)
    state.folders[2].feeds[0].url = state.folders[0].feeds[0].url
    await preparePage(page, {state})
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const calls: string[] = []
    let failing = true
    await page.route('https://cors.kurilov.workers.dev/**', async (route) => {
        const url = new URL(route.request().url()).searchParams.get('url')!
        calls.push(url)
        if (url.endsWith('/1') && failing) {
            await gate
            return route.fulfill({status: 503})
        }
        return route.fulfill({contentType: 'application/xml', body: feedXml()})
    })
    await page.goto('/')
    const fast = page.locator('[data-column-key="folder:folder-0"] .feed__item')
    const slow = page.locator('[data-column-key="folder:folder-1"] .feed__item')
    try {
        await expect(fast).toHaveCount(40)
        await expect(slow).toHaveCount(0)
        await expect(page.locator('[data-action=refresh]')).toBeDisabled()
        await expect(page.locator('[data-last-updated]')).toHaveText(
            'Проверено 2 из 3',
        )
    } finally {
        release()
    }
    await expect(page.locator('[data-last-updated]')).toHaveText(
        'Обновлено 2 из 3',
    )
    expect(calls.sort()).toEqual([
        'https://feeds.example/0',
        'https://feeds.example/1',
    ])
    await page.locator('.fab__updated').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText(/HTTP 503/)).toBeVisible()
    await expect(dialog.locator('.feed-status__source strong')).toHaveText([
        'Источник 1',
    ])
    await expect(page.locator('[data-refresh-toast]')).toBeHidden()
    const status = page.locator('.fab__updated')
    await expect(status.locator('button')).toHaveCSS(
        'color',
        await dialog
            .locator('.feed-status__error')
            .evaluate((el) => getComputedStyle(el).color),
    )
    await page.screenshot({
        path: 'output/playwright/feed-status.png',
        animations: 'disabled',
    })
    await checkPopup(page, 2)
    await status.click()
    failing = false
    await dialog
        .getByRole('button', {name: 'Повторить для лент с ошибками'})
        .click()
    await expect(slow).toHaveCount(40)
    await expect(dialog).toBeHidden()
    await expect(status).toBeFocused()
    await expect(status).not.toHaveClass(/--error/)
    await expect(status.locator('button')).toHaveCount(0)
    expect(calls).toEqual([
        'https://feeds.example/0',
        'https://feeds.example/1',
        'https://feeds.example/1',
    ])
})

test('cached cards survive offline reload, reconnect and HTTP errors without advancing the last success', async ({
    page,
}) => {
    await page.setViewportSize({width: 320, height: 568})
    let fail = false
    await preparePage(page, {state: initialState(1), fail: () => fail})
    await page.goto('/')
    const cards = page.locator('.feed__item')
    await expect(cards).toHaveCount(40)
    await expect(page.locator('[data-action=refresh]')).toBeEnabled()
    const checked = (await storedState(page)).lastUpdated
    expect(checked).toBeTruthy()
    await page.clock.fastForward(120000)
    await page.evaluate(async () => {
        await navigator.serviceWorker.ready
    })
    await page.context().setOffline(true)
    await page.reload()
    await expect(cards).toHaveCount(40)
    await expect(page.locator('[data-last-updated]')).toContainText('Нет сети')
    await expect(cards.first().locator('a')).toHaveAttribute(
        'href',
        'https://articles.example/0',
    )
    fail = true
    await page.context().setOffline(false)
    await expect(page.locator('[data-last-updated]')).toContainText('Сбой')
    await expect(page.locator('[data-refresh-toast]')).toBeHidden()
    await expect(cards).toHaveCount(40)
    expect((await storedState(page)).lastUpdated).toBe(checked)
    await expect(page.locator('[data-last-updated]')).toHaveAttribute(
        'data-last-updated-value',
        checked,
    )
    await page.locator('.fab__updated').click()
    await expect(page.getByText(/HTTP 503/)).toBeVisible()
    await page.screenshot({
        path: 'output/playwright/feed-status-mobile.png',
        animations: 'disabled',
    })
    await checkPopup(page, 2)
    await page.locator('.fab__updated').click()
    fail = false
    await page
        .getByRole('button', {name: 'Повторить для лент с ошибками'})
        .click()
    await expect
        .poll(async () => (await storedState(page)).lastUpdated)
        .not.toBe(checked)
    await expect(page.getByText(/HTTP 503/)).toHaveCount(0)
})

test('cached items appear before a delayed network response and are then replaced', async ({
    page,
}) => {
    await preparePage(page, {state: initialState(1)})
    await page.goto('/')
    const first = page.locator('.feed__item').first()
    await expect(first).toBeVisible()
    await expect(page.locator('[data-action=refresh]')).toBeEnabled()
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    await page.route('https://cors.kurilov.workers.dev/**', async (route) => {
        await gate
        return route.fulfill({contentType: 'application/xml', body: feedXml(2)})
    })
    await page.reload()
    try {
        await expect(first).toHaveAttribute(
            'data-item-key',
            'https://articles.example/0',
        )
        await expect(page.locator('[data-action=refresh]')).toBeDisabled()
    } finally {
        release()
    }
    await expect(first).toHaveAttribute(
        'data-item-key',
        'https://articles.example/-2',
    )
})

test('a subscription added during refresh uses its validated RSS immediately', async ({
    page,
}) => {
    await preparePage(page, {state: initialState(1)})
    const calls: string[] = []
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    await page.route('https://cors.kurilov.workers.dev/**', async (route) => {
        const url = new URL(route.request().url()).searchParams.get('url')!
        calls.push(url)
        if (url.endsWith('/0')) await gate
        return route.fulfill({contentType: 'application/xml', body: feedXml()})
    })
    await page.goto('/')
    try {
        await expect(page.locator('[data-action=refresh]')).toBeDisabled()
        await page.getByRole('button', {name: 'Настройки', exact: true}).click()
        await page.locator('[data-settings-section="sources"]').click()
        await page.locator('.settings__folder-toggle').first().click()
        await page
            .getByRole('button', {name: 'Добавить подписку', exact: true})
            .click()
        await page
            .getByRole('textbox', {name: 'Название подписки', exact: true})
            .fill('Новая лента')
        await page
            .getByRole('textbox', {name: 'Прямая ссылка на RSS-поток'})
            .fill('https://feeds.example/new')
        await page
            .getByRole('button', {name: 'Подписаться', exact: true})
            .click()
        await expect(page.locator('.feed__item-source').first()).toHaveText(
            'Новая лента',
        )
        expect(calls).toEqual([
            'https://feeds.example/0',
            'https://feeds.example/new',
        ])
    } finally {
        release()
    }
    await expect(page.locator('[data-action=refresh]')).toBeEnabled()
})

test('retrying one source removes only that source from the open dialog', async ({
    page,
}) => {
    await page.setViewportSize({width: 320, height: 568})
    // Exercise the backdrop fallback without native light dismiss.
    await page.addInitScript(() => {
        Reflect.deleteProperty(HTMLDialogElement.prototype, 'closedBy')
    })
    let fail = true
    await preparePage(page, {state: initialState(2), fail: () => fail})
    await page.goto('/')
    const status = page.locator('[data-last-updated]')
    await expect(status).toHaveText('Сбой обновления')
    await status.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.locator('.feed-status__source')).toHaveCount(2)
    fail = false
    await dialog
        .getByRole('button', {name: 'Обновить «Избранный источник»'})
        .click()
    await expect(status).toHaveText('Обновлено 1 из 2')
    await expect(dialog.locator('.feed-status__source strong')).toHaveText([
        'Источник 1',
    ])
    await checkPopup(page, 2)
    await page.screenshot({
        path: 'output/playwright/refresh-failed-mobile.png',
        animations: 'disabled',
    })
})
