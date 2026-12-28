import test from 'node:test'
import assert from 'node:assert/strict'
import {IDBFactory, IDBKeyRange} from 'fake-indexeddb'
import {createLocalDatabase} from '../../src/app/local-database.ts'
import {newProfile} from '../../src/app/sync-types.ts'
import {feedCache} from '../../src/feeds/cache.ts'
import {createFeedQueue} from '../../src/feeds/queue.ts'
globalThis.IDBKeyRange = IDBKeyRange

const now = Date.parse('2026-12-28T10:00:00Z')
const url = 'https://test.example/feed'
const urls = new Set([url])
function snapshot(overrides = {}) {
    return {
        url,
        attemptedAt: now,
        checkedAt: now,
        newAt: now,
        error: '',
        items: [
            {
                id: 'a',
                title: 'One',
                date: new Date(now),
                link: 'https://test.example/1',
                source: 'RSS',
            },
        ],
        ...overrides,
    }
}
async function setup(t) {
    const database = createLocalDatabase({factory: new IDBFactory()})
    t.after(() => database.close())
    const profile = newProfile()
    await database.initialize(profile, [])
    return {database, profile, cache: feedCache(database, profile)}
}

test('feed snapshots stay local, are scoped to one profile and expire from the last success', async (t) => {
    const {database, profile, cache} = await setup(t)
    await cache.save(snapshot(), now)
    const other = {...profile, key: 'another'}
    await database.initialize(other, [])
    assert.deepEqual(await feedCache(database, other).load(urls, now), [])
    const loaded = await database.load(profile.key)
    assert.deepEqual(loaded.outbox, [])
    assert.deepEqual(loaded.records, [])
    const afterError = snapshot({attemptedAt: now + 60000, error: 'timeout'})
    await cache.save(afterError, now + 60000)
    await cache.save(snapshot(), now + 60001)
    assert.deepEqual(await cache.load(urls, now + 60002), [afterError])
    assert.deepEqual(await cache.load(urls, now + 7 * 86400000), [])
    assert.deepEqual(await cache.load(urls, now), [])
})

test('changed URLs and profile replacement cannot resurrect old responses', async (t) => {
    const {database, profile, cache} = await setup(t)
    await cache.save(snapshot(), now)
    await cache.prune(new Set(['https://new.example']), now)
    assert.deepEqual(await cache.load(urls, now), [])
    await cache.save(snapshot(), now)
    const replacement = newProfile()
    await database.reconcile(profile, replacement, [], [], [])
    const next = feedCache(database, replacement)
    assert.deepEqual(await next.load(urls, now), [])
    await cache.save(snapshot(), now)
    assert.deepEqual(await next.load(urls, now), [])
})

test('cache keeps the newest 100 posts, preserves dates and rejects invalid content', async (t) => {
    const {cache} = await setup(t)
    const items = Array.from({length: 120}, (_, i) => ({
        ...snapshot().items[0],
        id: String(i),
        date: new Date(now + i),
    }))
    await cache.save(snapshot({items}), now)
    const [entry] = await cache.load(urls, now)
    assert.equal(entry.items.length, 100)
    assert.deepEqual(entry.items[0].date, new Date(now + 119))
    assert.equal(entry.items.at(-1).id, '20')
    await cache.save(
        snapshot({items: [{...items[0], link: 'javascript:void(0)'}]}),
        now,
    )
    assert.deepEqual(await cache.load(urls, now), [])
})

test('queue shares URLs, limits parallelism and accepts new work during a refresh', async () => {
    const active = new Map()
    const started = []
    const queue = createFeedQueue(
        (url, signal) =>
            new Promise((resolve) => {
                started.push(url)
                active.set(url, {signal, resolve})
            }),
        () => {},
        2,
    )
    const first = queue.add(['slow', 'fast', 'waiting', 'fast'])
    assert.deepEqual(started, ['slow', 'fast'])
    assert.equal(queue.add(['fast', 'extra']), first)
    active.get('fast').resolve()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(started, ['slow', 'fast', 'waiting'])
    queue.retain(new Set(['waiting', 'extra']))
    assert.equal(active.get('slow').signal.aborted, true)
    assert.equal(active.get('waiting').signal.aborted, false)
    assert.equal(queue.pending('extra'), true)
    for (const job of active.values()) job.resolve()
    await first
    assert.equal(queue.pending('extra'), false)
})

test('a failed attempt in a stale tab keeps the newest body, schedule and expiry in either write order', async (t) => {
    const {cache, database, profile} = await setup(t)
    const other = feedCache(database, profile)
    const fresh = snapshot({
        attemptedAt: now + 100,
        checkedAt: now + 110,
        newAt: now + 110,
        intervalMinutes: 30,
        items: [{...snapshot().items[0], id: 'new'}],
    })
    const failed = snapshot({
        attemptedAt: now + 200,
        error: 'HTTP 503',
        failures: 1,
    })
    for (const [a, b] of [
        [fresh, failed],
        [failed, fresh],
    ]) {
        await cache.save(snapshot(), now)
        await cache.save(a, now + 300)
        await other.save(b, now + 301)
        const expected = {
            ...fresh,
            attemptedAt: failed.attemptedAt,
            error: failed.error,
            failures: 1,
        }
        assert.deepEqual(await cache.load(urls, now + 7 * 86400000 + 109), [
            expected,
        ])
        assert.deepEqual(await cache.load(urls, now + 7 * 86400000 + 110), [])
    }
})
