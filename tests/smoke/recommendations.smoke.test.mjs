import test from 'node:test'
import assert from 'node:assert/strict'
import {rankRecommendations} from '../../src/recommendations/ranker.ts'
import {selectRecommendations} from '../../src/recommendations/selection.ts'

const now = Date.parse('2026-11-10T12:00:00Z')
function article(
    id,
    {sourceKey = 'feed', age = 0, link, title, ...options} = {},
) {
    return {
        item: {
            id,
            feedId: sourceKey,
            source: sourceKey,
            title: title ?? 'Публикация ' + id,
            link: link ?? 'https://example.org/' + id,
            date: age === null ? null : new Date(now - age * 3600000),
        },
        sourceKey,
        score: null,
        visited: false,
        dismissed: false,
        favorite: false,
        ...options,
    }
}
function ids(inputs, history) {
    return rankRecommendations(inputs, now, history).items.map(
        (item) => item.id,
    )
}

test('starts with favorites and fresh articles, then blends explicit feedback into the model', () => {
    const fresh = article('a')
    const older = article('b', {age: 1, sourceKey: 'other'})
    const history = [{type: 'click', snapshot: {feedId: 'other'}}]
    assert.equal(rankRecommendations([fresh, older], now).learning, true)
    assert.deepEqual(ids([older, fresh]), ['a', 'b'])
    assert.deepEqual(ids([fresh, {...older, favorite: true}]), ['b', 'a'])
    assert.deepEqual(ids([fresh, older], history), ['b', 'a'])
    assert.deepEqual(
        ids(
            [fresh, older],
            [{type: 'impression', snapshot: {feedId: 'other'}}],
        ),
        ['a', 'b'],
    )
    const high = {...older, score: 0.97, samples: 120}
    assert.deepEqual(ids([{...fresh, score: 0.67}, high]), ['b', 'a'])
    assert.equal(rankRecommendations([high], now).learning, false)
    assert.deepEqual(
        ids([
            article('a', {score: 0.5}),
            article('b', {score: 0.7, age: 20, samples: 36}),
        ]),
        ['a', 'b'],
    )
    assert.deepEqual(
        ids([
            article('a', {score: 0.5}),
            article('b', {score: 0.7, age: 20, samples: 120}),
        ]),
        ['b', 'a'],
    )
})

test('read copies go last, dismissed copies vanish, and tracking never changes stored links', () => {
    const link = 'https://example.org/news?id=4&v=en'
    const tracked =
        'https://example.org/news?v=en&utm_source=feed&id=4&gclid=1#text'
    const read = article('read', {link: tracked, visited: true, score: 0.97})
    const copy = article('copy', {link})
    const different = article('different', {link: link + '2', score: 0.08})
    const inputs = [copy, read, different]
    const snapshot = structuredClone(inputs)
    assert.deepEqual(ids(inputs), ['different', 'read'])
    assert.deepEqual(inputs, snapshot)
    assert.deepEqual(ids([read, {...copy, dismissed: true}, different]), [
        'different',
    ])
    assert.deepEqual(
        ids([article('hash', {link: link + '#/route'}), copy]).sort(),
        ['copy', 'hash'],
    )
})

test('only descriptive matching headlines close in time collapse', () => {
    const title = 'Представлен новый процессор для настольных компьютеров'
    const articles = [
        article('a', {title}),
        article('b', {title: '  ' + title.toUpperCase(), age: 1}),
        article('c', {title, age: 26}),
        article('d', {title: title + ' 2'}),
        article('e', {title: 'Итоги дня'}),
        article('f', {title: 'Итоги дня'}),
    ]
    assert.deepEqual(ids(articles).sort(), ['a', 'c', 'd', 'e', 'f'])
    assert.deepEqual(ids(articles), ids(articles.toReversed()))
})

test('novel headline terms break a near tie within the selection', () => {
    const inputs = [
        article('a', {title: 'Рубрика первая астрономия', score: 0.95}),
        article('b', {title: 'Рубрика вторая астрономия', score: 0.8}),
        article('c', {title: 'Открытия сезона кино', score: 0.77}),
    ]
    assert.deepEqual(ids(inputs), ['a', 'c', 'b'])
})

test('soft source caps preserve capacity and never promote read items over unread', () => {
    const inputs = ['a', 'b', 'c', 'd'].flatMap((sourceKey, i) =>
        Array.from({length: 16}, (_, n) =>
            article(sourceKey + n, {sourceKey, score: 0.95 - i * 0.25}),
        ),
    )
    const {items} = rankRecommendations(inputs, now)
    assert.equal(items.length, 40)
    for (const key of ['a', 'b', 'c', 'd']) {
        assert.ok(
            items.slice(0, 10).filter((i) => i.feedId === key).length <= 3,
        )
    }
    for (let i = 2; i < 10; i++)
        assert.ok(
            new Set(items.slice(i - 2, i + 1).map((item) => item.feedId)).size >
                1,
        )
    assert.equal(ids(inputs.slice(0, 16)).length, 16)
    assert.equal(
        ids([
            ...inputs.slice(0, 16),
            article('read', {visited: true, sourceKey: 'other'}),
        ]).at(-1),
        'read',
    )
})

test('missing dates are supported and non-navigable entries cannot take a slot', () => {
    assert.deepEqual(
        ids([
            article('a', {age: null}),
            article('b', {age: -2}),
            article('c', {link: ''}),
            article('d', {link: 'javascript:void(0)'}),
        ]),
        ['b', 'a'],
    )
    assert.deepEqual(ids([]), [])
})

test('selection ignores click boosts, stays stable on read and reacts to filters, preferences, dismissals and profile changes', () => {
    const items = ['a', 'b'].map((id) => article(id, {sourceKey: id}).item)
    const feeds = items.map((item) => ({id: item.feedId, url: item.feedId}))
    const state = {folders: [{feeds}], predictionGeneration: 'first'}
    let read = false,
        dismissed = false
    const api = {
        getFeedItemUsefulness: (_, options) => {
            assert.equal(options.includeClickBoost, false)
            return {score: 0.5}
        },
        isItemDismissed: (key) => dismissed && key.endsWith('/b'),
        isItemVisited: (key) => read && key.endsWith('/a'),
    }
    const select = (previous, list = items) =>
        selectRecommendations(previous, list, state, api, now)
    const initial = select()
    assert.deepEqual(initial.result.items, items)
    read = true
    assert.equal(select(initial), initial)
    assert.deepEqual(select().result.items, items.toReversed())
    read = false
    feeds[1].isFavorite = true
    const changed = select(initial)
    assert.deepEqual(changed.result.items, items.toReversed())
    state.predictionGeneration = 'second'
    assert.notEqual(select(changed), changed)
    assert.deepEqual(select(changed, items.slice(1)).result.items, [items[1]])
    dismissed = true
    assert.deepEqual(select(changed).result.items, [items[0]])
})
