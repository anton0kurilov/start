import test from 'node:test'
import assert from 'node:assert/strict'
import {IDBFactory, IDBKeyRange} from 'fake-indexeddb'
import {newProfile} from '../../src/app/sync-types.ts'
import {createLocalDatabase} from '../../src/app/local-database.ts'
import {createTrial, encoderId} from '../../src/learning/semantic-check.ts'
import {
    loadTrial,
    claimTrial,
    clearTrial,
} from '../../src/learning/semantic-trial.ts'

globalThis.IDBKeyRange = IDBKeyRange

test('two tabs share the winning pair, stale completions cannot replace or delete a new generation', async (t) => {
    const factory = new IDBFactory()
    const a = createLocalDatabase({factory}),
        b = createLocalDatabase({factory})
    t.after(() => {
        a.close()
        b.close()
    })
    const profile = {...newProfile(), semanticEnabled: true}
    await a.initialize(profile, [])
    const fit = (start) =>
        createTrial({a1: {bias: 1}, b: {bias: start}}, start, 0, encoderId)
    const [first, second] = await Promise.all([
        claimTrial(a, profile, fit(1), undefined, 100),
        claimTrial(b, profile, fit(2), undefined, 100),
    ])
    assert.equal(first.id, second.id)
    assert.deepEqual(await loadTrial(b, profile, 100), first)
    const third = await claimTrial(b, profile, fit(3), first.id, 100)
    assert.equal(third.id, fit(3).id)
    assert.equal(
        (await claimTrial(a, profile, fit(4), first.id, 100)).id,
        third.id,
    )
    const replacement = {...newProfile(), semanticEnabled: true}
    await a.reconcile(profile, replacement, [], [], [])
    assert.equal(await loadTrial(b, replacement, 100), undefined)
    await claimTrial(b, replacement, fit(5), undefined, 100)
    await clearTrial(a, profile)
    await assert.rejects(claimTrial(a, profile, fit(6), undefined, 100))
    assert.equal((await loadTrial(a, replacement, 100)).id, fit(5).id)
    const disabled = {
        ...replacement,
        semanticEnabled: false,
        version: replacement.version + 1,
    }
    await a.commit(replacement, disabled, [])
    await clearTrial(a, disabled)
    await assert.rejects(claimTrial(b, replacement, fit(7), undefined, 100))
    assert.equal(await loadTrial(a, disabled, 100), undefined)
})

test('only one first decision is recorded even when another tab has a different history', async (t) => {
    const db = createLocalDatabase({factory: new IDBFactory()})
    t.after(() => db.close())
    const profile = {...newProfile(), semanticEnabled: true}
    await db.initialize(profile, [])
    const trial = createTrial({a1: {bias: 1}, b: {bias: 0}}, 1, 0, encoderId)
    const now = 21 * 86400000
    await claimTrial(db, profile, trial, undefined, now)
    const initial = {
        through: 15 * 86400000,
        coverage: 0.5,
        count: 800,
        passed: false,
    }
    await claimTrial(db, profile, {...trial, initial}, trial.id, now)
    const later = await claimTrial(
        db,
        profile,
        {...trial, initial: {...initial, coverage: 1, passed: true}},
        trial.id,
        now,
    )
    assert.deepEqual(later.initial, initial)
    assert.deepEqual((await loadTrial(db, profile, now)).initial, initial)
})
