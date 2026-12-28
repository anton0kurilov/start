import test from 'node:test'
import assert from 'node:assert/strict'
import {applyCommand, command} from '../../src/app/commands.ts'
import {entityKey} from '../../src/app/sync-types.ts'
import {itemDigest} from '../../src/app/item-identity.ts'
import {finalizeClickObservations} from '../../src/scripts/click-observations.js'

test('manual unread survives a stale automatic read in either arrival order', () => {
    const key = 'https://example.com/article'
    const auto = command('read.set', {
        items: [{key, expected: '0'}],
        value: true,
        origin: 'auto',
    })
    const unread = command('read.set', {
        items: [{key}],
        value: false,
        origin: 'manual',
    })
    for (const sequence of [
        [auto, unread],
        [unread, auto],
    ]) {
        const records = sequence.reduce(
            (map, cmd) => applyCommand(map, cmd).records,
            new Map(),
        )
        assert.equal(
            records.get(entityKey('read', itemDigest(key))).data.value,
            false,
        )
    }
})

test('deletion is final for an id and cascades without recreating children', () => {
    let records = new Map()
    for (const cmd of [
        command('folder.create', {id: 'folder', name: 'Новости'}),
        command('subscription.create', {
            id: 'feed',
            folderId: 'folder',
            name: 'RSS',
            url: 'https://example.com/rss',
        }),
        command('folder.delete', {id: 'folder'}),
    ])
        records = applyCommand(records, cmd).records
    assert.equal(records.get('folder:folder').deleted, true)
    assert.equal(records.get('subscription:feed').deleted, true)
    assert.throws(
        () =>
            applyCommand(
                records,
                command('subscription.patch', {
                    id: 'feed',
                    changes: {name: 'Возврат'},
                }),
            ),
        /ENTITY_DELETED/,
    )
    assert.throws(
        () =>
            applyCommand(
                records,
                command('folder.create', {id: 'folder', name: 'Возврат'}),
            ),
        /ID_EXISTS/,
    )
})

test('a click, its read status and frozen observation are one command; dismiss preserves the click', () => {
    const input = {
        itemKey: 'https://example.com/article',
        profileId: 'profile',
        deviceId: 'device',
        generation: 'generation',
        recordedAt: 1000,
        expected: '0',
        snapshot: {title: 'Статья'},
        context: {position: 2},
        predictions: {b: 0.2},
    }
    let records = applyCommand(
        new Map(),
        command('item.signal', {...input, signal: 'click'}),
    ).records
    assert.equal(
        [...records.values()].filter((r) =>
            ['read', 'feedback', 'observation'].includes(r.kind),
        ).length,
        3,
    )
    records = applyCommand(
        records,
        command('item.signal', {...input, recordedAt: 2000, signal: 'dismiss'}),
    ).records
    const observation = [...records.values()].find(
        (r) => r.kind === 'observation',
    ).data.observation
    assert.equal(observation.clickAt, 1000)
    assert.equal(observation.dismissAt, 2000)
    assert.equal(observation.predictions.b, 0.2)
    assert.equal(
        records.get(`feedback:${itemDigest(input.itemKey)}`).data.clicked,
        true,
    )
})

test('synced observations mature after object keys are reordered and retain their frozen data', () => {
    const {effects} = applyCommand(
        new Map(),
        command('item.signal', {
            signal: 'click',
            itemKey: 'https://example.com/article',
            profileId: 'profile',
            deviceId: 'device',
            generation: 'generation',
            recordedAt: 1000,
            snapshot: {title: 'Статья', description: 'Описание'},
            context: {position: 2, extra: {steps: [1, 2], source: 'feed'}},
            predictions: {a1: 0.1, b: 0.2},
        }),
    )
    const saved = effects.find((row) => row.kind === 'observation')
    // A JSONB round trip can reorder object keys, including nested objects.
    const synced = JSON.parse(
        JSON.stringify(saved, (_key, value) =>
            value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).reverse())
                : value,
        ),
    )
    const records = new Map([[entityKey(synced.kind, synced.id), synced]])
    const before = synced.data.observation
    const [matured] = finalizeClickObservations([before], before.deadlineAt)
    const update = (observation) =>
        applyCommand(
            records,
            command('prediction.update', {
                observation,
                deviceId: 'device',
                generation: 'generation',
            }),
        )
    assert.deepEqual(update(matured).effects[0].data.observation, matured)
    assert.equal(matured.outcome, 1)
    assert.equal(matured.clickAt, before.clickAt)
    assert.throws(
        () =>
            update({...matured, predictions: {...matured.predictions, b: 0.9}}),
        /IMMUTABLE_OBSERVATION/,
    )
    assert.throws(
        () =>
            update({
                ...matured,
                context: {
                    ...before.context,
                    extra: {...before.context.extra, steps: [2, 1]},
                },
            }),
        /IMMUTABLE_OBSERVATION/,
    )
})

test('a stale undo cannot remove a replacement reaction and neutral feedback survives a backup', async () => {
    const {domainState, legacyEntities} =
        await import('../../src/app/commands.ts')
    const {newProfile} = await import('../../src/app/sync-types.ts')
    const {normalizeStatePayload} =
        await import('../../src/scripts/state-normalizers.js')
    const {rebuildModelState} = await import('../../src/scripts/model-state.js')
    const itemKey = 'https://example.org/feedback'
    const react = (signal, expectedReaction) =>
        command('item.signal', {
            signal,
            itemKey,
            recordedAt: 1000,
            snapshot: {title: 'Космические технологии'},
            expectedReaction,
        })
    const records = ['impression', 'dismiss', 'seen'].reduce(
        (map, signal) => applyCommand(map, react(signal)).records,
        new Map(),
    )
    assert.equal(
        applyCommand(records, react('clear', 'dismiss')).effects.length,
        0,
    )
    const profile = newProfile()
    const state = normalizeStatePayload(
        JSON.parse(JSON.stringify(domainState(records, profile))),
    )
    const restored = legacyEntities(state)
    assert.equal(
        restored.find((row) => row.kind === 'feedback').data.dismissed,
        true,
    )
    assert.deepEqual(
        state.modelState.interactionLog.map((event) => event.type),
        ['impression', 'seen'],
    )
    rebuildModelState(state.modelState, 86400000)
    assert.equal(state.modelState.modelArtifacts.totalLabeledSamples, 0)
    const updated = applyCommand(records, react('clear', 'seen')).records
    assert.equal(
        updated.get(entityKey('feedback', itemDigest(itemKey))).data.dismissed,
        false,
    )
    assert.deepEqual(
        domainState(updated, profile).modelState.interactionLog.map(
            (event) => event.type,
        ),
        ['impression'],
    )
})
