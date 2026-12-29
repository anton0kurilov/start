import test from 'node:test'
import assert from 'node:assert/strict'
import {get} from 'svelte/store'
import * as domain from '../../src/scripts/domain.js'
import {createAppController} from '../../src/app/controller.ts'

function setup(overrides = {}) {
    const data = {
        folders: [],
        settings: {
            autoMarkReadOnScroll: false,
            autoRefreshFeeds: false,
            showRecommendedColumn: false,
            blockedTitlePhrases: [],
        },
        lastUpdated: null,
    }
    const api = {
        ...domain,
        getState: () => data,
        prepareView: () => false,
        createFolder: (name) => {
            data.folders.push({id: 'new', name, feeds: []})
        },
        ...overrides,
    }
    const controller = createAppController({api, host: null})
    return {controller, data, api}
}
test('controller publishes detached UI state through a read-only store', async () => {
    const {controller, data} = setup()
    const previous = get(controller.state)
    assert.equal(controller.state.set, undefined)
    assert.equal(await controller.createFolder(' Design '), 'new')
    assert.equal(previous.folders.length, 0)
    assert.equal(get(controller.state).folders[0].name, 'Design')
    get(controller.state).folders[0].name = 'outside'
    assert.equal(data.folders[0].name, 'Design')
    controller.dispose()
})
test('controller deduplicates refresh and restores pending state on failure', async () => {
    let resolve
    let calls = 0
    const {controller, data} = setup({
        refreshAll: () => {
            calls++
            return new Promise((r) => (resolve = r))
        },
    })
    data.folders = [
        {
            id: 'f',
            name: 'Test',
            feeds: [{id: 'rss', name: 'RSS', url: 'https://test.example/rss'}],
        },
    ]
    await controller.createFolder('Other')
    const first = controller.refresh(),
        second = controller.refresh()
    assert.equal(first, second)
    assert.equal(get(controller.state).refreshing, true)
    resolve({errorsCount: 1})
    await first
    assert.equal(calls, 1)
    assert.equal(get(controller.state).refreshing, false)
    const view = get(controller.state)
    assert.match(view.feedStatuses[0].error, /Не удалось/)
    assert.equal(view.columns[0].hasErrors, true)
    assert.equal(view.feedCacheError, '')
    controller.dispose()
})
test('controller reports import errors without replacing state', async () => {
    let calls = 0
    const {controller} = setup({
        importState: () => {
            calls++
            return {ok: true}
        },
    })
    assert.equal((await controller.importJson('{')).ok, false)
    assert.equal((await controller.importJson('{}')).ok, false)
    assert.equal(calls, 0)
    assert.equal(get(controller.state).folders.length, 0)
    controller.dispose()
})
test('storage failure reports an actionable import error and keeps refresh running', async () => {
    let resolve
    let signal
    let calls = 0
    const {controller, data} = setup({
        importState: () => ({ok: false, error: 'storage'}),
        refreshAll: (options) => {
            calls++
            signal = options.signal
            return new Promise((r) => (resolve = r))
        },
    })
    data.folders = [
        {
            id: 'existing',
            name: 'Existing',
            feeds: [{id: 'rss', name: 'RSS', url: 'https://test.example/rss'}],
        },
    ]
    await controller.createFolder('Other')
    const pending = controller.refresh()
    const before = get(controller.state)
    const result = await controller.importJson(JSON.stringify({folders: []}))
    assert.equal(result.ok, false)
    assert.match(result.error, /Не удалось сохранить данные на устройстве/)
    assert.deepEqual(get(controller.state).folders, before.folders)
    assert.equal(get(controller.state).refreshing, true)
    assert.equal(signal.aborted, false)
    assert.equal(calls, 1)
    resolve({errorsCount: 0})
    await pending
    assert.equal(get(controller.state).refreshing, false)
    controller.dispose()
})
test('selectors do not prepare or persist the model during snapshots', async () => {
    let prepared = 0
    const {controller} = setup({
        prepareView: () => {
            prepared++
            return true
        },
    })
    await controller.createFolder('One')
    assert.equal(prepared, 0)
    controller.dispose()
})
test('disposing prevents late async responses from publishing', async () => {
    let resolve
    const {controller, data} = setup({
        refreshAll: () => new Promise((r) => (resolve = r)),
    })
    data.folders = [
        {
            id: 'f',
            name: 'Test',
            feeds: [{id: 'rss', name: 'RSS', url: 'https://test.example/rss'}],
        },
    ]
    await controller.createFolder('Other')
    let emissions = 0
    const off = controller.state.subscribe(() => emissions++)
    const pending = controller.refresh()
    controller.dispose()
    const count = emissions
    resolve({errorsCount: 0})
    await pending
    assert.equal(emissions, count)
    assert.throws(() => controller.createFolder('Late'), /disposed/)
    off()
})
test('dispose aborts requests and removes lifecycle listeners', async () => {
    let signal
    const events = new EventTarget()
    events.document = new EventTarget()
    events.document.visibilityState = 'visible'
    let added = 0,
        removed = 0,
        prepared = 0
    const add = events.addEventListener.bind(events),
        remove = events.removeEventListener.bind(events)
    events.addEventListener = (...args) => {
        added++
        add(...args)
    }
    events.removeEventListener = (...args) => {
        removed++
        remove(...args)
    }
    const data = {
        folders: [
            {
                id: 'f',
                name: 'Test',
                feeds: [
                    {id: 'rss', name: 'RSS', url: 'https://test.example/rss'},
                ],
            },
        ],
        settings: {
            autoMarkReadOnScroll: false,
            autoRefreshFeeds: false,
            showRecommendedColumn: false,
            blockedTitlePhrases: [],
        },
        lastUpdated: null,
    }
    const api = {
        ...domain,
        getState: () => data,
        prepareView: () => {
            prepared++
            return false
        },
        refreshAll: ({signal: s}) => {
            signal = s
            return new Promise((resolve) =>
                s.addEventListener('abort', () => resolve({errorsCount: 0}), {
                    once: true,
                }),
            )
        },
    }
    const controller = createAppController({api, host: events})
    controller.start()
    controller.start()
    assert.equal(added, 4)
    const pending = controller.refresh()
    controller.dispose()
    controller.dispose()
    await pending
    assert.equal(removed, added)
    assert.equal(signal.aborted, true)
    assert.equal(prepared, 0)
})

test('backup exports the durable prediction archive before the background service starts', async () => {
    const rows = [
        {itemKey: 'mine', profileId: 'learner-current'},
        {itemKey: 'other-device', profileId: 'learner-other'},
    ]
    let flushed = false
    const repository = {
        profile: {learnerId: 'learner-current'},
        subscribe: () => () => {},
        flush: async () => {
            flushed = true
        },
        observations: () => {
            assert.equal(flushed, true)
            return structuredClone(rows)
        },
    }
    const api = {...domain, exportState: () => ({version: 1, folders: []})}
    const controller = createAppController({api, repository, host: null})
    const backup = await controller.exportBackup()
    assert.equal(backup.version, 2)
    assert.deepEqual(backup.predictionArchive, rows)
    assert.deepEqual(backup.predictionData.observations, [rows[0]])
    assert.equal(backup.predictionData.profileId, 'learner-current')
    assert.equal(backup.predictionData.evaluation.all.b.invalidCount, 1)
    controller.dispose()
})

test('failed background maturation does not block export of saved history', async () => {
    const {createClickObservation, CLICK_WINDOW_MS} =
        await import('../../src/scripts/click-observations.js')
    const row = createClickObservation({
        observationId: 'saved',
        profileId: 'learner',
        itemKey: 'post',
        firstShownAt: 1000,
        snapshot: {title: 'Saved article'},
    })
    const host = new EventTarget()
    host.document = Object.assign(new EventTarget(), {
        visibilityState: 'visible',
    })
    let attempts = 0
    const repository = {
        profile: {learnerId: 'learner'},
        subscribe: () => () => {},
        flush: async () => {},
        observations: () => [structuredClone(row)],
        dispatch: async () => {
            attempts++
            throw new Error('Background write failed')
        },
    }
    const {api} = setup({
        ensurePredictionGeneration: () => 'generation',
        exportState: () => ({version: 1, folders: []}),
    })
    const controller = createAppController({
        api,
        repository,
        host,
        now: () => 1000 + CLICK_WINDOW_MS,
    })
    try {
        controller.start()
        for (
            let i = 0;
            i < 20 && get(controller.state).predictionHistory !== 'error';
            i++
        )
            await new Promise((resolve) => setImmediate(resolve))
        assert.ok(attempts > 0)
        assert.equal(get(controller.state).predictionHistory, 'error')
        const backup = await controller.exportBackup()
        assert.deepEqual(backup.predictionArchive, [row])
        assert.deepEqual(backup.predictionData.observations, [row])
    } finally {
        controller.dispose()
    }
})

test('manual refresh extends a partial batch and rebuilds recommendations only once', async () => {
    const {createFeedRefresh} = await import('../../src/feeds/refresh.ts')
    const calls = [],
        finished = [],
        resolve = new Map()
    const folders = [{feeds: ['a', 'b', 'c'].map((url) => ({url}))}]
    const feeds = createFeedRefresh({
        api: {
            getState: () => ({folders, settings: {autoRefreshFeeds: true}}),
            getFeedSnapshot: () => undefined,
            refreshAll: ({url}) =>
                new Promise((done) => {
                    calls.push(url)
                    resolve.set(url, () => done({errorsCount: 0}))
                }),
        },
        isOnline: () => true,
        visible: () => true,
        now: Date.now,
        publish() {},
        finished: (full) => finished.push(full),
    })
    const pending = feeds.automatic(new Set(['a', 'b']))
    resolve.get('a')()
    await new Promise((done) => setImmediate(done))
    assert.equal(feeds.refresh(), pending)
    assert.equal(feeds.refresh(), pending)
    assert.deepEqual(calls, ['a', 'b', 'c'])
    resolve.get('b')()
    resolve.get('c')()
    await pending
    assert.deepEqual(finished, [true])
})

test('marking a large group uses one transaction and unique keys within the protocol limit', async () => {
    let calls = 0
    const app = createAppController({
        host: null,
        repository: {
            subscribe: () => () => {},
            readVersion: () => 'v1',
            async dispatch(commands) {
                calls++
                assert.deepEqual(
                    commands.map((c) => c.payload.items.length),
                    [200, 200, 1],
                )
                for (const cmd of commands) {
                    assert.equal(cmd.type, 'read.set')
                    assert.equal(cmd.payload.origin, 'manual')
                    assert.equal(cmd.payload.value, false)
                }
            },
        },
    })
    await app.read(
        [...Array.from({length: 401}, (_, i) => String(i)), '0'],
        false,
    )
    assert.equal(calls, 1)
    assert.equal(get(app.state).persistenceError, '')
    app.dispose()
})
