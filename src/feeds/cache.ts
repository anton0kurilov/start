import {recentItems, cachedItemLimit} from './recent.js'
import type {LocalDatabase} from '../app/local-database.ts'
import type {Profile} from '../app/sync-types'
import type {Item} from '../app/types'
import {normalizeHttpUrl} from '../scripts/utils.js'

export interface FeedSnapshot {
    url: string
    items: Omit<Item, 'feedId'>[]
    attemptedAt: number
    checkedAt: number | null
    newAt: number | null
    error: string
    failures?: number
    quietChecks?: number
    intervalMinutes?: number
}

const lifetime = 7 * 86400000
const maxBytes = 16 * 1024 * 1024
const encoder = new TextEncoder()
type Entry = Pick<FeedSnapshot, 'url' | 'attemptedAt'> & {
    bytes: number
    expires: number
}
type Index = {generation: string; entries: Entry[]}

// Store the latest successful snapshot, not an archive of deleted RSS posts.
// The byte budget covers the UTF-8 payload, excluding IndexedDB overhead.
function pack(snapshot: FeedSnapshot) {
    const items = recentItems(snapshot.items)
    const value = {...snapshot, items}
    const bytes = encoder.encode(JSON.stringify(value)).byteLength
    return {value, bytes}
}

function valid(value: FeedSnapshot, entry: Entry) {
    return (
        value?.url === entry.url &&
        Number.isFinite(value.attemptedAt) &&
        value.attemptedAt === entry.attemptedAt &&
        typeof value.error === 'string' &&
        [value.checkedAt, value.newAt].every(
            (time) =>
                time === null ||
                (Number.isFinite(time) &&
                    Number.isFinite(new Date(time).getTime())),
        ) &&
        Array.isArray(value.items) &&
        value.items.length <= cachedItemLimit &&
        value.items.every(
            (item) =>
                item &&
                typeof item.id === 'string' &&
                typeof item.title === 'string' &&
                typeof item.link === 'string' &&
                (item.description === undefined ||
                    typeof item.description === 'string') &&
                (!item.link || normalizeHttpUrl(item.link)) &&
                (item.date === null ||
                    (item.date instanceof Date &&
                        Number.isFinite(item.date.getTime()))),
        )
    )
}

// A later attempt may have failed in a tab with an older copy. Pick the
// attempt status and the successful response independently, in one transaction.
function mergeSnapshot(stored: FeedSnapshot, incoming: FeedSnapshot) {
    const latest =
        stored.attemptedAt > incoming.attemptedAt ||
        (stored.attemptedAt === incoming.attemptedAt &&
            !stored.error &&
            incoming.error)
            ? stored
            : incoming
    const other = latest === stored ? incoming : stored
    if (!latest.error || (latest.checkedAt ?? -1) >= (other.checkedAt ?? -1))
        return latest
    return {
        ...other,
        attemptedAt: latest.attemptedAt,
        error: latest.error,
        failures: latest.failures,
    }
}

// Private metadata never goes through the sync outbox, profile export or
// pre-import backup. The small index lets eviction avoid reading every body.
export function feedCache(database: LocalDatabase, profile: Profile) {
    const scope = profile.key
    const indexKey = 'rss-index:' + scope
    const key = (url: string) => ['rss', scope, url]
    function update(
        now: number,
        urls?: Set<string>,
        snapshot?: FeedSnapshot,
        restore = false,
    ) {
        return database.transaction<FeedSnapshot[]>(
            ['metadata', 'profiles'],
            'readwrite',
            (tx, result, protect) => {
                const store = tx.objectStore('metadata')
                const current = tx.objectStore('profiles').get(scope)
                const body = snapshot && store.get(key(snapshot.url))
                const index = store.get(indexKey)
                const loaded: FeedSnapshot[] = []
                result(loaded)
                index.onsuccess = protect(() => {
                    if (current.result?.generation !== profile.generation)
                        return
                    const previous: Index | undefined = index.result?.value
                    const entries: Entry[] = []
                    for (const entry of previous?.entries || []) {
                        if (
                            previous?.generation !== profile.generation ||
                            entry.expires <= now ||
                            (urls && !urls.has(entry.url))
                        ) {
                            store.delete(key(entry.url))
                        } else entries.push(entry)
                    }
                    if (snapshot) {
                        let merged = snapshot
                        const existing = entries.findIndex(
                            (row) => row.url === snapshot.url,
                        )
                        if (existing >= 0) {
                            const old = entries[existing]
                            const stored = body?.result?.value
                            if (valid(stored, old))
                                merged = mergeSnapshot(stored, snapshot)
                            entries.splice(existing, 1)
                        }
                        if (merged !== snapshot) loaded.push(merged)
                        const packed = pack(merged)
                        const expires =
                            (merged.checkedAt ?? merged.attemptedAt) + lifetime
                        if (packed.bytes <= maxBytes && expires > now) {
                            entries.push({
                                url: snapshot.url,
                                attemptedAt: merged.attemptedAt,
                                expires,
                                bytes: packed.bytes,
                            })
                            store.put({
                                key: key(snapshot.url),
                                value: packed.value,
                            })
                        } else store.delete(key(snapshot.url))
                    }
                    let total = entries.reduce((sum, row) => sum + row.bytes, 0)
                    while (total > maxBytes) {
                        const oldest = entries.shift()!
                        store.delete(key(oldest.url))
                        total -= oldest.bytes
                    }
                    if (restore)
                        for (const entry of entries) {
                            const request = store.get(key(entry.url))
                            request.onsuccess = protect(() => {
                                const value = request.result?.value
                                if (valid(value, entry)) loaded.push(value)
                                else store.delete(key(entry.url))
                            })
                        }
                    if (entries.length)
                        store.put({
                            key: indexKey,
                            value: {generation: profile.generation, entries},
                        })
                    else store.delete(indexKey)
                })
            },
        )
    }
    // After acquiring the per-URL lock, another tab may have just saved
    // a fresh response. Reading one URL must never prune other subscriptions.
    function newer(url: string, after: number, now: number) {
        return database.transaction<FeedSnapshot | undefined>(
            ['metadata'],
            'readonly',
            (tx, result, protect) => {
                const store = tx.objectStore('metadata')
                const request = store.get(indexKey)
                request.onsuccess = protect(() => {
                    const index: Index | undefined = request.result?.value
                    if (index?.generation !== profile.generation) return
                    const entry = index.entries.find((row) => row.url === url)
                    if (
                        !entry ||
                        entry.attemptedAt <= after ||
                        entry.expires <= now
                    )
                        return
                    const body = store.get(key(url))
                    body.onsuccess = protect(() => {
                        const value = body.result?.value
                        if (valid(value, entry)) result(value)
                    })
                })
            },
        )
    }
    return {
        newer,
        load: (urls: Set<string>, now: number) =>
            update(now, urls, undefined, true),
        prune: (urls: Set<string>, now: number) => update(now, urls),
        save: (snapshot: FeedSnapshot, now: number) =>
            update(now, undefined, snapshot),
    }
}
