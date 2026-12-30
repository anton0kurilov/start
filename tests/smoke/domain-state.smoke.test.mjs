import test from 'node:test'
import assert from 'node:assert/strict'
import {IDBFactory, IDBKeyRange} from 'fake-indexeddb'
import {createLocalDatabase, recordMap} from '../../src/app/local-database.ts'
import {createRepository} from '../../src/app/repository.ts'
import {domainState} from '../../src/app/commands.ts'
import {createAppController} from '../../src/app/controller.ts'
import {train} from '../../src/learning/train.ts'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

import {
    CORS_PROXY,
    FETCH_TIMEOUT,
    MODEL_IMPRESSION_NEGATIVE_DELAY_MS,
    MODEL_STATE_SCHEMA_VERSION,
    MODEL_VERSION,
} from '../../src/scripts/constants.js'

const DOMAIN_MODULE_URL = pathToFileURL(
    path.resolve(process.cwd(), 'src/scripts/domain.js'),
).href

globalThis.IDBKeyRange = IDBKeyRange
const cleanup = []
test.afterEach(() => {
    for (const close of cleanup.splice(0)) close()
})

async function loadFreshDomainModule(initialState = null) {
    const database = createLocalDatabase({factory: new IDBFactory()})
    const repository = await createRepository(database)
    const domain = await import(
        `${DOMAIN_MODULE_URL}?smoke=${crypto.randomUUID()}`
    )
    if (initialState) await repository.replaceGuest(initialState)
    const controller = createAppController({
        api: domain,
        repository,
        host: null,
        isOnline: () => false,
    })
    cleanup.push(() => {
        controller.dispose()
        repository.close()
        database.close()
    })
    const stored = async () => {
        const loaded = await database.load('guest')
        return domainState(recordMap(loaded.records), loaded.profile)
    }
    return {domain, controller, repository, stored, database}
}

function trainDomain(domain) {
    const state = domain.getState()
    const {generation, artifacts} = train({
        id: 1,
        generation: state.predictionGeneration,
        model: state.modelState,
        now: Date.now(),
    })
    domain.applyTraining(generation, artifacts)
}

function createBaseState(overrides = {}) {
    return {
        folders: [],
        lastUpdated: null,
        settings: {
            autoMarkReadOnScroll: false,
            autoRefreshFeeds: false,
            showRecommendedColumn: false,
        },
        visitedItemKeys: [],
        clickedItemKeys: [],
        modelState: {
            schemaVersion: MODEL_STATE_SCHEMA_VERSION,
            modelVersion: MODEL_VERSION,
            interactionLog: [],
            modelArtifacts: {},
            calibrationArtifacts: {},
        },
        ...overrides,
    }
}

function createFeedDocument({
    localName = 'rss',
    namespaceURI = null,
    children = [{localName: 'channel', namespaceURI: null}],
    parserError = false,
    titles = [],
} = {}) {
    const entries = titles.map((title, index) => ({
        querySelector(selector) {
            if (selector === 'title') {
                return {textContent: title}
            }
            if (selector === 'guid') {
                return {textContent: `item-${index}`}
            }
            return null
        },
    }))
    return {
        documentElement: {localName, namespaceURI, children},
        querySelector(selector) {
            return selector === 'parsererror' && parserError ? {} : null
        },
        querySelectorAll(selector) {
            return selector === 'item' ? entries : []
        },
    }
}

function mockFeedResponse(t, {doc = createFeedDocument(), status = 200} = {}) {
    const originalDOMParser = globalThis.DOMParser
    globalThis.DOMParser = class {
        parseFromString(text, contentType) {
            assert.equal(text, 'mock feed response')
            assert.equal(contentType, 'text/xml')
            return doc
        }
    }
    t.after(() => {
        if (originalDOMParser) {
            globalThis.DOMParser = originalDOMParser
        } else {
            delete globalThis.DOMParser
        }
    })
    return t.mock.method(globalThis, 'fetch', async () => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => 'mock feed response',
    }))
}

function createInteractionEvent({
    type,
    itemKey,
    recordedAt,
    source = 'Tech Daily',
    feedId = 'feed-1',
    title = 'AI agent benchmark',
    link = `https://example.com/${itemKey}`,
    publishedAt = '2026-03-01T10:00:00.000Z',
}) {
    return {
        type,
        itemKey,
        recordedAt,
        snapshot: {
            source,
            feedId,
            title,
            link,
            publishedAt,
        },
    }
}

function createPublishedScorerState({
    probability,
    baselineCtr = 0.1,
    weights = {},
}) {
    return createBaseState({
        modelState: {
            schemaVersion: MODEL_STATE_SCHEMA_VERSION,
            modelVersion: MODEL_VERSION,
            interactionLog: [],
            modelArtifacts: {},
            calibrationArtifacts: {},
            publishedModelArtifacts: {
                totalLabeledSamples: 240,
                baselineCtr,
                bias: logit(probability),
                weights,
            },
            publishedCalibrationArtifacts: {
                ready: true,
                slope: 1,
                intercept: 0,
                metrics: {
                    ece: 0.04,
                    baselineCtr,
                },
            },
        },
    })
}

function logit(probability) {
    return Math.log(probability / (1 - probability))
}

async function withMockedNow(now, callback) {
    const originalNow = Date.now
    Date.now = () => now
    try {
        return await callback()
    } finally {
        Date.now = originalNow
    }
}

test('domain state mutations persist folders and feeds into storage', async (t) => {
    const fetchMock = mockFeedResponse(t)
    const {domain, controller, stored} = await loadFreshDomainModule()

    await controller.createFolder('Tech')
    let state = domain.getState()
    assert.equal(state.folders.length, 1)
    const folderId = state.folders[0].id
    assert.ok(folderId)

    const result = await controller.addFeed({
        folderId,
        name: 'Hacker News',
        url: 'news.ycombinator.com/rss',
    })
    assert.deepEqual(result, {ok: true})
    assert.equal(fetchMock.mock.callCount(), 1)
    assert.equal(
        fetchMock.mock.calls[0].arguments[0],
        `${CORS_PROXY}${encodeURIComponent('https://news.ycombinator.com/rss')}`,
    )
    state = domain.getState()
    assert.equal(state.folders[0].feeds.length, 1)
    assert.equal(
        state.folders[0].feeds[0].url,
        'https://news.ycombinator.com/rss',
    )
    assert.equal(state.folders[0].feeds[0].isFavorite, false)

    const persistedState = await stored()
    assert.equal(persistedState.folders.length, 1)
    assert.equal(persistedState.folders[0].feeds.length, 1)

    const feedId = state.folders[0].feeds[0].id
    await controller.removeFeed(feedId)
    assert.equal(domain.getState().folders[0].feeds.length, 0)
})

test('addFeed accepts RSS, Atom and RSS 1.0 documents without entries', async (t) => {
    const documents = [
        {name: 'RSS', doc: createFeedDocument()},
        {
            name: 'Atom',
            doc: createFeedDocument({
                localName: 'feed',
                namespaceURI: 'http://www.w3.org/2005/Atom',
                children: [],
            }),
        },
        {
            name: 'RSS 1.0',
            doc: createFeedDocument({
                localName: 'RDF',
                namespaceURI: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
                children: [
                    {
                        localName: 'channel',
                        namespaceURI: 'http://purl.org/rss/1.0/',
                    },
                ],
            }),
        },
    ]
    for (const {name, doc} of documents) {
        await t.test(name, async (t) => {
            mockFeedResponse(t, {doc})
            const {domain, controller, stored} = await loadFreshDomainModule()
            await controller.createFolder('Tech')
            const folderId = domain.getState().folders[0].id

            const result = await controller.addFeed({
                folderId,
                name: '  Example  ',
                url: 'https://example.com/feed',
            })

            assert.equal(result.ok, true)
            const feeds = (await stored()).folders[0].feeds
            assert.equal(feeds.length, 1)
            assert.equal(feeds[0].name, 'Example')
        })
    }
})

test('addFeed leaves state and storage unchanged for non-feed documents', async (t) => {
    const documents = [
        {name: 'HTML', doc: createFeedDocument({localName: 'html'})},
        {name: 'unrelated XML', doc: createFeedDocument({localName: 'data'})},
        {name: 'RSS without channel', doc: createFeedDocument({children: []})},
        {
            name: 'RSS with unrelated namespace',
            doc: createFeedDocument({namespaceURI: 'urn:example'}),
        },
        {
            name: 'Atom with unrelated namespace',
            doc: createFeedDocument({
                localName: 'feed',
                namespaceURI: 'urn:example',
            }),
        },
        {
            name: 'RDF without an RSS channel',
            doc: createFeedDocument({
                localName: 'RDF',
                namespaceURI: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
            }),
        },
        {name: 'malformed XML', doc: createFeedDocument({parserError: true})},
    ]
    for (const {name, doc} of documents) {
        await t.test(name, async (t) => {
            mockFeedResponse(t, {doc})
            const {domain, controller, stored} = await loadFreshDomainModule()
            await controller.createFolder('Tech')
            const folderId = domain.getState().folders[0].id
            const storedBefore = JSON.stringify(await stored())

            const result = await controller.addFeed({
                folderId,
                name: 'Example',
                url: 'https://example.com/feed',
            })

            assert.equal(result.ok, false)
            assert.match(result.error, /Не удалось проверить ленту/)
            assert.equal(domain.getState().folders[0].feeds.length, 0)
            assert.equal(JSON.stringify(await stored()), storedBefore)
        })
    }
})

test('addFeed does not persist a feed while validation is pending', async (t) => {
    const fetchMock = mockFeedResponse(t)
    let resolveBody
    const body = new Promise((resolve) => {
        resolveBody = resolve
    })
    fetchMock.mock.mockImplementation(async () => ({
        ok: true,
        text: () => body,
    }))
    const {domain, controller, stored} = await loadFreshDomainModule()
    await controller.createFolder('Tech')
    const folderId = domain.getState().folders[0].id
    const storedBefore = JSON.stringify(await stored())

    const request = controller.addFeed({
        folderId,
        name: 'Example',
        url: 'https://example.com/feed',
    })

    assert.equal(domain.getState().folders[0].feeds.length, 0)
    assert.equal(JSON.stringify(await stored()), storedBefore)
    resolveBody('mock feed response')
    assert.equal((await request).ok, true)
    assert.equal((await stored()).folders[0].feeds.length, 1)
})

test('addFeed handles a column removed while validation is pending', async (t) => {
    mockFeedResponse(t)
    const {domain, controller, stored} = await loadFreshDomainModule()
    await controller.createFolder('Tech')
    const folderId = domain.getState().folders[0].id

    const request = controller.addFeed({
        folderId,
        name: 'Example',
        url: 'https://example.com/feed',
    })
    await controller.removeFolder(folderId)
    const storedAfterRemoval = JSON.stringify(await stored())

    assert.equal((await request).ok, false)
    assert.equal(domain.getState().folders.length, 0)
    assert.equal(JSON.stringify(await stored()), storedAfterRemoval)
})

test('addFeed does not fetch invalid URLs or missing columns', async (t) => {
    const fetchMock = mockFeedResponse(t)
    const {domain, controller, stored} = await loadFreshDomainModule()
    await controller.createFolder('Tech')
    const folderId = domain.getState().folders[0].id
    const storedBefore = JSON.stringify(await stored())

    for (const url of ['', 'https://', 'ftp://example.com/feed']) {
        assert.equal(
            (await controller.addFeed({folderId, name: 'Example', url})).ok,
            false,
        )
    }
    assert.equal(
        (
            await controller.addFeed({
                folderId: 'missing',
                name: 'Example',
                url: 'https://example.com/feed',
            })
        ).ok,
        false,
    )
    assert.equal(fetchMock.mock.callCount(), 0)
    assert.equal(JSON.stringify(await stored()), storedBefore)
})

test('addFeed does not persist a feed after HTTP or network errors', async (t) => {
    for (const status of [404, 500]) {
        await t.test(`HTTP ${status}`, async (t) => {
            mockFeedResponse(t, {status})
            const {domain, controller, stored} = await loadFreshDomainModule()
            await controller.createFolder('Tech')
            const folderId = domain.getState().folders[0].id
            const storedBefore = JSON.stringify(await stored())

            const result = await controller.addFeed({
                folderId,
                name: 'Example',
                url: 'https://example.com/feed',
            })

            assert.equal(result.ok, false)
            assert.match(result.error, new RegExp(`HTTP ${status}`))
            assert.equal(domain.getState().folders[0].feeds.length, 0)
            assert.equal(JSON.stringify(await stored()), storedBefore)
        })
    }
    await t.test('network error', async (t) => {
        t.mock.method(globalThis, 'fetch', async () => {
            throw new TypeError('Failed to fetch')
        })
        const {domain, controller, stored} = await loadFreshDomainModule()
        await controller.createFolder('Tech')
        const folderId = domain.getState().folders[0].id
        const storedBefore = JSON.stringify(await stored())

        const result = await controller.addFeed({
            folderId,
            name: 'Example',
            url: 'https://example.com/feed',
        })

        assert.equal(result.ok, false)
        assert.match(result.error, /ошибка сети\/CORS/)
        assert.equal(domain.getState().folders[0].feeds.length, 0)
        assert.equal(JSON.stringify(await stored()), storedBefore)
    })
})

test('addFeed does not persist a feed after a body-read timeout', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']})
    t.mock.method(globalThis, 'fetch', async (url, {signal}) => ({
        ok: true,
        text: () =>
            new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => {
                    reject(new DOMException('aborted', 'AbortError'))
                })
            }),
    }))
    const {domain, controller, stored} = await loadFreshDomainModule()
    await controller.createFolder('Tech')
    const folderId = domain.getState().folders[0].id
    const storedBefore = JSON.stringify(await stored())
    const request = controller.addFeed({
        folderId,
        name: 'Example',
        url: 'https://example.com/feed',
    })
    await Promise.resolve()
    await Promise.resolve()
    t.mock.timers.tick(FETCH_TIMEOUT)

    const result = await request
    assert.equal(result.ok, false)
    assert.match(result.error, /таймаут запроса/)
    assert.equal(domain.getState().folders[0].feeds.length, 0)
    assert.equal(JSON.stringify(await stored()), storedBefore)
})

test('refreshAll keeps the timeout active while reading the feed body', async (t) => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    let bodyReadStarted = false

    t.mock.timers.enable({apis: ['setTimeout']})
    globalThis.fetch = async (url, options = {}) => {
        void url
        fetchCalls += 1
        return {
            ok: true,
            status: 200,
            text() {
                bodyReadStarted = true
                return new Promise((resolve, reject) => {
                    void resolve
                    options.signal.addEventListener(
                        'abort',
                        () => {
                            const error = new Error('aborted')
                            error.name = 'AbortError'
                            reject(error)
                        },
                        {once: true},
                    )
                })
            },
        }
    }

    try {
        const initialState = createBaseState({
            folders: [
                {
                    id: 'folder-1',
                    name: 'Tech',
                    feeds: [
                        {
                            id: 'feed-1',
                            name: 'Example',
                            url: 'https://example.com/feed.xml',
                        },
                    ],
                },
            ],
        })
        const {domain} = await loadFreshDomainModule(initialState)
        const refreshPromise = domain.refreshAll()

        for (let attempt = 0; attempt < 10 && !bodyReadStarted; attempt += 1) {
            await Promise.resolve()
        }
        assert.equal(fetchCalls, 1)
        assert.equal(bodyReadStarted, true)

        t.mock.timers.tick(FETCH_TIMEOUT)
        const result = await refreshPromise

        assert.equal(result.errorsCount, 1)
        assert.equal(result.errors[0].message, 'таймаут запроса')
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('updateFeed updates stored feed name and normalizes url', async () => {
    const initialState = createBaseState({
        folders: [
            {
                id: 'folder-1',
                name: 'Tech',
                feeds: [
                    {
                        id: 'feed-1',
                        name: 'Hacker News',
                        url: 'https://news.ycombinator.com/rss',
                    },
                    {
                        id: 'feed-2',
                        name: 'Lobsters',
                        url: 'https://lobste.rs/rss',
                    },
                ],
            },
        ],
    })
    const {domain, controller, stored} =
        await loadFreshDomainModule(initialState)

    const result = await controller.updateFeed({
        folderId: 'folder-1',
        feedId: 'feed-1',
        name: 'HN Frontpage',
        url: 'hnrss.github.io/frontpage',
    })

    assert.deepEqual(result, {ok: true, urlChanged: true})

    const updatedFeed = domain.getState().folders[0].feeds[0]
    assert.equal(updatedFeed.name, 'HN Frontpage')
    assert.equal(updatedFeed.url, 'https://hnrss.github.io/frontpage')

    const persistedState = await stored()
    assert.equal(persistedState.folders[0].feeds[0].name, 'HN Frontpage')
    assert.equal(
        persistedState.folders[0].feeds[0].url,
        'https://hnrss.github.io/frontpage',
    )
})

test('setFeedFavorite persists the subscription favorite state', async () => {
    const initialState = createBaseState({
        folders: [
            {
                id: 'folder-1',
                name: 'Tech',
                feeds: [
                    {
                        id: 'feed-1',
                        name: 'Hacker News',
                        url: 'https://news.ycombinator.com/rss',
                    },
                ],
            },
        ],
    })
    const {domain, controller, stored} =
        await loadFreshDomainModule(initialState)

    await controller.favorite('feed-1', true)
    assert.equal(domain.getState().folders[0].feeds[0].isFavorite, true)
    assert.equal((await stored()).folders[0].feeds[0].isFavorite, true)
})

test('updateFolder trims and persists renamed column', async () => {
    const initialState = createBaseState({
        folders: [
            {
                id: 'folder-1',
                name: 'Tech',
                feeds: [],
            },
        ],
    })
    const {domain, controller, stored} =
        await loadFreshDomainModule(initialState)

    const result = await controller.updateFolder('folder-1', '  Product  ')

    assert.deepEqual(result, {ok: true})
    assert.equal(domain.getState().folders[0].name, 'Product')

    const persistedState = await stored()
    assert.equal(persistedState.folders[0].name, 'Product')
})

test('markItemsVisited and unmarkItemsVisited keep unique visited keys', async () => {
    const {domain, controller} = await loadFreshDomainModule()

    await controller.read(['item-a', 'item-a', 'item-b'])
    assert.deepEqual(domain.getState().visitedItemKeys, ['item-a', 'item-b'])

    await controller.read(['item-a'], false)
    assert.deepEqual(domain.getState().visitedItemKeys, ['item-b'])
})

test('reorderFolders persists order and preserves column data after reload', async () => {
    const initialState = createBaseState({
        folders: [
            {
                id: 'tech',
                name: 'Tech',
                feeds: [
                    {id: 'rss', name: 'RSS', url: 'https://example.com/rss'},
                ],
            },
            {id: 'news', name: 'News', feeds: []},
            {id: 'design', name: 'Design', feeds: []},
        ],
        visitedItemKeys: ['read-item'],
    })
    const {domain, controller, stored} =
        await loadFreshDomainModule(initialState)
    const folders = [...domain.getState().folders]
    const expectedIds = ['design', 'tech', 'news']

    assert.deepEqual(await controller.reorder(expectedIds), {ok: true})
    assert.deepEqual(domain.getState().folders, [
        folders[2],
        folders[0],
        folders[1],
    ])
    assert.deepEqual(domain.getState().folders[1], folders[0])
    const storedState = await stored()
    assert.deepEqual(
        storedState.folders.map((folder) => folder.id),
        expectedIds,
    )
    assert.deepEqual(storedState.visitedItemKeys, ['read-item'])
    assert.deepEqual(domain.exportState().folders, storedState.folders)

    const {domain: reloaded} = await loadFreshDomainModule(storedState)
    assert.deepEqual(reloaded.getState().folders, storedState.folders)
})

test('reorderFolders rejects incomplete, duplicate and unknown columns', async () => {
    const {domain, controller, stored} = await loadFreshDomainModule(
        createBaseState({
            folders: [
                {id: 'tech', name: 'Tech', feeds: []},
                {id: 'news', name: 'News', feeds: []},
            ],
        }),
    )
    const before = JSON.stringify(domain.getState())
    const storedBefore = JSON.stringify(await stored())

    const invalidOrders = [
        null,
        [],
        ['tech'],
        ['tech', 'tech'],
        ['news', 'missing'],
    ]
    for (const order of invalidOrders) {
        assert.deepEqual(await controller.reorder(order), {ok: false})
    }
    assert.equal(JSON.stringify(domain.getState()), before)
    assert.equal(JSON.stringify(await stored()), storedBefore)
})

test('reorderFolders keeps the previous order when saving fails', async () => {
    const {domain, controller, database} = await loadFreshDomainModule(
        createBaseState({
            folders: [
                {id: 'tech', name: 'Tech', feeds: []},
                {id: 'news', name: 'News', feeds: []},
            ],
        }),
    )
    const folders = domain.getState().folders
    database.commit = async () => {
        throw new Error('Storage quota exceeded')
    }

    assert.deepEqual(await controller.reorder(['news', 'tech']), {ok: false})
    assert.equal(domain.getState().folders, folders)
    assert.deepEqual(await controller.reorder(['tech', 'news']), {ok: true})
})

test('controller stores an impression and a click once, and an explicit dismissal takes priority', async () => {
    const {domain, controller, repository, stored} =
        await loadFreshDomainModule()
    const card = {
        itemKey: 'article',
        feedId: 'rss',
        source: 'News',
        title: 'Article',
        link: 'https://example.com/article',
    }
    controller.impression(card)
    controller.impression(card)
    await repository.flush()
    await controller.open(card)
    await controller.open(card)
    trainDomain(domain)
    assert.equal(domain.getState().modelState.modelArtifacts.positiveSamples, 1)
    await controller.react(card, 'dismiss')
    trainDomain(domain)
    const state = await stored()
    assert.deepEqual(state.clickedItemKeys, ['article'])
    assert.deepEqual(
        state.modelState.interactionLog.map((row) => row.type).sort(),
        ['click', 'dismiss', 'impression'],
    )
    assert.equal(
        domain.getState().modelState.modelArtifacts.explicitNegativeSamples,
        1,
    )
    assert.equal(domain.isItemDismissed('article'), true)
})

test('worker training upgrades stale impressions into weak negatives', async () => {
    const now = Date.parse('2026-03-09T10:00:00.000Z')
    const oldImpressionAt = now - MODEL_IMPRESSION_NEGATIVE_DELAY_MS - 1000

    const initialState = createBaseState({
        modelState: {
            schemaVersion: MODEL_STATE_SCHEMA_VERSION,
            modelVersion: 1,
            interactionLog: [
                createInteractionEvent({
                    type: 'impression',
                    itemKey: 'stale-item',
                    recordedAt: oldImpressionAt,
                }),
            ],
            modelArtifacts: {},
            calibrationArtifacts: {},
        },
    })

    const {domain} = await withMockedNow(now, async () => {
        const loaded = await loadFreshDomainModule(initialState)
        trainDomain(loaded.domain)
        return loaded
    })

    assert.equal(
        domain.getState().modelState.modelArtifacts.totalLabeledSamples,
        1,
    )
    assert.equal(
        domain.getState().modelState.modelArtifacts.weakNegativeSamples,
        1,
    )
})

test('getFeedItemUsefulness marks previously clicked item as clicked', async () => {
    const {domain} = await loadFreshDomainModule(
        createBaseState({
            clickedItemKeys: ['https://example.com/repeat'],
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        id: 'id-1',
        source: 'Any source',
        title: 'Any headline',
        link: 'https://example.com/repeat',
    })

    assert.equal(usefulness.label, 'посетил')
    assert.equal(usefulness.tone, 'high')
    assert.ok(usefulness.percentage >= 90)
})

test('recommendation scoring does not promote opened posts while learning', async () => {
    const {domain, controller} = await loadFreshDomainModule()
    const item = {
        source: 'Any source',
        title: 'Any headline',
        link: 'https://example.com/opened',
    }

    await controller.read([item.link])
    await controller.open({...item, itemKey: item.link})

    assert.equal(domain.getFeedItemUsefulness(item).label, 'посетил')
    assert.equal(
        domain.getFeedItemUsefulness(item, {includeClickBoost: false}).tone,
        'learning',
    )
})

test('recommendation scoring keeps the model prediction after opening a post', async () => {
    for (const [probability, expectedTone] of [
        [0.04, 'low'],
        [0.4, 'high'],
    ]) {
        const {domain, controller} = await loadFreshDomainModule(
            createPublishedScorerState({probability}),
        )
        const item = {
            source: 'Any source',
            title: 'Any headline',
            link: `https://example.com/predicted-${expectedTone}`,
        }
        const before = domain.getFeedItemUsefulness(item, {
            includeClickBoost: false,
        })
        assert.equal(before.tone, expectedTone)

        await controller.read([item.link])
        await controller.open({...item, itemKey: item.link})

        assert.equal(domain.getFeedItemUsefulness(item).label, 'посетил')
        assert.deepEqual(
            domain.getFeedItemUsefulness(item, {includeClickBoost: false}),
            before,
        )
    }
})

test('getFeedItemUsefulness prioritizes dismiss over a prior click', async () => {
    const {domain, controller} = await loadFreshDomainModule()

    await controller.open({
        itemKey: 'https://example.com/conflict',
        feedId: 'feed-1',
        source: 'Any source',
        title: 'Any headline',
        link: 'https://example.com/conflict',
    })
    await controller.react(
        {
            itemKey: 'https://example.com/conflict',
            feedId: 'feed-1',
            source: 'Any source',
            title: 'Any headline',
            link: 'https://example.com/conflict',
        },
        'dismiss',
    )

    const usefulness = domain.getFeedItemUsefulness({
        id: 'id-2',
        source: 'Any source',
        title: 'Any headline',
        link: 'https://example.com/conflict',
    })

    assert.equal(usefulness.label, 'Неинтересно')
    assert.equal(usefulness.tone, 'low')
    assert.equal(usefulness.percentage, 0)
})

test('getFeedItemUsefulness keeps learning mode without calibrated scorer data', async () => {
    const {domain} = await loadFreshDomainModule(
        createBaseState({
            clickModel: {
                totalClicks: 120,
            },
            clickModelV2: {
                schemaVersion: 2,
                totalEvents: 999,
            },
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'new source',
        link: 'https://unknown.example.com/news',
        title: 'Completely unseen headline terms',
    })

    assert.equal(usefulness.tone, 'learning')
    assert.equal(usefulness.score, null)
    assert.equal(usefulness.percentage, null)
})

test('getFeedItemUsefulness keeps using the last published calibration', async () => {
    const {domain} = await loadFreshDomainModule(
        createBaseState({
            modelState: {
                schemaVersion: MODEL_STATE_SCHEMA_VERSION,
                modelVersion: 1,
                interactionLog: [],
                modelArtifacts: {
                    totalLabeledSamples: 48,
                    bias: -0.3,
                    weights: {},
                },
                calibrationArtifacts: {
                    ready: false,
                    slope: 1,
                    intercept: 0,
                    metrics: {
                        ece: 0.4,
                    },
                },
                publishedModelArtifacts: {
                    totalLabeledSamples: 42,
                    bias: 0.35,
                    weights: {},
                },
                publishedCalibrationArtifacts: {
                    ready: true,
                    slope: 1,
                    intercept: 0,
                    metrics: {
                        ece: 0.04,
                    },
                },
            },
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Stable source',
        link: 'https://example.com/stable',
        title: 'Stable headline',
    })

    assert.equal(usefulness.tone, 'high')
    assert.equal(usefulness.label, '59%')
    assert.equal(usefulness.percentage, 59)
    assert.match(usefulness.title, /Оценка интереса — 59%/)
})

test('getFeedItemUsefulness falls back to approximate percentages for large datasets', async () => {
    const {domain} = await loadFreshDomainModule()
    Object.assign(domain.getState().modelState, {
        modelArtifacts: {
            trainedAt: null,
            totalLabeledSamples: 420,
            trainingSize: 336,
            holdoutSize: 84,
            positiveSamples: 140,
            explicitNegativeSamples: 180,
            weakNegativeSamples: 100,
            baselineCtr: 0.33,
            bias: 0.35,
            weights: {},
            topFeatures: [],
        },
        calibrationArtifacts: {
            ready: true,
            trainedAt: null,
            slope: 1,
            intercept: 0,
            holdoutSize: 84,
            metrics: {
                prAuc: 0.5,
                logLoss: 0.6,
                brier: 0.2,
                ece: 0.12,
                baselineCtr: 0.33,
                bucketCtrs: [],
            },
        },
        publishedModelArtifacts: {},
        publishedCalibrationArtifacts: {},
    })

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Approx source',
        link: 'https://example.com/approx',
        title: 'Approx headline',
    })

    assert.equal(usefulness.tone, 'high')
    assert.equal(usefulness.label, '~59%')
    assert.equal(usefulness.percentage, 59)
    assert.match(
        usefulness.title,
        /Предварительная оценка интереса — около 59%/,
    )
})

test('getFeedItemUsefulness keeps learning mode for collapsed calibration', async () => {
    const {domain} = await loadFreshDomainModule(
        createBaseState({
            modelState: {
                schemaVersion: MODEL_STATE_SCHEMA_VERSION,
                modelVersion: MODEL_VERSION,
                interactionLog: [],
                modelArtifacts: {
                    totalLabeledSamples: 1144,
                    baselineCtr: 0.26,
                    bias: -0.9,
                    weights: {
                        'source:example': 0.5,
                    },
                },
                calibrationArtifacts: {
                    ready: true,
                    slope: -0.0076,
                    intercept: -0.315,
                    metrics: {
                        ece: 0.05,
                        baselineCtr: 0.38,
                    },
                },
                publishedModelArtifacts: {
                    totalLabeledSamples: 1144,
                    baselineCtr: 0.26,
                    bias: -0.9,
                    weights: {
                        'source:example': 0.5,
                    },
                },
                publishedCalibrationArtifacts: {
                    ready: true,
                    slope: -0.0076,
                    intercept: -0.315,
                    metrics: {
                        ece: 0.05,
                        baselineCtr: 0.38,
                    },
                },
            },
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Example',
        link: 'https://example.com/collapsed',
        title: 'Collapsed scorer headline',
    })

    assert.equal(usefulness.tone, 'learning')
    assert.equal(usefulness.score, null)
    assert.equal(usefulness.percentage, null)
})

test('getFeedItemUsefulness colors against calibrated baseline first', async () => {
    const {domain} = await loadFreshDomainModule(
        createBaseState({
            modelState: {
                schemaVersion: MODEL_STATE_SCHEMA_VERSION,
                modelVersion: MODEL_VERSION,
                interactionLog: [],
                modelArtifacts: {},
                calibrationArtifacts: {},
                publishedModelArtifacts: {
                    totalLabeledSamples: 240,
                    baselineCtr: 0.26,
                    bias: logit(0.43),
                    weights: {},
                },
                publishedCalibrationArtifacts: {
                    ready: true,
                    slope: 1,
                    intercept: 0,
                    metrics: {
                        ece: 0.04,
                        baselineCtr: 0.38,
                    },
                },
            },
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Calibrated source',
        link: 'https://example.com/calibrated-baseline',
        title: 'Calibrated baseline headline',
    })

    assert.equal(usefulness.tone, 'medium')
    assert.equal(usefulness.label, '43%')
    assert.match(usefulness.title, /средний уровень — 38%/)
})

test('getFeedItemUsefulness maps clearly weak item to low tone', async () => {
    const {domain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.04,
            baselineCtr: 0.1,
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Cold source',
        link: 'https://example.com/weak',
        title: 'Weak headline',
    })

    assert.equal(usefulness.tone, 'low')
    assert.equal(usefulness.label, '4%')
    assert.equal(usefulness.percentage, 4)
})

test('getFeedItemUsefulness maps average baseline item to medium tone', async () => {
    const {domain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.1,
            baselineCtr: 0.1,
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Normal source',
        link: 'https://example.com/average',
        title: 'Average headline',
    })

    assert.equal(usefulness.tone, 'medium')
    assert.equal(usefulness.label, '10%')
    assert.equal(usefulness.percentage, 10)
    assert.match(usefulness.title, /средний уровень — 10%/)
})

test('getFeedItemUsefulness maps strong lift over baseline to high tone', async () => {
    const {domain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.22,
            baselineCtr: 0.1,
        }),
    )

    const usefulness = domain.getFeedItemUsefulness({
        source: 'Strong source',
        link: 'https://example.com/strong',
        title: 'Strong headline',
    })

    assert.equal(usefulness.tone, 'high')
    assert.equal(usefulness.label, '22%')
    assert.equal(usefulness.percentage, 22)
})

test('getFeedItemUsefulness handles zone boundaries predictably', async () => {
    const {domain: belowMediumDomain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.07,
            baselineCtr: 0.1,
        }),
    )
    const {domain: aboveMediumDomain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.08,
            baselineCtr: 0.1,
        }),
    )
    const {domain: belowHighDomain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.18,
            baselineCtr: 0.1,
        }),
    )
    const {domain: aboveHighDomain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.2,
            baselineCtr: 0.1,
        }),
    )

    assert.equal(
        belowMediumDomain.getFeedItemUsefulness({
            source: 'Boundary source',
            link: 'https://example.com/below-medium',
            title: 'Below medium boundary',
        }).tone,
        'low',
    )
    assert.equal(
        aboveMediumDomain.getFeedItemUsefulness({
            source: 'Boundary source',
            link: 'https://example.com/above-medium',
            title: 'Above medium boundary',
        }).tone,
        'medium',
    )
    assert.equal(
        belowHighDomain.getFeedItemUsefulness({
            source: 'Boundary source',
            link: 'https://example.com/below-high',
            title: 'Below high boundary',
        }).tone,
        'medium',
    )
    assert.equal(
        aboveHighDomain.getFeedItemUsefulness({
            source: 'Boundary source',
            link: 'https://example.com/above-high',
            title: 'Above high boundary',
        }).tone,
        'high',
    )
})

test('getFeedItemUsefulness caps a single negative factor impact', async () => {
    const {domain} = await loadFreshDomainModule(
        createPublishedScorerState({
            probability: 0.5,
            baselineCtr: 0.1,
            weights: {
                'source:trusted': -6,
            },
        }),
    )

    const unaffected = domain.getFeedItemUsefulness({
        source: 'Neutral',
        link: 'https://example.com/neutral',
        title: 'Good headline',
    })
    const penalized = domain.getFeedItemUsefulness({
        source: 'Trusted',
        link: 'https://example.com/penalized',
        title: 'Good headline',
    })

    assert.equal(unaffected.tone, 'high')
    assert.equal(penalized.tone, 'medium')
    assert.ok(penalized.percentage >= 14)
})

test('retraining is deterministic for the same interaction log', async () => {
    const now = Date.parse('2026-03-09T12:00:00.000Z')
    const events = []

    for (let index = 0; index < 24; index += 1) {
        const recordedAt = now - (24 - index) * 60 * 60 * 1000
        const itemKey = `item-${index}`
        const baseEvent = createInteractionEvent({
            type: 'impression',
            itemKey,
            recordedAt: recordedAt - 5000,
            title: index % 2 === 0 ? 'AI agent benchmark' : 'Market outlook',
            link: `https://example.com/${itemKey}`,
        })
        events.push(baseEvent)
        events.push(
            createInteractionEvent({
                type: index % 2 === 0 ? 'click' : 'dismiss',
                itemKey,
                recordedAt,
                title: baseEvent.snapshot.title,
                link: baseEvent.snapshot.link,
            }),
        )
    }

    const initialState = createBaseState({
        modelState: {
            schemaVersion: MODEL_STATE_SCHEMA_VERSION,
            modelVersion: 1,
            interactionLog: events,
            modelArtifacts: {},
            calibrationArtifacts: {},
        },
    })

    const first = await withMockedNow(now, async () => {
        const {domain} = await loadFreshDomainModule(initialState)
        trainDomain(domain)
        return domain.getState().modelState
    })
    const second = await withMockedNow(now, async () => {
        const {domain} = await loadFreshDomainModule(initialState)
        trainDomain(domain)
        return domain.getState().modelState
    })

    assert.deepEqual(first.modelArtifacts, second.modelArtifacts)
    assert.deepEqual(first.calibrationArtifacts, second.calibrationArtifacts)
})

test('exportState includes model data and synchronizes artifacts before export', async () => {
    const now = Date.parse('2026-03-09T12:00:00.000Z')
    const initialState = createBaseState({
        modelState: {
            schemaVersion: MODEL_STATE_SCHEMA_VERSION,
            modelVersion: 1,
            interactionLog: [
                createInteractionEvent({
                    type: 'click',
                    itemKey: 'item-1',
                    recordedAt: now,
                }),
            ],
            modelArtifacts: {},
            calibrationArtifacts: {},
        },
    })

    const {domain} = await withMockedNow(now, async () => {
        const loaded = await loadFreshDomainModule(initialState)
        trainDomain(loaded.domain)
        return loaded
    })

    const exported = domain.exportState()

    assert.equal(Array.isArray(exported.modelState.interactionLog), true)
    assert.equal(exported.modelState.interactionLog.length, 1)
    assert.equal(exported.modelState.modelArtifacts.totalLabeledSamples, 1)
    assert.deepEqual(exported.clickedItemKeys, ['item-1'])
    assert.deepEqual(exported.dismissedItemKeys, [])
})

test('importState and exportState preserve folder and settings contract', async () => {
    const {domain, controller, stored} = await loadFreshDomainModule()

    const importResult = await controller.importBackup(
        JSON.stringify({
            version: 1,
            folders: [
                {
                    id: 'folder-1',
                    name: 'News',
                    feeds: [
                        {
                            id: 'feed-1',
                            name: 'Example',
                            url: 'example.com/rss',
                            isFavorite: true,
                        },
                    ],
                },
            ],
            settings: {
                autoMarkReadOnScroll: true,
                autoRefreshFeeds: true,
                showRecommendedColumn: true,
                blockedTitlePhrases: [' Реклама ', 'C++'],
            },
        }),
    )

    assert.equal(importResult.ok, true)

    const exported = domain.exportState()
    assert.equal(exported.folders.length, 1)
    assert.equal(exported.folders[0].feeds.length, 1)
    assert.equal(exported.folders[0].feeds[0].url, 'https://example.com/rss')
    assert.equal(exported.folders[0].feeds[0].isFavorite, true)
    assert.equal(exported.settings.autoMarkReadOnScroll, true)
    assert.equal(exported.settings.autoRefreshFeeds, true)
    assert.equal(exported.settings.showRecommendedColumn, true)
    assert.deepEqual(exported.settings.blockedTitlePhrases, ['Реклама', 'C++'])

    const {domain: reloaded} = await loadFreshDomainModule(await stored())
    assert.deepEqual(reloaded.getState().folders, exported.folders)
    const settings = reloaded.getState().settings
    // Phrases are keyed by digest in IndexedDB. Unlike columns, they have no position.
    assert.deepEqual(
        {
            ...settings,
            blockedTitlePhrases: new Set(settings.blockedTitlePhrases),
        },
        {
            ...exported.settings,
            blockedTitlePhrases: new Set(exported.settings.blockedTitlePhrases),
        },
    )
})

test('failed import keeps live state, history and saved data', async (t) => {
    mockFeedResponse(t)
    const {domain, controller, stored, database} = await loadFreshDomainModule()
    await controller.createFolder('Existing')
    const folderId = domain.getState().folders[0].id
    await controller.addFeed({
        folderId,
        name: 'RSS',
        url: 'https://example.com/rss',
    })
    await controller.read(['https://example.com/read'])
    const state = domain.getState()
    const before = structuredClone(state)
    const beforeImport = await stored()
    const reconcile = database.reconcile
    database.reconcile = async () => {
        throw new DOMException('Full', 'QuotaExceededError')
    }
    const result = await controller.importBackup(
        JSON.stringify({folders: [{id: 'new', name: 'Imported', feeds: []}]}),
    )
    assert.equal(result.ok, false)
    assert.equal(domain.getState(), state)
    assert.deepEqual(state, before)
    assert.equal(domain.isItemVisited('https://example.com/read'), true)
    assert.deepEqual(await stored(), beforeImport)

    // The same file can be retried once storage becomes writable.
    database.reconcile = reconcile
    assert.equal((await controller.importBackup('{"folders":[]}')).ok, true)
    assert.deepEqual(domain.getState().folders, [])
})

test('publication filter matches literal title substrings without case and restores cached items when cleared', async (t) => {
    const titles = [
        'РЕКЛАМА сервиса',
        'Новый рекламодатель',
        'Большое СПЕЦИАЛЬНОЕ ПРЕДЛОЖЕНИЕ сегодня',
        'Новая версия C++',
        'Новая версия C',
        'Обновление [beta] API',
        'Обновление beta API',
        'Символы .* в заголовке',
        'Обычная публикация',
    ]
    const fetchMock = mockFeedResponse(t, {
        doc: createFeedDocument({titles}),
    })
    const {domain, controller, stored} = await loadFreshDomainModule()
    await controller.createFolder('News')
    const folder = domain.getState().folders[0]
    await controller.addFeed({
        folderId: folder.id,
        name: 'Рекламная лента',
        url: 'https://example.com/rss',
    })
    await domain.refreshAll()
    const getTitles = () =>
        domain
            .getFolderItems(domain.getState().folders[0])
            .map((item) => item.title)
    assert.deepEqual(getTitles(), titles)

    await controller.filter([
        ' реклам ',
        'РЕКЛАМ',
        '',
        'специальное предложение',
        'c++',
        '[beta]',
        '.*',
    ])
    assert.deepEqual(getTitles(), [
        'Новая версия C',
        'Обновление beta API',
        'Обычная публикация',
    ])
    const savedState = await stored()
    assert.deepEqual(
        new Set(savedState.settings.blockedTitlePhrases),
        new Set(['реклам', 'специальное предложение', 'c++', '[beta]', '.*']),
    )
    assert.deepEqual(
        new Set(domain.exportState().settings.blockedTitlePhrases),
        new Set(savedState.settings.blockedTitlePhrases),
    )
    assert.deepEqual(domain.getState().visitedItemKeys, [])
    assert.deepEqual(domain.getState().modelState.interactionLog, [])

    await controller.filter([])
    assert.deepEqual(getTitles(), titles)
    assert.equal(fetchMock.mock.callCount(), 2)
    assert.deepEqual((await stored()).settings.blockedTitlePhrases, [])

    const {domain: reloadedDomain} = await loadFreshDomainModule(savedState)
    assert.deepEqual(
        reloadedDomain.getState().settings.blockedTitlePhrases,
        savedState.settings.blockedTitlePhrases,
    )
})

test('setAutoRefreshFeeds persists auto refresh preference', async () => {
    const {domain, controller, stored} = await loadFreshDomainModule()

    await controller.setting('autoRefreshFeeds', true)

    assert.equal(domain.getState().settings.autoRefreshFeeds, true)
    assert.equal((await stored()).settings.autoRefreshFeeds, true)
})

test('setShowRecommendedColumn persists recommended column preference', async () => {
    const {domain, controller, stored} = await loadFreshDomainModule()

    await controller.setting('showRecommendedColumn', true)

    assert.equal(domain.getState().settings.showRecommendedColumn, true)
    assert.equal((await stored()).settings.showRecommendedColumn, true)
})

test('resetState restores defaults from storage', async () => {
    const {domain, controller} = await loadFreshDomainModule()

    await controller.createFolder('Temporary')
    await controller.filter(['temporary'])
    await controller.open({
        itemKey: 'temporary-item',
        feedId: 'feed-1',
        source: 'Temporary',
        title: 'Temporary item',
        link: 'https://example.com/temp',
    })
    assert.equal(domain.getState().folders.length, 1)
    assert.equal(domain.getState().clickedItemKeys.length, 1)

    await controller.reset()
    assert.deepEqual(domain.getState().folders, [])
    assert.deepEqual(domain.getState().visitedItemKeys, [])
    assert.deepEqual(domain.getState().clickedItemKeys, [])
    assert.deepEqual(domain.getState().modelState.interactionLog, [])
    assert.deepEqual(domain.getState().settings.blockedTitlePhrases, [])
})

test('unchanged long feeds and failures preserve the last discovery across cache restoration', async () => {
    const url = 'https://example.com/feed'
    const folder = {
        id: 'f',
        name: 'News',
        feeds: [{id: 'rss', name: 'My feed', url}],
    }
    const {domain} = await loadFreshDomainModule(
        createBaseState({folders: [folder]}),
    )
    const items = Array.from({length: 105}, (_, i) => ({
        id: String(i),
        title: 'Story ' + i,
        date: new Date(10000 - i),
        link: url + '/' + i,
    }))
    domain.restoreFeeds([
        {
            url,
            items: items.slice(0, 100),
            checkedAt: 10000,
            attemptedAt: 10000,
            newAt: 10000,
            error: '',
        },
    ])
    await domain.refreshAll({url, prepared: items, now: () => 20000})
    assert.equal(domain.getFeedSnapshot(url).checkedAt, 20000)
    assert.equal(domain.getFeedSnapshot(url).newAt, 10000)
    const original = globalThis.fetch
    try {
        globalThis.fetch = async () => new Response('', {status: 503})
        await domain.refreshAll({url, now: () => 30000})
        assert.match(domain.getFeedSnapshot(url).error, /503/)
        assert.equal(domain.getFeedSnapshot(url).attemptedAt, 30000)
        assert.equal(domain.getFeedSnapshot(url).checkedAt, 20000)
        assert.equal(
            domain.getState().lastUpdated,
            new Date(20000).toISOString(),
        )
        assert.equal(domain.getFolderItems(folder).length, 105)
    } finally {
        globalThis.fetch = original
    }
})

test('interest scores are reused until the article, age bucket or model changes', async () => {
    const {domain} = await loadFreshDomainModule()
    const state = domain.getState().modelState
    state.publishedModelArtifacts = {
        totalLabeledSamples: 42,
        bias: 0.35,
        weights: {},
    }
    state.publishedCalibrationArtifacts = {
        ready: true,
        slope: 1,
        intercept: 0,
        metrics: {ece: 0.04},
    }
    const now = Date.parse('2026-12-28T12:00:00Z')
    const item = {
        title: 'Дизайн',
        link: 'https://example.org/design',
        date: new Date(now),
    }
    const score = (time) => domain.getFeedItemUsefulness(item, {now: time})
    const first = score(now)
    assert.equal(score(now + 1000), first)
    const older = score(now + 6 * 3600000)
    assert.notEqual(older, first)
    item.title = 'Новости дизайна'
    const edited = score(now + 6 * 3600000)
    assert.notEqual(edited, older)
    state.publishedModelArtifacts = {...state.publishedModelArtifacts, bias: -1}
    assert.notEqual(score(now + 6 * 3600000).score, edited.score)
})
