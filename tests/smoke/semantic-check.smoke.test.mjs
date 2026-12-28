import test from 'node:test'
import assert from 'node:assert/strict'
import {
    day,
    encoderId,
    checkTrial,
    createTrial,
    validTrial,
} from '../../src/learning/semantic-check.ts'

const start = day * 100
const now = start + 21 * day
const trial = createTrial(
    {a1: {bias: 1}, b: {bias: 0}},
    start,
    start - 1,
    encoderId,
)
const rows = Array.from({length: 800}, (_, i) => {
    const firstShownAt = start + Math.floor(i / 40) * day
    return {
        firstShownAt,
        deadlineAt: firstShownAt + day,
        context: {exposureSource: 'exposure'},
        versions: {trial: trial.id, encoder: encoderId},
        predictions: {a1: 0.45, b: i % 40 < 20 ? 0.1 : 0.3},
        outcome: Number(i % 20 < (i % 40 < 20 ? 2 : 6)),
    }
})
const check = (rows) => checkTrial(trial, rows, now)

test('incomplete, unmatched, missing and direct-action forecasts cannot qualify a candidate', () => {
    assert.ok(validTrial(trial, encoderId, now))
    assert.ok(!validTrial({...trial, b: {bias: 1}}, encoderId, now))
    assert.ok(!validTrial(trial, 'changed', now))
    const result = check(rows)
    assert.ok(
        result.passed && result.lossDelta.high < 0 && result.brierDelta < 0,
    )
    assert.equal(check(rows.slice(0, 499)).passed, false)
    for (const override of [
        {firstShownAt: start - 1},
        {deadlineAt: now + 1},
        {outcome: null},
        {versions: {trial: 'other', encoder: encoderId}},
        {versions: {trial: trial.id, encoder: 'other'}},
        {context: {exposureSource: 'click'}},
    ])
        assert.equal(check(rows.map((row) => ({...row, ...override}))).count, 0)
    const sparse = check(
        rows.map((row, i) =>
            i % 4 ? row : {...row, predictions: {a1: 0.45, b: null}},
        ),
    )
    assert.equal(sparse.coverage, 0.75)
    assert.ok(sparse.enough && !sparse.passed)
})
test('paired quality requires improvement and calibration by day and probability band', () => {
    const same = check(
        rows.map((row) => ({
            ...row,
            predictions: {...row.predictions, a1: row.predictions.b},
        })),
    )
    assert.equal(same.passed, false)
    const biased = check(
        rows.map((row) => ({
            ...row,
            predictions: {a1: 0.45, b: row.predictions.b + 0.04},
        })),
    )
    assert.ok(biased.gain > 0.03 && !biased.passed)
    const bands = check(
        rows.map((row) => ({
            ...row,
            predictions: {a1: 0.45, b: row.predictions.b === 0.1 ? 0.16 : 0.24},
        })),
    )
    assert.ok(
        Math.abs(bands.bias.mean) < 1e-6 && bands.gain > 0.03 && !bands.passed,
    )
    const unstable = check(
        rows.map((row, i) => ({
            ...row,
            outcome: Number(i < 400 && i % 20 < (i % 40 < 20 ? 4 : 12)),
        })),
    )
    assert.ok(unstable.bias.high > 0.03 && !unstable.passed)
    assert.equal(
        check(rows.map((row) => ({...row, firstShownAt: start}))).passed,
        false,
    )
})
