import test from 'node:test'
import assert from 'node:assert/strict'
import {createShadowPredictions} from '../../src/app/shadow-predictions.ts'
import {
    createClickObservation,
    recordObservationClick,
    finalizeClickObservations,
    CLICK_WINDOW_MS,
} from '../../src/scripts/click-observations.js'
import {
    buildClickFeatures,
    trainClickModel,
} from '../../src/scripts/click-model.js'

function cohort() {
    return Array.from({length: 12}, (_, i) => {
        let row = createClickObservation({
            observationId: `o${i}`,
            profileId: 'p',
            itemKey: `post${i}`,
            firstShownAt: i * 1000,
            snapshot: {
                title: i % 2 ? 'Практический разбор' : 'Рекламный анонс',
            },
            context: {exposureSource: 'exposure'},
            predictions: {},
        })
        if (i % 2)
            row = recordObservationClick([row], {
                profileId: 'p',
                itemKey: row.itemKey,
                recordedAt: row.firstShownAt + 1,
            })[0]
        return finalizeClickObservations([row], CLICK_WINDOW_MS + 20000)[0]
    })
}
function worker() {
    return {
        onmessage: null,
        onerror: null,
        terminate() {},
        postMessage(request) {
            const train = (rows) =>
                trainClickModel(
                    rows.map((row) => ({
                        features: buildClickFeatures(
                            row.snapshot,
                            row.context,
                            row.embedding,
                        ),
                        outcome: row.outcome,
                    })),
                )
            queueMicrotask(() =>
                this.onmessage?.({
                    data: {
                        id: request.id,
                        a1: train(request.a1),
                        b: train(request.b),
                    },
                }),
            )
        },
    }
}
test('shadow predictions train only mature history and log future candidate probabilities', async () => {
    const model = createShadowPredictions({
        embed: async () =>
            Array.from({length: 312}, (_, i) => (i === 0 ? 1 : 0)),
        createWorker: worker,
    })
    const rows = cohort(),
        now = CLICK_WINDOW_MS + 20000
    const snapshot = {title: 'Практический разбор'}
    assert.equal(
        model.predict(snapshot, {referenceTime: now}).bMissingReason,
        'training-not-started',
    )
    await model.prepare(rows, now)
    await model.prepareItem(snapshot)
    const forecast = model.predict(snapshot, {referenceTime: now})
    assert.ok(forecast.predictions.a1 > 0 && forecast.predictions.a1 < 1)
    assert.ok(forecast.predictions.b > 0 && forecast.predictions.b < 1)
    assert.equal(forecast.bMissingReason, null)
    assert.equal(forecast.versions.calibration, 'unvalidated-shadow-v1')
    assert.equal(
        model.predict(snapshot, {referenceTime: 0}).predictions.b,
        null,
    )
    model.dispose()
    assert.equal(
        model.predict(snapshot, {referenceTime: now}).predictions.b,
        null,
    )
})

test('B distinguishes an absent vector, a pending embedding and an encoder failure', async () => {
    let rejectEmbedding
    const vector = Array.from({length: 312}, (_, i) => (i === 0 ? 1 : 0))
    const model = createShadowPredictions({
        embed: (text) =>
            text === 'New post' && !rejectEmbedding
                ? new Promise((_, reject) => {
                      rejectEmbedding = reject
                  })
                : Promise.resolve(vector),
        createWorker: worker,
    })
    const now = CLICK_WINDOW_MS + 20000
    await model.prepare(cohort(), now)
    const snapshot = {title: 'New post'}
    const predict = () => model.predict(snapshot, {referenceTime: now})
    assert.equal(predict().bMissingReason, 'embedding-cache-miss')
    const embedding = model.prepareItem(snapshot)
    assert.equal(predict().bMissingReason, 'embedding-in-progress')
    await Promise.resolve()
    rejectEmbedding(new Error('Encoder failed'))
    await embedding
    assert.equal(predict().bMissingReason, 'embedding-failed')
    await model.prepareItem(snapshot)
    assert.equal(predict().bMissingReason, null)
    model.dispose()
})
test('immature positives cannot create a trained shadow head', async () => {
    let workers = 0
    const model = createShadowPredictions({
        embed: async () => [1],
        createWorker: () => {
            workers++
            return worker()
        },
    })
    await model.prepare(cohort(), 10000)
    assert.equal(workers, 0)
    model.dispose()
})

test('direct actions without a qualified impression stay out of shadow training', async () => {
    const rows = cohort().map((row) => ({
        ...row,
        context: {exposureSource: row.outcome ? 'click' : 'dismiss'},
    }))
    let embeddings = 0
    const model = createShadowPredictions({
        embed: async () => {
            embeddings++
            return []
        },
        createWorker: worker,
    })
    await model.prepare(rows, CLICK_WINDOW_MS + 20000)
    assert.equal(embeddings, 0)
    model.dispose()
})
