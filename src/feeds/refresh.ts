import type * as domain from '../scripts/domain.js'
import type {Repository} from '../app/repository'
import type {Folder} from '../app/types'
import {nextCheck} from './schedule.js'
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
    visible,
    publish,
    finished,
}: {
    api: typeof domain
    repository?: Repository
    now: () => number
    isOnline: () => boolean
    visible: () => boolean
    publish: () => void
    finished: (replaceSelection: boolean) => void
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
    let replaceSelection = false
    const cooldown = new Map<string, number>()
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
    const batchTargets = new Set<string>()
    const scheduled = new Set<string>()
    const queue = createFeedQueue(async (url, signal) => {
        if (!scheduled.delete(url)) return fetchSource(url, signal)
        const allowed = () =>
            !signal.aborted &&
            visible() &&
            isOnline() &&
            api.getState().settings.autoRefreshFeeds
        if (!allowed()) return
        const storage = cache()
        if (storage && repository && globalThis.navigator?.locks) {
            const name =
                'start:rss:' + repository.profile.generation + ':' + url
            try {
                await navigator.locks.request(name, {signal}, async () => {
                    const current = api.getFeedSnapshot(url)
                    const newer = await storage.newer(
                        url,
                        current?.attemptedAt ?? -Infinity,
                        now(),
                    )
                    if (!allowed()) return
                    if (
                        newer &&
                        (nextCheck(newer, api.getState().settings, now()) ??
                            0) > now()
                    ) {
                        api.restoreFeeds([newer])
                        if (newer.error) failed.add(url)
                        else failed.delete(url)
                        return
                    }
                    await fetchSource(url, signal)
                })
                return
            } catch {
                // Locks or storage can be unavailable in a restricted browser.
                if (!allowed()) return
            }
        }
        await fetchSource(url, signal)
    }, showProgress)
    async function fetchSource(url: string, signal: AbortSignal) {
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
            cooldown.delete(url)
            if (result.errorsCount) failed.add(url)
            else failed.delete(url)
        } catch {
            if (signal.aborted) return
            failed.add(url)
            // Unexpected exceptions outside the normal HTTP/parse error path
            // must not leave an overdue URL spinning on a zero-delay timer.
            cooldown.set(url, now() + 300000)
            return
        }
        const snapshot = api.getFeedSnapshot(url)
        if (snapshot && !signal.aborted) {
            try {
                const [merged] = (await cache()?.save(snapshot, now())) ?? []
                if (merged && !signal.aborted) {
                    api.restoreFeeds([merged])
                    if (merged.error) failed.add(url)
                    else failed.delete(url)
                }
            } catch {
                if (!signal.aborted)
                    cacheError =
                        'Не удалось сохранить ленты для чтения без сети.'
            }
        }
    }
    function cancel() {
        epoch++
        clearTimeout(progress)
        progress = undefined
        queue.retain(new Set())
        prepared.clear()
        scheduled.clear()
        batchTargets.clear()
        failed.clear()
        batch = completion = undefined
        error = cacheError = ''
        replaceSelection = false
        cooldown.clear()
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
        replaceSelection ||= full
        const pending = queue.add(targets)
        if (pending !== batch) batchTargets.clear()
        for (const url of targets) batchTargets.add(url)
        if (pending === batch) {
            publish()
            return completion!
        }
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
            batchTargets.clear()
            const replace = replaceSelection
            replaceSelection = false
            finished(replace)
        })
        publish()
        return completion
    }
    function refresh() {
        const targets = urls()
        reconnect = false
        if (completion) {
            // Upgrade a partial check without repeating its completed URLs.
            replaceSelection = true
            for (const url of batchTargets) {
                targets.delete(url)
                scheduled.delete(url)
            }
            if (!targets.size) return completion
        }
        return request(targets, true)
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
        get restoring() {
            return restoring
        },
        nextAt(url: string, timestamp: number) {
            const due = nextCheck(
                api.getFeedSnapshot(url),
                api.getState().settings,
                timestamp,
            )
            return due === null ? null : Math.max(due, cooldown.get(url) ?? 0)
        },
        automatic(targets: Set<string>) {
            for (const url of targets) scheduled.add(url)
            return request(targets)
        },
        pending: queue.pending,
        requested: (url: string) => batchTargets.has(url),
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
            if (!api.getState().settings.autoRefreshFeeds)
                return request(urls())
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
            for (const url of scheduled)
                if (!active.has(url)) scheduled.delete(url)
            for (const url of prepared.keys())
                if (!active.has(url)) prepared.delete(url)
            for (const url of cooldown.keys())
                if (!active.has(url)) cooldown.delete(url)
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
            if (!restoring && added.size) void request(added, true)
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
            if (reconnect) {
                reconnect = false
                if (!api.getState().settings.autoRefreshFeeds)
                    void request(urls())
            }
            publish()
        },
    }
}
