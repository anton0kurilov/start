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
}

interface Interaction {
    type: string
    snapshot?: {feedId?: string}
}

const fullConfidenceSamples = 120
const day = 24 * 60 * 60 * 1000
const weights = {interest: 0.55, freshness: 0.2, favorite: 0.15, novelty: 0.1}

// Only for grouping. Keep the original link and item key for navigation and sync.
function articleKey(link: string) {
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

function earlyPreferences(history: Interaction[]) {
    const balance = new Map<string, number>()
    for (const {type, snapshot} of history) {
        const id = snapshot?.feedId
        if (!id || (type !== 'click' && type !== 'dismiss')) continue
        balance.set(id, (balance.get(id) || 0) + (type === 'click' ? 1 : -1))
    }
    return balance
}

function scoreCandidate(candidate: Candidate, now: number, balance: number) {
    const {item, favorite, score, samples = fullConfidenceSamples} = candidate
    const time = item.date?.getTime() || 0
    const published = Math.min(time, now)
    const freshness = time ? 2 ** ((published - now) / day) : 0
    // A few explicit reactions can break ties before calibration. Fade out
    // this source prior as the calibrated model takes over.
    const prior = 0.5 + (0.2 * balance) / (4 + Math.abs(balance))
    const confidence =
        score === null ? 0 : Math.min(1, samples / fullConfidenceSamples)
    const interest = prior + confidence * ((score ?? prior) - prior)
    const base =
        weights.interest * interest +
        weights.freshness * freshness +
        weights.favorite * Number(favorite)
    const title = item.title.toLowerCase().replace(/\s+/g, ' ').trim()
    const words = [...new Set(title.match(/[\p{L}\p{N}]{3,}/gu))]
    return {...candidate, base, published, words, title}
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
    const preferences = earlyPreferences(history)
    const byLink = new Map<string, Scored>()
    for (const candidate of candidates) {
        const key = articleKey(candidate.item.link)
        if (!key) continue
        const previous = byLink.get(key)
        const entry = scoreCandidate(
            candidate,
            now,
            preferences.get(candidate.item.feedId) || 0,
        )
        if (!previous || compareCopies(entry, previous) < 0)
            byLink.set(key, entry)
    }
    // Only collapse descriptive, matching headlines within one day.
    const byTitle = new Map<string, number[]>()
    return [...byLink.values()]
        .sort(compareCopies)
        .filter(({title, words, published, dismissed}) => {
            if (words.length >= 5 && published) {
                const times = byTitle.get(title) || []
                if (times.some((time) => Math.abs(time - published) <= day))
                    return false
                times.push(published)
                byTitle.set(title, times)
            }
            return !dismissed
        })
}

export function rankRecommendations(
    candidates: Candidate[],
    now: number,
    history: Interaction[] = [],
) {
    const articles = uniqueArticles(candidates, now, history)
    const selected: Scored[] = []
    const counts = new Map<string, number>()
    const seen = new Set<string>()
    for (const visited of [false, true]) {
        const pool = articles.filter((entry) => entry.visited === visited)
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
            selected.push(next)
            counts.set(next.sourceKey, (counts.get(next.sourceKey) || 0) + 1)
            for (const word of next.words) seen.add(word)
        }
    }
    return {
        items: selected.map((entry) => entry.item),
        learning:
            selected.length > 0 &&
            selected.every((entry) => entry.score === null),
    }
}
