import test from 'node:test'
import assert from 'node:assert/strict'
import {train} from '../../src/learning/train.ts'
import {createLearning} from '../../src/learning/coordinator.ts'
import {
    createDefaultModelState,
    rebuildModelState,
} from '../../src/scripts/model-state.js'
import {CLICK_WINDOW_MS} from '../../src/scripts/click-observations.js'
import {loadModel, saveModel} from '../../src/learning/cache.ts'
import {createLocalDatabase} from '../../src/app/local-database.ts'
import {newProfile} from '../../src/app/sync-types.ts'
import {IDBFactory, IDBKeyRange} from 'fake-indexeddb'
globalThis.IDBKeyRange = IDBKeyRange

const now = Date.parse('2026-12-28T12:00:00Z')
function event(type, key = 'news', recordedAt = now) {
    return {
        type,
        itemKey: key,
        recordedAt,
        snapshot: {
            title: 'Новости проекта',
            source: 'RSS',
            feedId: 'feed',
            link: 'https://site.example/' + key,
        },
    }
}
function model(...interactionLog) {
    return {...createDefaultModelState(), interactionLog}
}
function fit(events, time = now) {
    return train({id: 1, generation: 'a', model: model(...events), now: time})
}

test('interest labels mature at 24 hours, respect neutral feedback and count like with click once', () => {
    const impression = event('impression')
    const due = now + CLICK_WINDOW_MS
    assert.equal(fit([impression]).nextAt, due)
    assert.equal(
        fit([impression], due - 1).artifacts.modelArtifacts.totalLabeledSamples,
        0,
    )
    assert.equal(
        fit([impression], due).artifacts.modelArtifacts.weakNegativeSamples,
        1,
    )
    assert.equal(fit([impression], due).nextAt, Infinity)
    for (const type of ['seen', 'source', 'item', 'topic']) {
        const result = fit([impression, event(type)], due)
        assert.equal(result.artifacts.modelArtifacts.totalLabeledSamples, 0)
        assert.equal(result.nextAt, Infinity)
    }
    const like = event('like')
    const click = event('click')
    const negative = event('dismiss', 'other')
    const positive = fit([like, negative]).artifacts.modelArtifacts
    assert.equal(positive.positiveSamples, 1)
    assert.equal(positive.explicitNegativeSamples, 1)
    assert.ok(
        positive.baselineCtr >
            fit([click, negative]).artifacts.modelArtifacts.baselineCtr,
    )
    assert.deepEqual(
        fit([like, click, negative]).artifacts.modelArtifacts,
        positive,
    )
    assert.equal(
        fit([like, click, negative]).artifacts.interactionLog,
        undefined,
    )
})

test('worker fit agrees with the standalone ranker and never mutates input', () => {
    const data = Array.from({length: 150}, (_, i) =>
        event(i % 3 ? 'click' : 'dismiss', String(i), now - i * 1000),
    )
    const original = model(...data)
    const result = train({id: 1, generation: 'g', model: original, now})
    assert.equal(original.modelArtifacts.totalLabeledSamples, 0)
    const expected = rebuildModelState(structuredClone(original), now)
    delete expected.interactionLog
    assert.deepEqual(result.artifacts, expected)
})

function harness(t) {
    t.mock.timers.enable({apis: ['setTimeout']})
    const state = {predictionGeneration: 'a', modelState: model(event('click'))}
    let timestamp = now
    const jobs = []
    const results = []
    const errors = []
    const learning = createLearning({
        state: () => state,
        now: () => timestamp,
        publish(result) {
            results.push(result)
            Object.assign(state.modelState, result.artifacts)
        },
        failed: () => errors.push(true),
        createWorker: () => ({
            terminate() {
                this.closed = true
            },
            postMessage(data) {
                jobs.push({
                    worker: this,
                    finish: () => this.onmessage({data: train(data)}),
                })
            },
        }),
    })
    t.after(() => learning.dispose())
    return {
        state,
        learning,
        jobs,
        results,
        errors,
        setTime(time) {
            timestamp = time
        },
    }
}

test('bursts collapse into the latest fit and stale workers cannot publish into a replaced profile', (t) => {
    const {state, learning, jobs, results} = harness(t)
    learning.prepare()
    state.modelState = model(event('like'))
    learning.prepare()
    state.modelState = model(event('dismiss'))
    learning.prepare()
    assert.equal(jobs.length, 1)
    jobs[0].finish()
    assert.equal(results.length, 0)
    assert.equal(jobs.length, 2)
    jobs[1].finish()
    assert.equal(results[0].artifacts.modelArtifacts.explicitNegativeSamples, 1)
    state.modelState = model(event('click', 'new'))
    learning.prepare()
    t.mock.timers.tick(150)
    state.predictionGeneration = 'b'
    state.modelState = model(event('like', 'changed'))
    learning.prepare()
    assert.equal(jobs[2].worker.closed, true)
    jobs[2].finish()
    assert.equal(results.length, 1)
    jobs[3].finish()
    assert.equal(results.at(-1).generation, 'b')
    learning.dispose()
    jobs[3].finish()
    assert.equal(results.length, 2)
})

test('unrelated updates and new views defer training until an outcome is available', (t) => {
    const {state, learning, jobs, results, setTime} = harness(t)
    learning.prepare()
    jobs[0].finish()
    learning.prepare()
    state.modelState.interactionLog = [
        ...state.modelState.interactionLog,
        event('impression', 'unopened'),
    ]
    learning.prepare()
    t.mock.timers.tick(500)
    assert.equal(jobs.length, 1)
    setTime(now + CLICK_WINDOW_MS)
    learning.prepare()
    t.mock.timers.tick(150)
    jobs[1].finish()
    assert.equal(results.at(-1).artifacts.modelArtifacts.weakNegativeSamples, 1)
    learning.prepare()
    t.mock.timers.tick(500)
    assert.equal(jobs.length, 2)
})

test('a failed worker is stopped, remains idle and retries from the latest history', (t) => {
    const {state, learning, jobs, results, errors} = harness(t)
    learning.prepare()
    t.mock.timers.tick(60000)
    assert.equal(errors.length, 1)
    assert.equal(jobs[0].worker.closed, true)
    state.modelState = model(event('dismiss'))
    learning.prepare()
    assert.equal(jobs.length, 1)
    learning.retry()
    jobs[1].finish()
    assert.equal(results[0].artifacts.modelArtifacts.explicitNegativeSamples, 1)
})

test('cached parameters exclude history and cannot cross a reset or stale revision', async (t) => {
    const db = createLocalDatabase({factory: new IDBFactory()})
    t.after(() => db.close())
    const profile = newProfile()
    await db.initialize(profile, [])
    const data = rebuildModelState(model(event('click')), now)
    await saveModel(db, profile, data)
    assert.equal(
        (await loadModel(db, profile)).modelArtifacts.positiveSamples,
        1,
    )
    assert.equal(
        (await db.getMetadata('model-cache:guest')).artifacts.interactionLog,
        undefined,
    )
    const next = {...profile, version: profile.version + 1}
    await db.commit(profile, next, [])
    await saveModel(db, profile, model())
    assert.equal((await loadModel(db, next)).modelArtifacts.positiveSamples, 1)
    const replacement = newProfile()
    await db.reconcile(next, replacement, [], [], [])
    await saveModel(db, next, data)
    assert.equal(await loadModel(db, replacement), undefined)
})

test('export flushes a queued fit and also returns after worker failure', async (t) => {
    const {state, learning, jobs, results} = harness(t)
    learning.prepare()
    jobs[0].finish()
    state.modelState = model(event('like'))
    learning.prepare()
    const ready = learning.flush()
    assert.equal(jobs.length, 2)
    jobs[1].finish()
    await ready
    assert.equal(results.length, 2)
    state.modelState = model(event('dismiss'))
    const failed = learning.flush()
    jobs[2].worker.onerror()
    await failed
    assert.equal(results.length, 2)
})
