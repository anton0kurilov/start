import {itemDigest} from '../app/item-identity.ts'
import {eventSignature, sameEvent, type EventEntry} from './events.ts'
import {extractTitleTokens} from '../scripts/model-state.js'
import type {Item} from '../app/types'
import {MAX_ITEMS_PER_FOLDER} from '../scripts/constants.js'
import {normalizeHttpUrl} from '../scripts/utils.js'

export interface Candidate {
    item: Item
    sourceKey: string
    favorite: boolean
    visited: boolean
    dismissed: boolean
    score: number | null
    samples?: number
    titleTerm?: string
    liked?: boolean
    vector?: readonly number[]
    lift?: number
}

interface Interaction {
    type: string
    itemKey?: string
    snapshot?: {
        feedId?: string
        title?: string
        publishedAt?: string | null
        seenMembers?: string[]
    }
}

const fullConfidenceSamples = 120
const day = 24 * 60 * 60 * 1000
const weights = {interest: 0.55, freshness: 0.2, favorite: 0.15, novelty: 0.1}

// Only for grouping. Keep the original link and item key for navigation and sync.
export function articleKey(link: string) {
    const href = normalizeHttpUrl(link)
    if (!href) return ''
    const url = new URL(href)
    for (const key of [...url.searchParams.keys()]) {
        if (/^(utm_.*|fbclid|gclid|yclid|_openstat)$/i.test(key))
            url.searchParams.delete(key)
    }
    url.searchParams.sort()
    if (!/^#!?\//.test(url.hash)) url.hash = ''
    return url.href
}

export function eventMember(link: string) {
    return itemDigest(articleKey(link))
}

// Keep the original snapshot as the anchor even after its RSS item expires.
// Match known members during encoder warm-up, then check new reports directly
// against the anchor. Never extend the window through a chain of copies.
function seenEvents(history: Interaction[], candidates: Candidate[]) {
    const anchors = new Map<number, EventEntry[]>()
    const members = new Set<string>()
    const links = new Set<string>()
    const seen = history.filter((row) => row.type === 'seen')
    if (!seen.length) return () => false
    const byLink = new Map(
        candidates.map((candidate) => [candidate.item.link, candidate]),
    )
    for (const {itemKey, snapshot} of seen) {
        if (itemKey) links.add(articleKey(itemKey))
        if (Array.isArray(snapshot?.seenMembers))
            for (const member of snapshot.seenMembers) members.add(member)
        if (!snapshot?.publishedAt || !snapshot.title) continue
        const date = new Date(snapshot.publishedAt)
        if (!Number.isFinite(date.getTime())) continue
        const original = itemKey ? byLink.get(itemKey) : undefined
        const anchor = {
            event: eventSignature({title: snapshot.title, date}),
            sourceKey: original?.sourceKey ?? snapshot.feedId ?? '',
            vector:
                original?.item.title === snapshot.title
                    ? original.vector
                    : undefined,
        }
        const bucket = Math.floor(date.getTime() / day)
        const values = anchors.get(bucket) ?? []
        values.push(anchor)
        anchors.set(bucket, values)
    }
    return (article: Scored, key: string) => {
        if (links.has(key) || (members.size && members.has(itemDigest(key))))
            return true
        if (!article.event.time) return false
        const bucket = Math.floor(article.event.time / day)
        for (let i = bucket - 1; i <= bucket + 1; i++)
            if (anchors.get(i)?.some((anchor) => sameEvent(anchor, article)))
                return true
        return false
    }
}

function preferencesFor(history: Interaction[]) {
    const sources = new Set<string>()
    const terms = new Map<string, number>()
    const balance = new Map<string, number>()
    for (const {type, snapshot} of history) {
        const id = snapshot?.feedId
        if (type === 'source' && id) sources.add(id)
        if (type === 'like' || type === 'topic') {
            for (const term of extractTitleTokens(snapshot?.title)) {
                terms.set(
                    term,
                    (terms.get(term) || 0) + (type === 'like' ? 1 : -1),
                )
            }
        }
        if (!id || (type !== 'click' && type !== 'dismiss')) continue
        balance.set(id, (balance.get(id) || 0) + (type === 'click' ? 1 : -1))
    }
    return {balance, sources, terms}
}

function headline(item: Item) {
    const title = item.title.toLowerCase().replace(/\s+/g, ' ').trim()
    const words = [...new Set(title.match(/[\p{L}\p{N}]{3,}/gu))]
    return {title, words}
}

export function matchesArticle(items: Item[]) {
    const links = new Set(items.map((item) => articleKey(item.link)))
    const times = new Map<string, number[]>()
    for (const item of items) {
        const {title, words} = headline(item)
        if (words.length >= 5 && item.date) {
            const dates = times.get(title) || []
            dates.push(item.date.getTime())
            times.set(title, dates)
        }
    }
    return (item: Item) => {
        if (links.has(articleKey(item.link))) return true
        const published = item.date?.getTime()
        return (
            !!published &&
            !!times
                .get(headline(item).title)
                ?.some((time) => Math.abs(time - published) <= day)
        )
    }
}

function scoreCandidate(
    candidate: Candidate,
    now: number,
    preferences: ReturnType<typeof preferencesFor>,
) {
    const {item, favorite, score, samples = fullConfidenceSamples} = candidate
    const balance = preferences.balance.get(item.feedId) || 0
    const terms = extractTitleTokens(item.title)
    const matching = terms.filter(
        (term) => (preferences.terms.get(term) || 0) > 0,
    )
    const affinity = terms.reduce(
        (sum, term) => sum + (preferences.terms.get(term) || 0),
        0,
    )
    const topic = Math.max(-0.25, Math.min(0.25, affinity * 0.08))
    const sourcePenalty = preferences.sources.has(item.feedId) ? 0.3 : 0
    const time = item.date?.getTime() || 0
    const published = Math.min(time, now)
    const freshness = time ? 2 ** ((published - now) / day) : 0
    // A few explicit reactions can break ties before calibration. Fade out
    // this source prior as the calibrated model takes over.
    const prior = 0.5 + (0.2 * balance) / (4 + Math.abs(balance))
    const confidence =
        score === null ? 0 : Math.min(1, samples / fullConfidenceSamples)
    const interest = prior + confidence * ((score ?? prior) - prior)
    const semantic = 0.07 * Math.min(1, Math.max(-1, candidate.lift ?? 0))
    const base =
        semantic +
        weights.interest * interest +
        weights.freshness * freshness +
        weights.favorite * Number(favorite) +
        topic -
        sourcePenalty
    const {title, words} = headline(item)
    const reasons: string[] = []
    if (topic > 0 && candidate.liked)
        reasons.push('Вы попросили больше материалов, похожих на этот.')
    else if (topic > 0)
        reasons.push(
            `Вы просили больше похожего. В заголовках совпало слово «${matching[0]}».`,
        )
    if (semantic > 0)
        reasons.push(
            'Смысловая модель повысила оценку по вашей истории чтения.',
        )
    if (favorite && !sourcePenalty) reasons.push('Источник в избранном.')
    if (balance > 0 && confidence < 1 && !sourcePenalty)
        reasons.push('Вы открывали публикации этого источника.')
    if (confidence > 0 && candidate.titleTerm)
        reasons.push(
            `Слово «${candidate.titleTerm}» в заголовке повысило оценку.`,
        )
    else if (confidence > 0 && interest > 0.55 && (score ?? 0) > 0.55)
        reasons.push(
            'По истории чтения ваш интерес к этому материалу может быть выше обычного.',
        )
    if (time > 0 && time <= now && freshness >= 0.5)
        reasons.push(
            'Публикация попала в подборку в первые сутки после выхода.',
        )
    return {
        ...candidate,
        event: eventSignature(item),
        base,
        published,
        words,
        title,
        reasons,
    }
}

type Scored = ReturnType<typeof scoreCandidate>

function compare(a: Scored, b: Scored) {
    return (
        b.base - a.base ||
        b.published - a.published ||
        a.item.link.localeCompare(b.item.link) ||
        a.item.feedId.localeCompare(b.item.feedId)
    )
}

// Keep the actual dismissed/read copy so its persisted state stays accurate.
function compareCopies(a: Scored, b: Scored) {
    return (
        Number(b.dismissed) - Number(a.dismissed) ||
        Number(b.visited) - Number(a.visited) ||
        compare(a, b)
    )
}

function uniqueArticles(
    candidates: Candidate[],
    now: number,
    history: Interaction[],
) {
    const preferences = preferencesFor(history)
    const seen = seenEvents(history, candidates)
    const hiddenEvents = new Set<string>()
    const byLink = new Map<string, Scored>()
    for (const candidate of candidates) {
        const key = articleKey(candidate.item.link)
        if (!key) continue
        const previous = byLink.get(key)
        const entry = scoreCandidate(candidate, now, preferences)
        if (seen(entry, key)) hiddenEvents.add(key)
        if (!previous || compareCopies(entry, previous) < 0)
            byLink.set(key, entry)
    }
    const articles = [...byLink]
        .filter(([key, entry]) => !entry.dismissed && !hiddenEvents.has(key))
        .map(([, entry]) => entry)
        .sort(compareCopies)
    return {articles, hiddenEvents}
}

export function rankRecommendations(
    candidates: Candidate[],
    now: number,
    history: Interaction[] = [],
) {
    const {articles, hiddenEvents} = uniqueArticles(candidates, now, history)
    const selected: Scored[] = []
    const related = new Map<Item, Item[]>()
    const remaining = new Set(articles)
    const counts = new Map<string, number>()
    const seen = new Set<string>()
    for (const visited of [false, true]) {
        let pool = [...remaining].filter((entry) => entry.visited === visited)
        while (pool.length && selected.length < MAX_ITEMS_PER_FOLDER) {
            const last = selected.at(-1)?.sourceKey
            const repeated =
                last === selected.at(-2)?.sourceKey ? last : undefined
            let best = 0
            let highest = -Infinity
            for (const [index, entry] of pool.entries()) {
                const {sourceKey, words} = entry
                const capped =
                    selected.length < 10 && (counts.get(sourceKey) || 0) >= 3
                let newWords = 0
                for (const word of words) if (!seen.has(word)) newWords++
                const novel = newWords / (words.length || 1)
                // Both penalties exceed the full score range. If every source
                // is capped, still avoid a third consecutive article.
                const score =
                    entry.base +
                    weights.novelty * novel -
                    (capped ? 4 : 0) -
                    (sourceKey === repeated ? 2 : 0)
                if (score > highest) {
                    highest = score
                    best = index
                }
            }
            const [next] = pool.splice(best, 1)
            remaining.delete(next)
            const alternatives: Item[] = []
            for (const other of remaining) {
                if (!sameEvent(next, other)) continue
                remaining.delete(other)
                alternatives.push(other.item)
            }
            if (alternatives.length) {
                related.set(next.item, alternatives)
                pool = pool.filter((entry) => remaining.has(entry))
            }
            const newTerm = extractTitleTokens(next.title).find(
                (term) => !seen.has(term) && next.words.includes(term),
            )
            if (selected.length && newTerm && !next.reasons.length)
                next.reasons.push(
                    `Для разнообразия поднимаем заголовки с новыми словами. Здесь впервые встречается «${newTerm}».`,
                )
            if (!next.visited)
                next.reasons.push(
                    'При отборе публикация ещё не была прочитана.',
                )
            if (!next.reasons.length)
                next.reasons.push(
                    'Когда новых материалов мало, подборку дополняют прочитанные.',
                )
            selected.push(next)
            counts.set(next.sourceKey, (counts.get(next.sourceKey) || 0) + 1)
            for (const word of next.words) seen.add(word)
        }
    }
    return {
        related,
        hiddenEvents,
        semanticRanking: selected.some((entry) => entry.lift !== undefined),
        reasons: new Map(
            selected.map((entry) => [entry.item, entry.reasons.slice(0, 3)]),
        ),
        items: selected.map((entry) => entry.item),
        learning:
            selected.length > 0 &&
            selected.every(
                (entry) => entry.score === null && entry.lift === undefined,
            ),
    }
}
