import test from 'node:test'
import assert from 'node:assert/strict'
import {nextCheck, timing} from '../../src/feeds/schedule.js'
import {normalizeSettings} from '../../src/scripts/state-normalizers.js'
import {
    command,
    applyCommand,
    domainState,
    legacyEntities,
} from '../../src/app/commands.ts'
import {newProfile} from '../../src/app/sync-types.ts'

const now = Date.parse('2026-12-28T12:00:00Z')
const minute = 60000
const adaptive = {autoRefreshFeeds: true, refreshInterval: 'adaptive'}
const posts = (...ages) =>
    ages.map((age) => ({date: new Date(now - age * minute)}))
const delay = (fields, settings = adaptive) =>
    (nextCheck({attemptedAt: now, items: [], ...fields}, settings, now) - now) /
    minute

test('each URL has its own deadline, including legacy switches and clock rollback', () => {
    assert.equal(nextCheck(null, {autoRefreshFeeds: false}, now), null)
    assert.equal(nextCheck(null, adaptive, now), now)
    assert.ok(delay({attemptedAt: now + 100}) > 0)
    assert.equal(delay({attemptedAt: now + minute}), 0)
    assert.equal(delay({}, {autoRefreshFeeds: true}), 5)
    assert.equal(
        delay(
            {attemptedAt: now - 10 * minute},
            {...adaptive, refreshInterval: '30'},
        ),
        20,
    )
    assert.equal(delay({items: posts(0, 1, 1, 4, 600, 602, -1)}), 5)
    assert.equal(delay({items: posts(0, 60, 120)}), 15)
    assert.equal(delay({items: posts(0, 1440, 2880)}), 30)
    assert.equal(delay({items: posts(0, 4320, 8640)}), 120)
    assert.equal(delay({items: posts(12000, 12002)}), 180)
    assert.equal(delay({items: [{date: null}]}), 15)
    assert.equal(
        delay(timing({newAt: now - 10 * minute}, [{date: null}], now, true)),
        5,
    )
})

test('quiet checks and failures back off separately, successful new items reset both', () => {
    const items = posts(0, 5, 10)
    let state = timing(undefined, items, now, true)
    for (let i = 0; i < 3; i++) state = timing(state, items, now, false)
    assert.equal(delay(state), 10)
    assert.equal(delay(state, {...adaptive, refreshInterval: '15'}), 15)
    for (const minutes of [5, 10, 20, 40, 80, 160, 180, 180]) {
        state = {...timing(state, undefined, null, false), error: 'timeout'}
        assert.equal(delay(state), minutes)
    }
    assert.equal(delay(timing(state, items, now, false)), 10)
    const recovered = timing(state, items, now, true)
    assert.equal(delay(recovered), 5)
    assert.equal(recovered.failures, 0)
    assert.equal(recovered.quietChecks, 0)
})

test('refresh settings round trip through command state and backup without accepting arbitrary intervals', () => {
    const commandFor = (value) =>
        command('preference.set', {key: 'refreshInterval', value})
    const profile = newProfile()
    const initial = applyCommand(
        new Map(),
        command('preference.set', {key: 'autoRefreshFeeds', value: true}),
    )
    const {records} = applyCommand(initial.records, commandFor('adaptive'))
    const state = domainState(records, profile)
    assert.equal(normalizeSettings(state.settings).refreshInterval, 'adaptive')
    assert.deepEqual(
        legacyEntities(state).find((row) => row.id === 'refreshInterval').data,
        {value: 'adaptive'},
    )
    for (const value of [0, 5, '1', 'bad', null]) {
        assert.throws(() => applyCommand(records, commandFor(value)))
        assert.equal(
            normalizeSettings({refreshInterval: value}).refreshInterval,
            undefined,
        )
    }
})
