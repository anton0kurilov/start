import test from 'node:test'
import assert from 'node:assert/strict'
import {IDBFactory, IDBKeyRange, IDBObjectStore} from 'fake-indexeddb'
import {createLocalDatabase} from '../../src/app/local-database.ts'
import {createRepository} from '../../src/app/repository.ts'
import {createAppController} from '../../src/app/controller.ts'
import {command} from '../../src/app/commands.ts'
import {digest} from '../../src/app/item-identity.ts'
import {newProfile} from '../../src/app/sync-types.ts'
import {currentReactions} from '../../src/recommendations/selection.ts'
import {createClickObservation} from '../../src/scripts/click-observations.js'

globalThis.IDBKeyRange = IDBKeyRange

async function setup(t, profile = newProfile(), records = []) {
    const db = createLocalDatabase({factory: new IDBFactory()})
    await db.initialize(profile, records)
    const repo = await createRepository(db, profile.key)
    t.after(() => {
        repo.close()
        db.close()
    })
    return {db, repo}
}

const post = 'https://news.example/1?utm_source=first'
const snapshot = {
    title: 'Наука',
    description: 'Полный текст аннотации',
    link: post,
    source: 'Лента',
    feedId: 'rss',
    publishedAt: '2026-01-01T10:00:00.000Z',
}
function history() {
    const keys = Array.from(
        {length: 4001},
        (_, i) => 'https://old.example/' + i,
    )
    const event = (type, itemKey, recordedAt, snapshot) => ({
        type,
        itemKey,
        recordedAt,
        snapshot,
    })
    return {
        version: 2,
        folders: [
            {
                id: 'z',
                name: 'Первая',
                feeds: [
                    {
                        id: 'rss',
                        name: 'Лента',
                        url: 'https://news.example/rss',
                        isFavorite: true,
                    },
                ],
            },
            {id: 'a', name: 'Вторая', feeds: []},
        ],
        settings: {
            showRecommendedColumn: true,
            autoRefreshFeeds: true,
            refreshInterval: 'adaptive',
            blockedTitlePhrases: ['Стоп'],
            semanticEnabled: true,
        },
        visitedItemKeys: keys,
        clickedItemKeys: keys,
        modelState: {
            schemaVersion: 1,
            interactionLog: [
                event('like', post, 1, snapshot),
                event('seen', 'other', 2, {
                    ...snapshot,
                    seenMembers: [digest('other')],
                }),
                ...Array.from({length: 6001}, (_, i) =>
                    event('impression', 'view' + i, i + 3, {title: 'Статья'}),
                ),
                event('topic', 'newest', 20000, snapshot),
            ],
        },
        predictionArchive: ['first', 'second'].map((profileId) =>
            createClickObservation({
                observationId: profileId + '-one',
                profileId,
                itemKey: post,
                firstShownAt: 1,
                snapshot,
                context: {column: 'folder', position: 1},
                predictions: {a1: null, b: 0.3},
                versions: {interest: 3},
            }),
        ),
    }
}

test('long histories survive v2 import, full export, verified replacement, reopening and undo', async (t) => {
    const {repo} = await setup(t)
    const original = history()
    await repo.replaceGuest(original)
    await repo.dispatch([
        command('read.set', {
            origin: 'manual',
            items: [{key: 'unread'}],
            value: false,
        }),
        command('phrase.set', {phrase: 'Отключена', enabled: false}),
    ])
    const file = JSON.parse(JSON.stringify(await repo.prepareTransfer()))
    const report = await repo.checkTransfer(file)
    assert.equal(report.matches, true)
    assert.deepEqual(report.counts, {
        folders: 2,
        subscriptions: 1,
        read: 4001,
        clicks: 4001,
        reactions: 3,
        events: 6004,
        observations: 2,
    })
    assert.equal(
        file.records.find((row) => row.data.type === 'like').data.snapshot
            .description,
        snapshot.description,
    )
    assert.ok(file.records.find((row) => row.data.itemKey === 'view0'))
    assert.ok(
        file.records.some(
            (row) => row.kind === 'read' && row.data.value === false,
        ),
    )
    assert.ok(
        file.records.some(
            (row) => row.kind === 'phrase' && row.data.enabled === false,
        ),
    )
    const {db, repo: target} = await setup(t)
    await target.dispatch(
        command('folder.create', {id: 'before', name: 'До импорта'}),
    )
    const rollback = await target.prepareTransfer()
    assert.equal((await target.checkTransfer(file)).matches, false)
    await target.replaceGuest(file)
    const reopened = await createRepository(db)
    t.after(() => reopened.close())
    assert.equal((await reopened.checkTransfer(file)).matches, true)
    assert.deepEqual((await reopened.prepareTransfer()).records, file.records)
    const state = reopened.state
    assert.deepEqual(state.folders, original.folders)
    assert.equal(state.settings.refreshInterval, 'adaptive')
    assert.equal(state.settings.semanticEnabled, true)
    assert.deepEqual(state.settings.blockedTitlePhrases, ['Стоп'])
    assert.deepEqual(
        new Set(state.visitedItemKeys),
        new Set(original.visitedItemKeys),
    )
    assert.deepEqual(
        new Set(state.clickedItemKeys),
        new Set(original.clickedItemKeys),
    )
    assert.equal(currentReactions(state).get(post), 'like')
    assert.equal(currentReactions(state).get('other'), 'seen')
    assert.deepEqual(
        state.modelState.interactionLog.find((row) => row.type === 'seen')
            .snapshot.seenMembers,
        [digest('other')],
    )
    assert.deepEqual(reopened.observations(), original.predictionArchive)
    assert.equal(reopened.observations(reopened.profile.learnerId).length, 0)
    await reopened.dispatch(
        command('item.signal', {
            itemKey: post,
            signal: 'clear',
            expectedReaction: 'like',
            recordedAt: 21000,
            snapshot,
        }),
    )
    assert.equal(currentReactions(reopened.state).has(post), false)
    assert.equal((await reopened.checkTransfer(file)).matches, false)
    await reopened.replaceGuest(rollback)
    assert.equal((await reopened.checkTransfer(rollback)).matches, true)
})

test('synced snapshot isolates scopes, ignores tombstones and never transfers credentials or commands', async (t) => {
    const profile = {
        ...newProfile('user:secret', 'secret'),
        epoch: '1',
        learningEpoch: 'test',
    }
    const {repo, db} = await setup(t, profile)
    await db.setMetadata('auth:start:auth', 'session-token')
    await db.setMetadata(
        ['rss', profile.key, 'https://rss.example/'],
        'cached-news',
    )
    await db.initialize(newProfile(), [
        {
            kind: 'folder',
            id: 'guest',
            data: {name: 'unrelated', position: 0},
            revision: '0',
            deleted: false,
        },
    ])
    const signal = (value) =>
        command('item.signal', {
            itemKey: post,
            signal: value,
            recordedAt: 1000,
            snapshot,
            expected: '0',
            profileId: profile.learnerId,
            deviceId: profile.deviceId,
            generation: profile.generation,
        })
    const write = repo.dispatch([
        signal('click'),
        signal('dismiss'),
        signal('like'),
    ])
    const file = await repo.prepareTransfer()
    await write
    assert.equal(file.source, 'synced')
    assert.equal(file.pending, 3)
    const before = await db.load(profile.key)
    const json = JSON.stringify(file)
    for (const excluded of [
        'secret',
        'session-token',
        'cached-news',
        'unrelated',
        'ownerDeviceId',
        profile.generation,
        profile.deviceId,
        'item.signal',
        'account_epoch',
    ])
        assert.ok(!json.includes(excluded))
    assert.equal(
        file.records.some((row) => row.data.type === 'dismiss'),
        false,
    )
    assert.equal((await repo.checkTransfer(file)).matches, true)
    await assert.rejects(repo.replaceGuest(file), /локальном/)
    assert.deepEqual(await db.load(profile.key), before)
    const {repo: guest} = await setup(t)
    await guest.replaceGuest(JSON.parse(json))
    assert.deepEqual(guest.pending, [])
    assert.equal(guest.profile.userId, null)
    assert.equal(
        guest.entities.find((row) => row.kind === 'observation').data
            .ownerDeviceId,
        null,
    )
    assert.deepEqual(guest.state.clickedItemKeys, [post])
    assert.equal(currentReactions(guest.state).get(post), 'like')
    await guest.replaceGuest(file)
    assert.deepEqual((await guest.prepareTransfer()).records, file.records)
})

test('an invalid or altered file never replaces a profile, even with a recomputed checksum', async (t) => {
    const {repo, db} = await setup(t)
    await repo.dispatch(command('folder.create', {id: 'one', name: 'Прежняя'}))
    const before = await db.load('guest')
    const file = await repo.prepareTransfer()
    const damaged = structuredClone(file)
    damaged.records[0].data.name = 'Другая'
    await assert.rejects(repo.replaceGuest(damaged))
    const resign = (payload) => ({
        ...payload,
        checksum: digest(JSON.stringify(payload)),
    })
    const {checksum, ...payload} = file
    for (const bad of [
        {...payload, version: 4},
        {...payload, records: [...file.records, ...file.records]},
        {
            ...payload,
            records: [
                {kind: 'preference', id: '__proto__', data: {value: true}},
            ],
        },
        {
            ...payload,
            records: [
                {
                    kind: 'subscription',
                    id: 'rss',
                    data: {
                        url: 'https://rss.example/',
                        name: 'Лента',
                        position: 0,
                        isFavorite: false,
                        folderId: 'missing',
                    },
                },
            ],
        },
        {
            ...payload,
            records: [
                {kind: 'observation', id: 'invalid', data: {observation: {}}},
            ],
        },
    ])
        await assert.rejects(repo.replaceGuest(resign(bad)))
    assert.deepEqual(await db.load('guest'), before)
})

test('a partially decoded legacy file cannot replace the profile', async (t) => {
    const {repo, db} = await setup(t)
    await repo.dispatch(command('folder.create', {id: 'one', name: 'Первая'}))
    const before = await db.load('guest')
    const [row] = history().predictionArchive
    for (const bad of [
        {folders: [{}]},
        {folders: [{name: 'Лента', feeds: [{}]}]},
        {visitedItemKeys: ['']},
        {modelState: {schemaVersion: 999, interactionLog: [{}]}},
        {predictionArchive: [row, row]},
        {
            predictionArchive: [],
            predictionData: {
                schemaVersion: 1,
                profileId: row.profileId,
                observations: [row],
            },
        },
    ])
        await assert.rejects(
            repo.replaceGuest({version: 2, folders: [], ...bad}),
        )
    assert.deepEqual(await db.load('guest'), before)
})

test('import cannot undo changes made while reading a file', async (t) => {
    const {repo, db} = await setup(t)
    const controller = createAppController({repository: repo, host: null})
    t.after(() => controller.dispose())
    const file = await repo.prepareTransfer()
    const result = await controller.importBackup({
        async text() {
            await repo.dispatch(
                command('folder.create', {id: 'one', name: 'Новая'}),
            )
            return JSON.stringify(file)
        },
    })
    assert.equal(result.ok, false)
    assert.match(result.error, /изменился/)
    assert.equal((await db.load('guest')).records[0].data.name, 'Новая')
})

test('a read-back mismatch aborts the import and restores the previous records and profile', async (t) => {
    const {repo, db} = await setup(t)
    await repo.dispatch(command('folder.create', {id: 'one', name: 'Первая'}))
    const file = await repo.prepareTransfer()
    await repo.dispatch(command('folder.create', {id: 'two', name: 'Вторая'}))
    const before = await db.load('guest')
    const put = IDBObjectStore.prototype.put
    t.mock.method(IDBObjectStore.prototype, 'put', function (value, ...args) {
        if (this.name === 'records' && value.id === 'one')
            return put.call(
                this,
                {...value, data: {...value.data, name: 'Потеря'}},
                ...args,
            )
        return put.call(this, value, ...args)
    })
    await assert.rejects(repo.replaceGuest(file), /verification failed/)
    assert.deepEqual(await db.load('guest'), before)
    assert.equal(repo.state.folders.length, 2)
})

test('verification detects changes in a different tab even with unchanged counts', async (t) => {
    const {repo, db} = await setup(t)
    await repo.dispatch(command('folder.create', {id: 'one', name: 'Старое'}))
    const file = await repo.prepareTransfer()
    const confirmedVersion = repo.profile.version
    const other = await createRepository(db)
    t.after(() => other.close())
    await other.dispatch(command('folder.patch', {id: 'one', name: 'Новое'}))
    const report = await repo.checkTransfer(file)
    assert.equal(report.counts.folders, 1)
    assert.equal(report.matches, false)
    await assert.rejects(repo.replaceGuest(file, confirmedVersion), /изменился/)
    assert.equal((await repo.prepareTransfer()).records[0].data.name, 'Новое')
})
