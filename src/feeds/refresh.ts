import type * as domain from '../scripts/domain.js'
import type {Repository} from '../app/repository'
import type {Folder} from '../app/types'
import {createFeedQueue} from './queue.ts'
import {feedCache, type FeedSnapshot} from './cache.ts'

function urlsOf(folders: Folder[]) {
    return new Set(
        folders.flatMap((folder) => folder.feeds.map((feed) => feed.url)),
    )
}

export function createFeedRefresh({
    api,
    repository,
    now,
    isOnline,
    publish,
    finished,
}: {
    api: typeof domain
    repository?: Repository
    now: () => number
    isOnline: () => boolean
    publish: () => void
    finished: () => void
}) {
    const urls = () => urlsOf(api.getState().folders as Folder[])
    const cache = () =>
        repository?.database &&
        feedCache(repository.database, repository.profile)
    let epoch = 0
    let batch: Promise<void> | undefined
    let completion: Promise<void> | undefined
    let error = ''
    let cacheError = ''
    let lastAttempt: number | null = null
    let reconnect = false
    let restoring = false
    const prepared = new Map<string, FeedSnapshot['items']>()
    const failed = new Set<string>()
    // Coalesce fast responses without waiting for the slowest source.
    let progress: ReturnType<typeof setTimeout> | undefined
    function showProgress() {
        progress ??= setTimeout(() => {
            progress = undefined
            if (batch) publish()
        }, 32)
    }
    const queue = createFeedQueue(async (url, signal) => {
        const items = prepared.get(url)
        prepared.delete(url)
        try {
            const result = await api.refreshAll({
                url,
                signal,
                now,
                prepared: items,
            })
            if (signal.aborted) return
            if (result.errorsCount) failed.add(url)
            else failed.delete(url)
        } catch {
            if (signal.aborted) return
            failed.add(url)
        }
        const snapshot = api.getFeedSnapshot(url)
        if (snapshot && !signal.aborted) {
            try {
                await cache()?.save(snapshot, now())
            } catch {
                if (!signal.aborted)
                    cacheError =
                        'Не удалось сохранить ленты для чтения без сети.'
            }
        }
    }, showProgress)
    function cancel() {
        epoch++
        clearTimeout(progress)
        progress = undefined
        queue.retain(new Set())
        prepared.clear()
        failed.clear()
        batch = completion = undefined
        error = cacheError = ''
        lastAttempt = null
        restoring = reconnect = false
    }
    function request(targets: Set<string>, full = false) {
        if (!targets.size) return Promise.resolve()
        if (!isOnline()) {
            reconnect = true
            error = 'Нет подключения к интернету. Ленты не обновились.'
            publish()
            return Promise.resolve()
        }
        error = ''
        if (!batch && !restoring) cacheError = ''
        if (full || lastAttempt === null) lastAttempt = now()
        const pending = queue.add(targets)
        if (pending === batch) return completion!
        batch = pending
        const current = epoch
        completion = pending.then(async () => {
            if (current !== epoch || pending !== batch) return
            const active = urls()
            if (active.size && [...active].every((url) => failed.has(url))) {
                error = 'Не удалось обновить ленты. Повторите попытку позже.'
            }
            const lastUpdated = api.getState().lastUpdated
            if (
                repository &&
                lastUpdated &&
                repository.profile.lastUpdated !== lastUpdated
            ) {
                try {
                    await repository.updateLocal({lastUpdated})
                } catch {
                    if (current === epoch)
                        cacheError =
                            'Не удалось сохранить время обновления на устройстве.'
                }
            }
            if (current !== epoch || pending !== batch) return
            clearTimeout(progress)
            progress = undefined
            batch = completion = undefined
            finished()
        })
        publish()
        return completion
    }
    function refresh() {
        if (completion) return completion
        reconnect = false
        return request(urls(), true)
    }
    return {
        refresh,
        cancel,
        get busy() {
            return !!batch || restoring
        },
        get error() {
            return error || cacheError
        },
        get lastAttempt() {
            return lastAttempt
        },
        pending: queue.pending,
        hideError() {
            error = cacheError = ''
        },
        prepare(url: string, items: FeedSnapshot['items']) {
            prepared.set(url, items)
        },
        forget(url: string) {
            if (!queue.pending(url)) prepared.delete(url)
        },
        async start() {
            const current = epoch
            const storage = cache()
            if (storage) {
                restoring = true
                publish()
                try {
                    const entries = await storage.load(urls(), now())
                    if (current !== epoch) return
                    api.restoreFeeds(entries)
                    for (const entry of entries)
                        if (entry.error) failed.add(entry.url)
                } catch {
                    if (current !== epoch) return
                    cacheError = 'Не удалось открыть сохранённые ленты.'
                }
                restoring = false
                publish()
            }
            return refresh()
        },
        reconcile(before: Folder[], changedProfile: boolean) {
            const previous = urlsOf(before)
            const active = urls()

            const added = new Set(
                [...active].filter(
                    (url) => changedProfile || !previous.has(url),
                ),
            )
            if (!changedProfile && !added.size && previous.size === active.size)
                return
            const current = epoch
            queue.retain(active)
            for (const url of prepared.keys())
                if (!active.has(url)) prepared.delete(url)
            for (const url of failed) if (!active.has(url)) failed.delete(url)
            if (!failed.size) error = ''
            void cache()
                ?.prune(active, now())
                .catch(() => {
                    if (current === epoch) {
                        cacheError = 'Не удалось очистить сохранённые ленты.'
                        publish()
                    }
                })
            if (!restoring && added.size) void request(added)
        },
        retry(url?: string) {
            const active = urls()
            return request(
                new Set(
                    [...active].filter((value) =>
                        url ? value === url : failed.has(value),
                    ),
                ),
            )
        },
        online() {
            error = ''
            if (reconnect) void refresh()
            publish()
        },
    }
}
