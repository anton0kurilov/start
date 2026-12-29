import {loadTrial, claimTrial, clearTrial} from '../learning/semantic-trial.ts'
import type {Trial} from '../learning/semantic-check.ts'
import {articleKey, eventMember} from '../recommendations/ranker.ts'
import {captureSignal} from '../learning/signals.ts'
import {createLearning} from '../learning/coordinator.ts'
import {saveModel} from '../learning/cache.ts'
import {createFeedRefresh} from '../feeds/refresh.ts'
import {readonly, writable} from 'svelte/store'
import {
    currentReactions,
    readingSession,
    type RecommendationSession,
    selectRecommendations,
    type Selection,
} from '../recommendations/selection.ts'
import type {DomainState} from './sync-types'
import {command} from './commands.ts'
import type {Repository} from './repository.ts'
import type {CloudService} from './cloud.ts'
import {repositoryPredictionStorage} from './repository-predictions.ts'
import {itemKey} from './item-identity.ts'
export {itemKey} from './item-identity.ts'
import * as domain from '../scripts/domain.js'
import {
    MAX_ITEMS_PER_FOLDER,
    MAX_MODEL_EVENTS,
    MODEL_VERSION,
    MODEL_MIN_SAMPLES_FOR_PERCENT,
} from '../scripts/constants.js'
import {normalizeHttpUrl, normalizeUrl} from '../scripts/utils.js'
import {createPredictions, type PredictionHistoryStatus} from './predictions.ts'
import {createSemantics, SEMANTIC_DOWNLOAD_BYTES} from './semantics.ts'
import type {
    ClickForecast,
    PredictionContext,
    PredictionSnapshot,
    createShadowPredictions,
} from './shadow-predictions.ts'
import type {
    AppViewState,
    Card,
    Column,
    FeedInput,
    Folder,
    Item,
    Result,
    Reaction,
    Settings,
} from './types'

export function createAppController({
    api = domain,
    repository,
    cloud,
    now = Date.now,
    isOnline = () =>
        typeof navigator === 'undefined' || navigator.onLine !== false,
    host = typeof window === 'undefined' ? null : window,
}: {
    api?: typeof domain
    repository?: Repository
    cloud?: CloudService
    now?: () => number
    isOnline?: () => boolean
    host?: Window | null
} = {}) {
    let disposed = false
    let generation = 0
    let requests = new AbortController()
    let syncState = cloud?.snapshot
    let persistenceError = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    let clock: ReturnType<typeof setInterval> | undefined
    const beforeUpdate = new Set<() => void>()
    let predictionHistory: PredictionHistoryStatus = 'loading'
    let predictions: ReturnType<typeof createPredictions> | undefined
    let semantics: ReturnType<typeof createSemantics> | undefined
    let shadow: ReturnType<typeof createShadowPredictions> | undefined
    let activeTrial: Trial | undefined
    let semanticRun = 0
    let semanticState = {
        trialError: false,
        status: 'off',
        loaded: 0,
        total: SEMANTIC_DOWNLOAD_BYTES,
    }
    let shadowPreparing: typeof shadow
    let vectorJob = 0
    let signals: Selection['signals']
    let lastSemanticProgress = 0
    let trainingFailed = false
    const learning =
        repository &&
        createLearning({
            now,
            state: () => api.getState() as unknown as DomainState,
            publish({generation, artifacts}) {
                if (disposed || !api.applyTraining(generation, artifacts))
                    return
                trainingFailed = false
                publish()
                // The cache is disposable. The repository already owns the source events.
                void saveModel(
                    repository.database,
                    repository.profile,
                    artifacts,
                ).catch(() => {})
            },
            failed() {
                trainingFailed = true
                publish()
            },
        })
    const shown = new Set<string>()
    const visibleFolders = new Set<string>()
    let selection: Selection | undefined
    let session: RecommendationSession | undefined
    const feeds = createFeedRefresh({
        api,
        repository,
        now,
        isOnline,
        visible: () => !pageHidden(),
        publish,
        finished(replaceSelection) {
            if (replaceSelection) {
                session = undefined
                selection = undefined
            }
            void prepareShadowItems()
            publish()
            schedule()
        },
    })
    let view = snapshot()
    const store = writable(view)

    function snapshot(): AppViewState {
        const state = api.getState() as unknown as DomainState
        const timestamp = now()
        const reactions = currentReactions(state)
        const folders = state.folders.map((f: Folder) => ({
            ...f,
            feeds: f.feeds.map((feed) => ({...feed})),
        })) as Folder[]
        const favorites = new Set(
            folders.flatMap((folder) =>
                folder.feeds
                    .filter((feed) => feed.isFavorite)
                    .map((feed) => feed.id),
            ),
        )
        const card = (item: Item): Card => ({
            ...item,
            itemKey: itemKey(item),
            reaction: reactions.get(itemKey(item)),
            cardKey: `${item.feedId}:${item.id}`,
            visited: api.isItemVisited(itemKey(item)),
            dismissed: api.isItemDismissed(itemKey(item)),
            favorite: favorites.has(item.feedId),
            usefulness: api.getFeedItemUsefulness(item, {now: timestamp}),
        })
        const folderItems = folders.map(
            (folder) => api.getFolderItems(folder) as Item[],
        )
        const statusesByFolder = folders.map((folder) =>
            folder.feeds.map((feed) => {
                const data = api.getFeedSnapshot(feed.url)
                return {
                    id: feed.id,
                    name: feed.name,
                    url: feed.url,
                    pending: feeds.pending(feed.url),
                    requested: feeds.requested(feed.url),
                    nextAt: feeds.nextAt(feed.url, timestamp),
                    attemptedAt: data?.attemptedAt ?? null,
                    checkedAt: data?.checkedAt ?? null,
                    newAt: data?.newAt ?? null,
                    error:
                        data?.error ||
                        (feeds.failed(feed.url)
                            ? 'Не удалось обновить ленту.'
                            : ''),
                }
            }),
        )
        const columns: Column[] = folders.map((folder, i) => ({
            key: `folder:${folder.id}`,
            title: folder.name,
            loading: statusesByFolder[i].some((feed) => feed.pending),
            recommended: false,
            hasFeeds: !!folder.feeds.length,
            cards: folderItems[i].slice(0, MAX_ITEMS_PER_FOLDER).map(card),
            hasErrors: statusesByFolder[i].some((feed) => !!feed.error),
        }))
        if (state.settings.showRecommendedColumn && folders.length) {
            // Don't pin an untrained order while a mature profile is being
            // restored for the first time. Cached models are usable immediately.
            const warmingUp =
                !!repository &&
                !trainingFailed &&
                !state.modelState.modelArtifacts?.trainedAt &&
                !state.modelState.publishedModelArtifacts
                    ?.totalLabeledSamples &&
                state.modelState.interactionLog.length >=
                    MODEL_MIN_SAMPLES_FOR_PERCENT
            selection = selectRecommendations(
                selection,
                warmingUp ? [] : folderItems.flat(),
                state,
                api,
                timestamp,
                reactions,
                signals,
            )
            if (!session || session.displayed.items.length || !feeds.busy)
                session = readingSession(session, selection, state)
            const {
                reasons,
                items,
                related,
                learning: learningNotice,
            } = session.displayed
            const hiddenEvents = selection.result.hiddenEvents
            columns.unshift({
                key: 'recommended',
                title: 'Рекомендуемое',
                loading: feeds.busy || warmingUp,
                recommended: true,
                updateAvailable: session.updateAvailable,
                newRecommendations: session.pending.filter(
                    (item) => !api.isItemVisited(itemKey(item)),
                ).length,
                hasFeeds: folders.some((folder) => folder.feeds.length),
                hasErrors: false,
                learning: learningNotice,
                cards: items.flatMap((item) => {
                    const group = [item, ...(related.get(item) ?? [])]
                    if (
                        group.some(
                            (other) => reactions.get(itemKey(other)) === 'seen',
                        )
                    )
                        return []
                    const [lead, ...others] = group.filter(
                        (other) =>
                            !api.isItemDismissed(itemKey(other)) &&
                            (!hiddenEvents.size ||
                                !hiddenEvents.has(articleKey(other.link))),
                    )
                    if (!lead) return []
                    return [
                        {
                            ...card(lead),
                            reasons: reasons.get(lead) ?? [
                                'Другой источник об этом же событии.',
                            ],
                            related: others.map(card),
                        },
                    ]
                }),
            })
        } else session = selection = undefined
        return {
            reactions,
            feedbackGeneration: state.predictionGeneration,
            persistenceError,
            sync: syncState,
            predictionHistory,
            trainingFailed,
            semantics: {...semanticState, check: shadow?.check},
            folders,
            settings: {
                ...state.settings,
                blockedTitlePhrases: [...state.settings.blockedTitlePhrases],
            } as Settings,
            columns,
            lastUpdated: state.lastUpdated,
            feedStatuses: statusesByFolder.flat(),
            offline: !isOnline(),
            refreshing: feeds.busy,
            feedCacheError: feeds.cacheError,
            now: timestamp,
        }
    }
    function publish() {
        if (disposed) return
        beforeUpdate.forEach((fn) => fn())
        view = snapshot()
        store.set(view)
    }
    function change<T>(
        fn: () => T | Promise<T>,
        failure = undefined as T,
    ): Promise<T> {
        if (disposed) throw new Error('Controller disposed')
        return (async () => {
            try {
                const result = await fn()
                persistenceError = ''
                publish()
                schedule()
                return result
            } catch {
                persistenceError =
                    'Не удалось сохранить изменения на устройстве. Проверьте свободное место и повторите действие.'
                publish()
                return failure
            }
        })()
    }
    async function persist(
        commands: ReturnType<typeof command> | ReturnType<typeof command>[],
        legacy: () => unknown,
    ) {
        if (repository) await repository.dispatch(commands)
        else legacy()
    }
    function forecast(
        snapshot: PredictionSnapshot,
        context: PredictionContext,
    ): ClickForecast {
        const result = shadow?.predict(snapshot, context)
        if (result && !semanticState.trialError) return result
        const bMissingReason = !api.getState().settings.semanticEnabled
            ? 'semantic-disabled'
            : semantics?.status === 'error'
              ? 'encoder-error'
              : 'encoder-not-ready'
        return {
            predictions: {a1: null, b: null},
            versions:
                activeTrial && bMissingReason !== 'semantic-disabled'
                    ? {trial: activeTrial.id, encoder: activeTrial.encoder}
                    : {},
            bMissingReason,
        }
    }
    function signal(
        kind: string,
        card: Card,
        context: Record<string, unknown> = {},
    ) {
        const {
            recordedAt,
            snapshot,
            context: frozen,
        } = captureSignal(kind, card, context, now())
        const {predictions, versions, bMissingReason} = forecast(
            snapshot,
            frozen,
        )
        return command('item.signal', {
            signal: kind,
            itemKey: card.itemKey,
            recordedAt,
            snapshot,
            context: {...frozen, ...(bMissingReason ? {bMissingReason} : {})},
            predictions: {legacy: null, ...predictions},
            versions: {legacy: 2, interest: MODEL_VERSION, ...versions},
            profileId: repository?.profile.learnerId,
            deviceId: repository?.profile.deviceId,
            generation: repository?.profile.generation,
            expected: repository?.readVersion(card.itemKey),
        })
    }
    const unsubscribeCloud = cloud?.state.subscribe((next) => {
        syncState = next
        publish()
    })
    const unsubscribeRepository = repository?.subscribe(() => {
        const next = repository.state
        const replaced = view.feedbackGeneration !== next.predictionGeneration
        if (replaced) {
            cancelRequests()
            trainingFailed = false
            shadow?.reset()
            activeTrial = undefined
            semanticState.trialError = false
            signals = undefined
            void clearTrial(repository.database, repository.profile).catch(
                () => {},
            )
        }
        if (shadow && !next.settings.semanticEnabled) {
            stopShadow()
            semantics?.stop()
        }
        api.hydrateState(next)
        learning?.prepare()
        feeds.reconcile(view.folders, replaced)
        publish()
        schedule()
    })
    function schedule() {
        clearTimeout(timer)
        if (
            disposed ||
            !clock ||
            feeds.restoring ||
            pageHidden() ||
            !isOnline() ||
            !view.settings.autoRefreshFeeds
        )
            return
        const timestamp = now()
        let next = Infinity
        for (const {url} of view.feedStatuses) {
            if (!feeds.pending(url))
                next = Math.min(next, feeds.nextAt(url, timestamp) ?? Infinity)
        }
        if (Number.isFinite(next))
            timer = setTimeout(wakeup, Math.max(0, next - timestamp))
    }
    function wakeup() {
        if (disposed) return
        if (
            clock &&
            !feeds.restoring &&
            !pageHidden() &&
            isOnline() &&
            view.settings.autoRefreshFeeds
        ) {
            const timestamp = now()
            const targets = new Set<string>()
            const folders = [...view.folders].sort(
                (a, b) =>
                    Number(visibleFolders.has(b.id)) -
                    Number(visibleFolders.has(a.id)),
            )
            for (const folder of folders) {
                for (const {url} of folder.feeds) {
                    const due = feeds.nextAt(url, timestamp)
                    if (due !== null && due <= timestamp && !feeds.pending(url))
                        targets.add(url)
                }
            }
            if (targets.size) void feeds.automatic(targets)
        }
        schedule()
    }
    function cancelRequests() {
        requests.abort()
        requests = new AbortController()
        generation += 1
        feeds.cancel()
        shown.clear()
        session = selection = undefined
    }
    function refresh() {
        return disposed ? Promise.resolve() : feeds.refresh()
    }
    function online() {
        feeds.online()
        wakeup()
    }
    function offline() {
        clearTimeout(timer)
        publish()
    }
    function pageHidden() {
        return host?.document.visibilityState === 'hidden'
    }
    function updateSignals() {
        const target = shadow
        signals = target ? (item, time) => target.signal(item, time) : undefined
        publish()
    }
    function stopShadow(preserveSession = false) {
        semanticRun++
        shadow?.dispose()
        shadow = undefined
        if (!preserveSession) {
            activeTrial = undefined
            semanticState.trialError = false
            if (signals) session = undefined
        }
        signals = undefined
        selection = undefined
    }
    async function prepareShadowItems() {
        const current = generation
        const target = shadow
        if (!target || pageHidden()) return
        const job = ++vectorJob
        let changed = false
        try {
            const items = view.folders
                .flatMap((folder) => api.getFolderItems(folder) as Item[])
                .sort(
                    (a, b) =>
                        (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0),
                )
                .slice(0, 400)
            for (const item of items) {
                if (
                    disposed ||
                    current !== generation ||
                    job !== vectorJob ||
                    target !== shadow ||
                    pageHidden()
                )
                    return
                if (target.hasVector(item)) continue
                if (await target.prepareItem(item)) changed = true
            }
        } finally {
            if (
                changed &&
                !disposed &&
                current === generation &&
                target === shadow
            )
                updateSignals()
        }
    }
    async function refreshShadow() {
        if (
            !shadow ||
            !predictions ||
            shadowPreparing === shadow ||
            pageHidden()
        )
            return
        const target = shadow
        const current = generation
        shadowPreparing = target
        try {
            const data = await predictions.exportData()
            if (target !== shadow || disposed || current !== generation) return
            const before = target.check
            const recovering = semanticState.trialError
            await target.prepare(data.observations, now())
            if (target !== shadow || disposed || current !== generation) return
            activeTrial = target.trial
            semanticState.trialError = false
            if (
                recovering ||
                !signals ||
                !!before?.passed !== !!target.check?.passed
            )
                updateSignals()
            else if (before !== target.check) publish()
            void prepareShadowItems()
        } catch {
            // A missing history must never grant or prolong approval.
            if (target === shadow && current === generation && !disposed) {
                target.reset()
                semanticState.trialError = true
                updateSignals()
                void prepareShadowItems()
            }
        } finally {
            if (shadowPreparing === target) shadowPreparing = undefined
        }
    }
    async function enableSemantics() {
        if (!semantics || disposed) return
        const current = generation
        const run = ++semanticRun
        try {
            if (repository) {
                // Account for qualified views while the encoder loads or fails.
                const stored = await loadTrial(
                    repository.database,
                    repository.profile,
                    now(),
                ).catch(() => undefined)
                if (disposed || current !== generation || run !== semanticRun)
                    return
                activeTrial = stored
            }
            await semantics.start()
            if (
                disposed ||
                current !== generation ||
                run !== semanticRun ||
                semantics.status !== 'ready'
            )
                return
            if (repository)
                await repository.updateLocal({semanticEnabled: true})
            else api.setSemanticEnabled(true)
            const {createShadowPredictions} =
                await import('./shadow-predictions.ts')
            if (
                disposed ||
                current !== generation ||
                run !== semanticRun ||
                semantics.status !== 'ready'
            )
                return
            shadow?.dispose()
            shadow = createShadowPredictions({
                initialTrial: activeTrial,
                saveTrial(trial, previousId) {
                    if (repository)
                        return claimTrial(
                            repository.database,
                            repository.profile,
                            trial,
                            previousId,
                            now(),
                        )
                },
                embed: (text) => semantics!.embed(text),
            })
            await refreshShadow()
            publish()
        } catch {
            if (
                !disposed &&
                current === generation &&
                run === semanticRun &&
                semantics.status !== 'error'
            ) {
                semanticState.trialError = true
                publish()
            }
        }
    }
    function restartPredictions() {
        stopShadow()
        semantics?.stop()
        try {
            if (predictions) predictions.start(api.ensurePredictionGeneration())
        } catch {
            predictionHistory = 'error'
            publish()
        }
    }
    function start() {
        if (!host || disposed || clock) return
        semantics = createSemantics({
            onStatus(status) {
                if (status === 'error') stopShadow(true)
                semanticState = {...semanticState, status}
                publish()
            },
            onProgress(progress) {
                semanticState = {...semanticState, ...progress}
                if (
                    now() - lastSemanticProgress >= 200 ||
                    progress.loaded >= progress.total
                ) {
                    lastSemanticProgress = now()
                    publish()
                }
            },
        })
        predictions = createPredictions({
            now,
            ...(repository
                ? {storageFactory: repositoryPredictionStorage(repository, now)}
                : {}),
            forecast,
            onStatus(status) {
                predictionHistory = status
                publish()
            },
        })
        restartPredictions()
        learning?.prepare()
        if (api.getState().settings.semanticEnabled)
            void semantics
                .isCached()
                .then((cached) => {
                    if (cached && !disposed) void enableSemantics()
                })
                .catch(() => {})
        for (const name of ['focus', 'pageshow'] as const)
            host.addEventListener(name, wakeup)
        host.addEventListener('online', online)
        host.addEventListener('offline', offline)
        host.document.addEventListener('visibilitychange', wakeup)
        clock = setInterval(() => {
            learning?.prepare()
            predictions?.tick()
            void refreshShadow()
            if (api.prepareView()) publish()
            else if (!disposed) {
                view = {...view, now: now()}
                store.set(view)
            }
        }, 60000)
        void feeds.start().then(wakeup)
    }
    return {
        state: readonly(store),
        start,
        refresh,
        retryFeeds: feeds.retry,
        retryLearning() {
            trainingFailed = false
            learning?.retry()
            publish()
        },
        columnVisibility(key: string, visible: boolean) {
            const id = key.slice('folder:'.length)
            if (visible) visibleFolders.add(id)
            else visibleFolders.delete(id)
        },
        acceptRecommendations() {
            session = selection = undefined
            publish()
        },
        beforeUpdate(fn: () => void) {
            beforeUpdate.add(fn)
            return () => {
                beforeUpdate.delete(fn)
            }
        },
        createFolder(name: string) {
            return change(async () => {
                const id = crypto.randomUUID()
                if (repository)
                    await repository.dispatch(
                        command('folder.create', {id, name: name.trim()}),
                    )
                else {
                    api.createFolder(name.trim())
                    return api.getState().folders.at(-1)?.id as string
                }
                return id
            })
        },
        updateFolder(id: string, name: string) {
            return change(
                async () => {
                    if (!repository)
                        return api.updateFolder({folderId: id, name})
                    await repository.dispatch(
                        command('folder.patch', {id, name}),
                    )
                    return {ok: true}
                },
                {ok: false},
            )
        },
        removeFolder(id: string) {
            return change(async () => {
                await persist(command('folder.delete', {id}), () =>
                    api.removeFolder(id),
                )
            })
        },
        reorder(ids: string[]) {
            return change(
                async () => {
                    if (!repository) return api.reorderFolders(ids)
                    const current = view.folders.map((f) => f.id)
                    if (
                        ids.length !== current.length ||
                        new Set(ids).size !== ids.length ||
                        ids.some((id) => !current.includes(id))
                    )
                        return {ok: false}
                    const moves = []
                    for (let i = ids.length - 1; i >= 0; i--) {
                        const beforeId = ids[i + 1] || null
                        const index = current.indexOf(ids[i])
                        if (
                            current[index + 1] === beforeId ||
                            (beforeId === null && index === current.length - 1)
                        )
                            continue
                        moves.push(
                            command('folder.move', {id: ids[i], beforeId}),
                        )
                        current.splice(index, 1)
                        current.splice(
                            beforeId === null
                                ? current.length
                                : current.indexOf(beforeId),
                            0,
                            ids[i],
                        )
                    }
                    await repository.dispatch(moves)
                    return {ok: true}
                },
                {ok: false},
            )
        },
        async addFeed(input: FeedInput): Promise<Result> {
            if (!repository) {
                try {
                    return await change(
                        async () => {
                            const result = await api.addFeed({
                                ...input,
                                signal: requests.signal,
                            })
                            if (result.ok) void refresh()
                            return result
                        },
                        {ok: false},
                    )
                } catch {
                    return {ok: false, error: 'Не удалось добавить подписку.'}
                }
            }
            const current = generation
            const url = normalizeHttpUrl(
                input.url.includes('://') ? input.url : normalizeUrl(input.url),
            )
            if (!url || !input.name.trim())
                return {
                    ok: false,
                    error: 'Укажите название и корректный HTTP(S) URL.',
                }
            const validation = await api.validateFeedUrl(url, requests.signal)
            if (!validation.ok) return validation
            if (disposed || current !== generation)
                return {ok: false, error: 'Добавление отменено.'}
            return change<Result>(
                async () => {
                    feeds.prepare(url, validation.items!)
                    try {
                        await repository.dispatch(
                            command('subscription.create', {
                                id: crypto.randomUUID(),
                                folderId: input.folderId,
                                name: input.name,
                                url,
                            }),
                        )
                    } finally {
                        feeds.forget(url)
                    }
                    return {ok: true}
                },
                {ok: false, error: 'Не удалось сохранить подписку.'},
            )
        },
        async updateFeed(input: FeedInput & {feedId: string}): Promise<Result> {
            const raw = input.url.trim()
            const url = normalizeHttpUrl(
                raw.includes('://') ||
                    /^(mailto|javascript|data|file):/i.test(raw)
                    ? raw
                    : normalizeUrl(raw),
            )
            if (!input.name.trim() || !url)
                return {
                    ok: false,
                    error: 'Укажите название подписки и корректный HTTP(S) URL.',
                }
            return change<Result>(
                async () => {
                    if (!repository) return api.updateFeed({...input, url})
                    const previous = view.folders
                        .flatMap((f) => f.feeds)
                        .find((f) => f.id === input.feedId)
                    if (!previous) return {ok: false}
                    const changes: Record<string, unknown> = {}
                    if (previous.name !== input.name.trim())
                        changes.name = input.name.trim()
                    if (previous.url !== url) changes.url = url
                    if (Object.keys(changes).length)
                        await repository.dispatch(
                            command('subscription.patch', {
                                id: input.feedId,
                                changes,
                            }),
                        )
                    return {ok: true, urlChanged: previous.url !== url}
                },
                {ok: false, error: 'Не удалось сохранить подписку.'},
            )
        },
        removeFeed(folderId: string, feedId: string) {
            return change(async () => {
                await persist(
                    command('subscription.delete', {id: feedId}),
                    () => api.removeFeed(folderId, feedId),
                )
            })
        },
        favorite(folderId: string, feedId: string, isFavorite: boolean) {
            return change(() =>
                persist(
                    command('subscription.patch', {
                        id: feedId,
                        changes: {isFavorite},
                    }),
                    () => api.setFeedFavorite({folderId, feedId, isFavorite}),
                ),
            )
        },
        refreshMode(mode: string) {
            return change(async () => {
                const enabled = mode !== 'manual'
                const commands = [
                    command('preference.set', {
                        key: 'autoRefreshFeeds',
                        value: enabled,
                    }),
                ]
                if (enabled)
                    commands.push(
                        command('preference.set', {
                            key: 'refreshInterval',
                            value: mode,
                        }),
                    )
                await persist(commands, () =>
                    api.setAutoRefreshFeeds(
                        enabled,
                        enabled ? mode : undefined,
                    ),
                )
            })
        },
        setting(
            key: keyof Omit<
                Settings,
                'blockedTitlePhrases' | 'semanticEnabled' | 'refreshInterval'
            >,
            enabled: boolean,
        ) {
            return change(async () => {
                await persist(
                    command('preference.set', {key, value: enabled}),
                    () => {
                        if (key === 'autoMarkReadOnScroll')
                            api.setAutoMarkReadOnScroll(enabled)
                        else if (key === 'autoRefreshFeeds')
                            api.setAutoRefreshFeeds(enabled)
                        else api.setShowRecommendedColumn(enabled)
                    },
                )
                wakeup()
            })
        },
        filter(phrases: string[]) {
            return change(async () => {
                const values = [
                    ...new Map(
                        phrases
                            .map(
                                (p) =>
                                    [p.trim().toLowerCase(), p.trim()] as const,
                            )
                            .filter(([key]) => key),
                    ).values(),
                ]
                const commands = values.map((phrase) =>
                    command('phrase.set', {phrase, enabled: true}),
                )
                for (const phrase of view.settings.blockedTitlePhrases)
                    if (
                        !values.some(
                            (v) => v.toLowerCase() === phrase.toLowerCase(),
                        )
                    )
                        commands.push(
                            command('phrase.set', {phrase, enabled: false}),
                        )
                await persist(commands, () =>
                    api.setBlockedTitlePhrases(values),
                )
                return [...api.getState().settings.blockedTitlePhrases]
            }, [...view.settings.blockedTitlePhrases])
        },
        read(keys: string[], visited = true, origin = 'manual') {
            const unique = [...new Set(keys)]
            return change(() => {
                // A single event may contain many stories. Commit the whole
                // action together, within the per-command sync limit.
                const commands = []
                for (let i = 0; i < unique.length; i += 200) {
                    commands.push(
                        command('read.set', {
                            items: unique.slice(i, i + 200).map((key) => ({
                                key,
                                expected: repository?.readVersion(key),
                            })),
                            value: visited,
                            origin,
                        }),
                    )
                }
                return persist(commands, () =>
                    visited
                        ? api.markItemsVisited(unique)
                        : api.unmarkItemsVisited(unique),
                )
            })
        },
        open(card: Card, context: Record<string, unknown> = {}) {
            if (!normalizeHttpUrl(card.link)) return Promise.resolve()
            const cmd = signal('click', card, context)
            if (!repository) predictions?.record('click', card, context)
            return change(() =>
                persist(cmd, () => {
                    api.markItemsVisited([card.itemKey])
                    api.registerFeedItemClick(card)
                }),
            )
        },
        react(card: Card, reaction: Reaction | 'clear', expected?: Reaction) {
            const cmd = signal(reaction, card)
            if (reaction === 'seen' && session) {
                for (const [lead, others] of session.displayed.related) {
                    const group = [lead, ...others]
                    if (!group.some((item) => itemKey(item) === card.itemKey))
                        continue
                    // Keep the event payload bounded for sync. Later reports
                    // are still compared with the saved headline and date.
                    cmd.payload.snapshot.seenMembers = group
                        .filter((item) => itemKey(item) !== card.itemKey)
                        .slice(0, 128)
                        .map((item) => eventMember(item.link))
                    break
                }
            }
            if (expected) cmd.payload.expectedReaction = expected
            return change(async () => {
                if (repository) await repository.dispatch(cmd)
                else {
                    if (!api.setFeedItemReaction(card, reaction))
                        throw new Error('Cannot save feedback')
                    if (reaction === 'dismiss')
                        predictions?.record('dismiss', card)
                }
                return true
            }, false)
        },
        impression(card: Card, context: Record<string, unknown> = {}) {
            const key = card.itemKey
            if (
                disposed ||
                shown.has(key) ||
                (api.getState().clickedItemKeys as string[]).includes(key) ||
                api.isItemDismissed(key)
            )
                return
            shown.add(key)
            if (shown.size > MAX_MODEL_EVENTS)
                shown.delete(shown.values().next().value!)
            if (!repository) {
                api.registerFeedItemImpressions(card)
                predictions?.record('exposure', card, context)
                return
            }
            // Two projections of a single qualified view, committed atomically
            // using the existing sync protocol, including for older profiles.
            const exposure = signal('exposure', card, context)
            const impression = command('item.signal', {
                ...exposure.payload,
                signal: 'impression',
            })
            const current = generation
            void change(async () => {
                try {
                    await repository.dispatch(() =>
                        current === generation &&
                        repository.profile.generation ===
                            exposure.payload.generation
                            ? [impression, exposure]
                            : [],
                    )
                } catch (error) {
                    if (current === generation) shown.delete(key)
                    throw error
                }
            })
        },
        enableSemantics,
        async disableSemantics() {
            stopShadow()
            semantics?.stop()
            if (repository)
                await repository.updateLocal({semanticEnabled: false})
            else api.setSemanticEnabled(false)
            publish()
        },
        async clearSemanticFiles() {
            stopShadow()
            if (repository)
                await repository.updateLocal({semanticEnabled: false})
            else api.setSemanticEnabled(false)
            if (repository)
                await clearTrial(repository.database, repository.profile)
            await semantics?.clearCache()
            semanticState = {
                ...semanticState,
                status: 'off',
                loaded: 0,
                total: SEMANTIC_DOWNLOAD_BYTES,
            }
            publish()
        },
        async prepareTransfer() {
            if (!repository || disposed) throw new Error('Профиль недоступен')
            const file = await repository.prepareTransfer(now())
            if (disposed) throw new Error('Профиль изменился')
            return file
        },
        async checkTransfer(text: string) {
            if (!repository || disposed) throw new Error('Профиль недоступен')
            return repository.checkTransfer(JSON.parse(text))
        },
        async exportBackup() {
            await repository?.flush()
            await learning?.flush()
            const data = api.exportState()
            // The durable repository is authoritative, even when background
            // prediction maintenance failed or has not started yet.
            const archive = repository?.observations()
            const profileId = repository?.profile.learnerId
            const predictionData = repository
                ? {
                      schemaVersion: 1,
                      profileId: profileId!,
                      observations: archive!.filter(
                          (row) => row.profileId === profileId,
                      ),
                  }
                : await predictions?.exportData()
            if (!predictionData) return data
            let evaluation = null
            let evaluationError: string | undefined
            try {
                const exportedAt = now()
                const {evaluateShadowPredictions} =
                    await import('../scripts/click-calibration.js')
                evaluation = evaluateShadowPredictions(
                    predictionData.observations,
                    exportedAt,
                )
            } catch {
                // Derived diagnostics must never prevent a lossless backup.
                evaluationError =
                    'Не удалось подготовить отчёт. Сохранённые наблюдения включены в экспорт.'
            }
            return {
                ...data,
                ...(repository ? {version: 2, predictionArchive: archive} : {}),
                predictionData: {
                    ...predictionData,
                    evaluation,
                    semanticCheck: shadow?.check ?? null,
                    ...(evaluationError ? {evaluationError} : {}),
                },
            }
        },
        async importBackup(
            input: string | Pick<File, 'text'>,
        ): Promise<Result> {
            const requestGeneration = generation
            const expectedVersion = repository?.profile.version
            const text = typeof input === 'string' ? input : await input.text()
            if (disposed) return {ok: false, error: 'Приложение закрыто.'}
            if (
                generation !== requestGeneration ||
                repository?.profile.version !== expectedVersion
            )
                return {
                    ok: false,
                    error: 'Профиль изменился за время чтения файла. Проверьте данные и повторите импорт.',
                }
            if (repository) {
                let parsed: unknown
                try {
                    parsed = JSON.parse(text)
                } catch {
                    return {
                        ok: false,
                        error: 'Файл не содержит корректный JSON.',
                    }
                }
                if (repository.profile.userId)
                    return {
                        ok: false,
                        error: 'Для замены импортом сначала отключите синхронизацию на этом устройстве.',
                    }
                return change<Result>(
                    async () => {
                        await repository.replaceGuest(parsed, expectedVersion)
                        restartPredictions()
                        return {ok: true}
                    },
                    {
                        ok: false,
                        error: 'Не удалось проверить или сохранить импортируемые данные. Текущие данные сохранены.',
                    },
                )
            }
            let parsed
            try {
                parsed = JSON.parse(text)
            } catch {
                return {ok: false, error: 'Файл не содержит корректный JSON.'}
            }
            try {
                if (parsed?.predictionData) {
                    if (!predictions) throw new Error('Storage unavailable')
                    parsed.predictionGeneration = await predictions.stageImport(
                        parsed.predictionData,
                    )
                } else if (parsed && typeof parsed === 'object') {
                    delete parsed.predictionGeneration
                }
            } catch {
                return {
                    ok: false,
                    error: 'Не удалось проверить или сохранить историю прогнозов. Текущие данные сохранены.',
                }
            }
            if (disposed || requestGeneration !== generation) {
                if (parsed?.predictionGeneration)
                    await predictions?.discardImport(
                        parsed.predictionGeneration,
                    )
                return {
                    ok: false,
                    error: 'Данные изменились во время импорта. Повторите импорт.',
                }
            }
            const result = await this.importJson(JSON.stringify(parsed))
            if (!result.ok && parsed?.predictionGeneration)
                await predictions?.discardImport(parsed.predictionGeneration)
            return result
        },
        hideFeedCacheError() {
            feeds.hideCacheError()
            publish()
        },
        exportJson() {
            return api.exportState()
        },
        async importJson(text: string): Promise<Result> {
            let parsed: unknown
            try {
                parsed = JSON.parse(text)
            } catch {
                return {ok: false, error: 'Файл не содержит корректный JSON.'}
            }
            if (
                !parsed ||
                typeof parsed !== 'object' ||
                !Array.isArray(
                    (parsed as {data?: {folders?: unknown}; folders?: unknown})
                        .data?.folders ??
                        (parsed as {folders?: unknown}).folders,
                )
            )
                return {
                    ok: false,
                    error: 'Выберите файл экспорта Start. с колонками и подписками.',
                }
            const result = await change(() => {
                const imported = api.importState(parsed)
                if (!imported.ok)
                    return {
                        ok: false,
                        error:
                            imported.error === 'storage'
                                ? 'Не удалось сохранить данные на устройстве. Возможно, хранилище заполнено или недоступно. Текущие данные сохранены. Освободите место и повторите импорт.'
                                : 'Не удалось импортировать данные.',
                    }
                cancelRequests()
                restartPredictions()
                return imported
            })
            if (result.ok) void refresh()
            return result
        },
        async reset() {
            cancelRequests()
            await change(async () => {
                if (repository?.profile.userId && cloud)
                    await cloud.resetProfile()
                else if (repository)
                    await repository.replaceGuest({folders: []})
                else api.resetState()
            })
            restartPredictions()
        },
        createSyncProfile(phrase: string) {
            return (
                cloud?.createProfile(phrase) ||
                Promise.resolve({
                    ok: false,
                    error: 'Синхронизация не настроена.',
                })
            )
        },
        connectSyncProfile(phrase: string) {
            return (
                cloud?.connectProfile(phrase) ||
                Promise.resolve({
                    ok: false,
                    error: 'Синхронизация не настроена.',
                })
            )
        },
        disconnectSync() {
            return cloud?.disconnect()
        },
        syncNow() {
            return cloud?.synchronize()
        },
        deleteSyncProfile() {
            return cloud?.deleteProfile()
        },
        hidePersistenceError() {
            persistenceError = ''
            publish()
        },
        dispose() {
            if (disposed) return
            disposed = true
            unsubscribeCloud?.()
            unsubscribeRepository?.()
            learning?.dispose()
            predictions?.dispose()
            shadow?.dispose()
            semantics?.dispose()
            cancelRequests()
            clearTimeout(timer)
            clearInterval(clock)
            beforeUpdate.clear()
            if (host) {
                for (const name of ['focus', 'pageshow'] as const)
                    host.removeEventListener(name, wakeup)
                host.removeEventListener('online', online)
                host.removeEventListener('offline', offline)
                host.document.removeEventListener('visibilitychange', wakeup)
            }
        },
    }
}
export type AppController = ReturnType<typeof createAppController>
