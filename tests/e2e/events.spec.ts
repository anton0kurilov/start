import {test, expect} from '@playwright/test'
import {fixedTime, initialState, preparePage} from '../fixtures/rss.mjs'

test('event groups retain every original and only regroup on request after local encoding', async ({
    page,
}) => {
    test.setTimeout(90000)
    const titles = [
        'Apple представила новый смартфон iPhone 17',
        'Apple анонсировала смартфон iPhone 17',
        'Apple представила новый флагман iPhone 17',
        'Apple представила новый смартфон iPhone 17 Pro',
    ]
    const state = initialState(titles.length)
    state.settings.showRecommendedColumn = true
    await preparePage(page, {state})
    await page.route('https://cors.kurilov.workers.dev/**', (route) => {
        const feed = new URL(route.request().url()).searchParams.get('url')!
        const i = Number(new URL(feed).pathname.slice(1))
        return route.fulfill({
            contentType: 'application/xml',
            body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Новости</title><item><guid>article-${i}</guid><title>${titles[i]}</title><link>https://news.example/${i}</link><pubDate>${new Date(fixedTime - 60000 * i).toUTCString()}</pubDate></item></channel></rss>`,
        })
    })
    await page.route('https://news.example/**', (route) =>
        route.fulfill({body: 'ok'}),
    )
    await page.addInitScript(() => {
        const Base = Worker
        window.Worker = class extends Base {
            constructor(url: string | URL, options?: WorkerOptions) {
                super(url, options)
                this.addEventListener('message', ({data}) => {
                    if (data.vector)
                        (window as any).failEncoder = () =>
                            this.dispatchEvent(
                                new MessageEvent('message', {
                                    data: {error: 'encoder failure'},
                                }),
                            )
                })
            }
        }
    })
    await page.goto('/')
    const recommended = page.locator('[data-column-key="recommended"]')
    const cards = recommended.locator('.feed__item')
    const originals = page.locator('[data-column-key^="folder:"] .feed__item')
    await expect(originals).toHaveCount(4)
    await expect(cards).toHaveCount(3)
    await expect(recommended.locator('summary')).toHaveText('Ещё 1 источник')
    await page.getByRole('button', {name: 'Настройки', exact: true}).click()
    await page.locator('[data-settings-section="interface"]').click()
    await page
        .getByRole('button', {name: /Загрузить данные для прогноза/})
        .click()
    await expect(
        page.getByText('Локальная обработка включена.', {exact: false}),
    ).toBeVisible({timeout: 60000})
    await page.getByRole('button', {name: 'Закрыть', exact: true}).click()
    const regroup = recommended.getByRole('button', {name: /Обновить подборку/})
    await expect(regroup).toBeVisible({timeout: 15000})
    await expect(cards).toHaveCount(3)
    await regroup.click()
    await expect(cards).toHaveCount(2)
    await expect(cards.last()).toContainText('17 Pro')
    const details = recommended.locator('details')
    await details.getByText('Ещё 2 источника').click()
    await expect(details.locator('a')).toHaveCount(2)
    await expect(details.locator('a').first()).toHaveAttribute(
        'href',
        'https://news.example/1',
    )
    await expect(details.locator('a').last()).toContainText(titles[2])
    await page.screenshot({path: 'output/playwright/events-desktop.png'})
    const mark = recommended.locator('[data-action=mark-column-read]')
    await details.locator('summary').click()
    await mark.click()
    await expect(
        page.locator('[data-column-key^="folder:"] .feed__item--visited'),
    ).toHaveCount(4)
    await mark.click()
    await expect(
        page.locator('[data-column-key^="folder:"] .feed__item--visited'),
    ).toHaveCount(0)
    await details.locator('summary').click()
    await page.setViewportSize({width: 320, height: 640})
    await expect(details.locator('a').last()).toBeVisible()
    await page.screenshot({path: 'output/playwright/events-mobile.png'})
    const popup = page.waitForEvent('popup')
    await details.locator('a').first().click()
    await (await popup).close()
    await expect(originals.nth(1)).toHaveClass(/--visited/)
    await expect(cards.first()).not.toHaveClass(/--visited/)
    await expect(originals).toHaveCount(4)
    // Loss of the worker after grouping must not replace the open session.
    await page.evaluate(() => (window as any).failEncoder())
    await expect(page.locator('[data-semantic-status=error]')).toHaveCount(1)
    await expect(cards).toHaveCount(2)
    await expect(details.locator('a').last()).toBeVisible()
    const toast = page.getByRole('group', {name: 'Ваша оценка'})
    await cards.first().getByRole('button', {name: 'Неинтересно'}).click()
    await toast.getByText('Уточнить').click()
    await page.getByRole('button', {name: /Уже видел/}).click()
    await expect(cards).toHaveCount(1)
    await expect(cards.first()).toContainText('17 Pro')
    await expect(originals).toHaveCount(4)
    await toast.getByText('Отменить').click()
    await expect(cards).toHaveCount(2)
    await cards
        .first()
        .getByRole('button', {name: 'Почему рекомендуем'})
        .click()
    await page.getByRole('button', {name: 'Уточнить причину'}).click()
    await page.getByRole('button', {name: /Уже видел/}).click()
    await expect(cards).toHaveCount(1)
    await page.reload()
    await expect(originals).toHaveCount(4)
    await expect(cards).toHaveCount(1)
    await expect(cards.first()).toContainText('17 Pro')
})
