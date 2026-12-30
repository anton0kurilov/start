import test from 'node:test'
import assert from 'node:assert/strict'
import {IDBFactory, IDBKeyRange} from 'fake-indexeddb'
import {createLocalDatabase} from '../../src/app/local-database.ts'
import {createRepository} from '../../src/app/repository.ts'
import {command} from '../../src/app/commands.ts'
import {createPredictions} from '../../src/app/predictions.ts'
import {CLICK_WINDOW_MS} from '../../src/scripts/click-observations.js'

globalThis.IDBKeyRange = IDBKeyRange

async function setup(t) {
    const database = createLocalDatabase({factory: new IDBFactory()})
    const repository = await createRepository(database)
    let now = 1000
    const statuses = []
    const service = createPredictions({
        repository,
        now: () => now,
        onStatus: (status) => statuses.push(status),
    })
    t.after(() => {
        service.dispose()
        repository.close()
        database.close()
    })
    function signal(itemKey, signal) {
        const {learnerId, deviceId, generation} = repository.profile
        return command('item.signal', {
            signal,
            itemKey,
            recordedAt: now,
            snapshot: {title: itemKey},
            profileId: learnerId,
            deviceId,
            generation,
            expected: '0',
        })
    }
    return {
        database,
        repository,
        service,
        signal,
        statuses,
        advance(ms) {
            now += ms
        },
    }
}

test('deadlines commit once through the profile transaction and survive reopening', async (t) => {
    const {database, repository, service, signal, advance} = await setup(t)
    await repository.dispatch([
        signal('a', 'exposure'),
        signal('b', 'exposure'),
    ])
    service.start()
    advance(CLICK_WINDOW_MS - 1)
    await repository.dispatch([signal('a', 'click'), signal('a', 'dismiss')])
    assert.deepEqual(
        (await service.observations()).map((r) => r.outcome),
        [null, null],
    )
    const version = repository.profile.version
    advance(1)
    service.tick()
    service.tick()
    await repository.flush()
    assert.equal(repository.profile.version, version + 1)
    const reopened = await createRepository(database)
    t.after(() => reopened.close())
    const rows = reopened
        .observations()
        .sort((a, b) => a.itemKey.localeCompare(b.itemKey))
    assert.deepEqual(
        rows.map((r) => r.outcome),
        [1, 0],
    )
    assert.ok(rows[0].clickAt && rows[0].dismissAt)
    advance(91 * 86400000)
    assert.deepEqual(await service.observations(), [])
    assert.equal(
        (await repository.prepareTransfer()).records.filter(
            (r) => r.kind === 'observation',
        ).length,
        2,
    )
})

test('a failed background write leaves observations intact and the next tick retries', async (t) => {
    const {database, repository, service, signal, statuses, advance} =
        await setup(t)
    await repository.dispatch(signal('post', 'exposure'))
    advance(CLICK_WINDOW_MS)
    const commit = t.mock.method(database, 'commit', async () => {
        throw new Error('quota')
    })
    service.start()
    await assert.rejects(service.observations(), /unavailable/)
    assert.equal(repository.observations()[0].completedAt, null)
    commit.mock.restore()
    service.tick()
    assert.equal((await service.observations())[0].outcome, 0)
    assert.deepEqual(statuses, ['error', 'ready'])
})

test('replacement isolates imported history and pending work cannot update a new profile', async (t) => {
    const {repository, service, signal, advance} = await setup(t)
    await repository.dispatch(signal('old', 'exposure'))
    const file = await repository.prepareTransfer()
    advance(CLICK_WINDOW_MS)
    const replace = repository.replaceGuest(file)
    service.start()
    await replace
    service.start()
    assert.deepEqual(await service.observations(), [])
    assert.equal((await repository.checkTransfer(file)).matches, true)
    await repository.dispatch(signal('new', 'exposure'))
    advance(CLICK_WINDOW_MS)
    service.tick()
    service.dispose()
    await repository.flush()
    assert.deepEqual(
        repository.observations().map((row) => row.outcome),
        [null, null],
    )
    await assert.rejects(service.observations(), /unavailable/)
})
