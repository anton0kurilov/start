import test from 'node:test'
import assert from 'node:assert/strict'
import {rankRecommendations} from '../../src/recommendations/ranker.ts'
import {
    selectRecommendations,
    readingSession,
} from '../../src/recommendations/selection.ts'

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

test('explanations use the snapshot of contributing signals, not a made-up interest', () => {
    const a = article('a', {
        title: 'Архитектура процессоров',
        age: 2,
        favorite: true,
    })
    const b = article('b', {title: 'Наука и технологии', age: 42})
    const result = rankRecommendations([a, b], now)
    assert.match(result.reasons.get(a.item).join(' '), /избранном/)
    assert.match(result.reasons.get(a.item).join(' '), /сутки/)
    assert.doesNotMatch(
        result.reasons.get(b.item).join(' '),
        /открывали|избранном|сутки/,
    )
    const trained = article('c', {
        score: 0.7,
        samples: 120,
        title: 'Дизайн',
        titleTerm: 'дизайн',
    })
    const reasons = rankRecommendations([trained], now).reasons.get(
        trained.item,
    )
    assert.match(reasons.join(' '), /«дизайн»/)
})

test('explicit feedback can outweigh a mature model without turning neutral choices into negatives', () => {
    const a = article('a', {
        sourceKey: 'art',
        title: 'Дизайн интерфейсов',
        score: 0.61,
    })
    const b = article('b', {
        sourceKey: 'cars',
        title: 'Двигатели автомобилей',
        score: 0.6,
    })
    const inputs = [a, b]
    const reaction = (type, feedId = 'art', title = 'Дизайн приложений') => [
        {type, snapshot: {feedId, title}},
    ]
    for (const kind of ['item', 'seen'])
        assert.deepEqual(ids(inputs, reaction(kind)), ['a', 'b'])
    assert.deepEqual(ids(inputs, reaction('source', 'art', 'Другой текст')), [
        'b',
        'a',
    ])
    assert.deepEqual(ids(inputs, reaction('topic', 'other')), ['b', 'a'])
    const positive = rankRecommendations(
        inputs,
        now,
        reaction('like', 'other', 'Производство автомобилей'),
    )
    assert.equal(positive.items[0], b.item)
    assert.match(positive.reasons.get(b.item).join(' '), /«автомобилей»/)
})

test('reading sessions retain removed stories and reasons and count only distinct additions', () => {
    const state = {
        folders: [{feeds: [{id: 'feed', url: 'https://example.org/feed'}]}],
        settings: {blockedTitlePhrases: []},
    }
    const api = {
        getFeedItemUsefulness: () => ({score: null}),
        isItemVisited: () => false,
        isItemDismissed: () => false,
    }
    const title = 'Утренний обзор новостей науки и техники'
    const a = article('a').item
    const b = article('b', {title}).item
    const c = article('c').item
    const select = (items) =>
        selectRecommendations(undefined, items, state, api, now)
    const initial = readingSession(undefined, select([a, b]), state)
    const incoming = select([
        article('copy', {link: a.link + '?utm_source=rss'}).item,
        article('duplicate', {title, age: 2}).item,
        c,
    ])
    const next = readingSession(initial, incoming, state)
    assert.deepEqual(next.pending, [c])
    assert.equal(next.displayed, initial.displayed)
    assert.equal(next.displayed.reasons, initial.displayed.reasons)
    assert.equal(readingSession(next, incoming, state), next)
    const removed = readingSession(next, select([]), state)
    assert.deepEqual(removed.pending, [])
    assert.equal(removed.displayed, initial.displayed)
    state.settings.blockedTitlePhrases = ['обзор']
    const filtered = readingSession(removed, select([a]), state)
    assert.deepEqual(filtered.displayed.items, [a])
    state.predictionGeneration = 'another-profile'
    const switched = readingSession(filtered, select([c]), state)
    assert.deepEqual(switched.displayed.items, [c])
    assert.deepEqual(switched.pending, [])
})

test('event grouping keeps distinct sources and guards numbers, product names, dates and action even for identical vectors', () => {
    const post = (id, title, options = {}) =>
        article(id, {sourceKey: id, title, vector: [1, 0], ...options})
    const lead = post('a', 'Apple представила новый смартфон iPhone 17', {
        favorite: true,
    })
    const related = post('b', 'Apple показала смартфон iPhone 17', {
        visited: true,
    })
    const paraphrase = post('c', 'Apple анонсировала флагман iPhone 17')
    const other = [
        post('d', 'Apple представила новый смартфон iPhone 17 Pro'),
        post('e', 'Apple представила новый смартфон iPhone 18'),
        post('f', 'Apple представила новый планшет iPad 17'),
        post('g', 'Apple начала продажи смартфона iPhone 17'),
        post('h', 'Apple не представила новый смартфон iPhone 17'),
        post('i', lead.item.title, {age: 25}),
        post('j', lead.item.title, {age: null}),
    ]
    for (const item of other)
        assert.equal(ids([lead, item]).length, 2, item.item.title)
    const inputs = [
        lead,
        related,
        paraphrase,
        post('k', lead.item.title, {dismissed: true}),
        post('l', lead.item.title, {link: lead.item.link + '?utm_source=rss'}),
    ]
    const result = rankRecommendations(inputs, now)
    assert.deepEqual(result.items, [lead.item])
    assert.deepEqual(
        new Set(result.related.get(lead.item)),
        new Set([related.item, paraphrase.item]),
    )
    assert.equal(ids([lead, {...paraphrase, vector: undefined}]).length, 2)
    assert.equal(ids([lead, {...paraphrase, vector: [0, 1]}]).length, 2)
    assert.equal(ids([lead, {...related, vector: undefined}]).length, 1)
    assert.deepEqual(rankRecommendations(inputs.toReversed(), now), result)
})

test('a bounded semantic signal breaks ties, explains the boost and preserves explicit preferences', () => {
    const a = article('a'),
        b = article('b', {lift: 1})
    const result = rankRecommendations([a, b], now)
    assert.deepEqual(result.items, [b.item, a.item])
    assert.match(result.reasons.get(b.item).join(' '), /Смысловая модель/)
    assert.deepEqual(ids([{...a, favorite: true}, b]), ['a', 'b'])
    assert.deepEqual(ids([a, {...b, dismissed: true}]), ['a'])
})

test('regrouping keeps the displayed session and a new event lead does not inflate the counter', () => {
    const state = {folders: [{feeds: []}], settings: {blockedTitlePhrases: []}}
    const api = {
        getFeedItemUsefulness: () => ({score: null}),
        isItemVisited: () => false,
        isItemDismissed: () => false,
    }
    const a = article('a', {
        title: 'Apple представила смартфон iPhone 17',
        sourceKey: 'a',
    }).item
    const b = article('b', {
        title: 'Apple показала флагман iPhone 17',
        sourceKey: 'b',
    }).item
    const c = article('c', {
        title: 'Apple представила смартфон iPhone 17',
        sourceKey: 'c',
        age: 1,
    }).item
    const signals = () => ({vector: [1, 0]})
    const select = (previous, items, model) =>
        selectRecommendations(
            previous,
            items,
            state,
            api,
            now,
            undefined,
            model,
        )
    const initial = select(undefined, [a, b])
    const session = readingSession(undefined, initial, state)
    const next = select(initial, [a, b], signals)
    const updated = readingSession(session, next, state)
    assert.equal(updated.displayed.items.length, 2)
    assert.equal(updated.updateAvailable, true)
    assert.deepEqual(updated.pending, [])
    const single = readingSession(undefined, select(undefined, [c]), state)
    const newLead = readingSession(single, select(undefined, [a, c]), state)
    assert.deepEqual(newLead.pending, [])
    assert.ok(newLead.updateAvailable)
})

test('semantic ranking offers a new order without moving the current cards or inventing new stories', () => {
    const state = {folders: [{feeds: []}], settings: {blockedTitlePhrases: []}}
    const api = {
        getFeedItemUsefulness: () => ({score: null}),
        isItemVisited: () => false,
        isItemDismissed: () => false,
    }
    const items = [article('a').item, article('b').item]
    const initial = selectRecommendations(undefined, items, state, api, now)
    const session = readingSession(undefined, initial, state)
    const next = selectRecommendations(
        initial,
        items,
        state,
        api,
        now,
        undefined,
        (item) => ({lift: item.id === 'b' ? 0.4 : 0}),
    )
    const updated = readingSession(session, next, state)
    assert.equal(updated.updateAvailable, true)
    assert.deepEqual(updated.pending, [])
    assert.deepEqual(updated.displayed.items, items)
    assert.deepEqual(updated.latest.result.items, items.toReversed())
})

test('seen excludes the event after the original leaves RSS but not a new date, model or action', () => {
    const title = 'Apple представила новый смартфон iPhone 17'
    const snapshot = {
        title,
        publishedAt: new Date(now).toISOString(),
        feedId: 'original',
    }
    const seen = {type: 'seen', itemKey: 'https://example.org/gone', snapshot}
    const articles = [
        article('copy', {
            sourceKey: 'other',
            title: 'Apple анонсировала смартфон iPhone 17',
        }),
        article('later', {title, age: 25}),
        article('pro', {title: title + ' Pro'}),
        article('sales', {title: 'Apple начала продажи смартфона iPhone 17'}),
        article('tracking', {link: seen.itemKey + '?utm_source=rss'}),
    ]
    assert.deepEqual(ids(articles, [seen]).sort(), ['later', 'pro', 'sales'])
    assert.ok(ids(articles, [{...seen, type: 'item'}]).includes('copy'))
    assert.ok(ids(articles).includes('copy'))
})
