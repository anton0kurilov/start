import {timing} from '../feeds/schedule.js'
import {recentItems} from '../feeds/recent.js'
import {hidesItem, isReaction} from './reactions.js'
import {
    CORS_PROXY,
    DEFAULT_SETTINGS,
    FETCH_TIMEOUT,
    MODEL_SYNC_INTERVAL_MS,
} from './constants.js'
import {
    appendModelEvent,
    buildModelItemSnapshot,
    hasPendingWeakNegativeTransitions,
    isCalibrationReadyForApproximateDisplay,
    isCalibrationReadyForDisplay,
    predictModelProbability,
    rebuildModelState,
    resolveAgeBucket,
} from './model-state.js'
import {loadState, saveState, clearState, usesRepository} from './storage.js'
import {
    createId,
    decodeHtmlEntities,
    normalizeHttpUrl,
    normalizeUrl,
} from './utils.js'
import * as stateNormalizers from './state-normalizers.js'

let state = loadState()
let visitedItemKeysSet = new Set(state.visitedItemKeys || [])
let clickedItemKeysSet = new Set(state.clickedItemKeys || [])
let dismissedItemKeysSet = new Set()
let impressedItemKeysSet = new Set()
const feedItems = new Map()
const snapshots = new Map()
let contentGeneration = 0
// Baseline-relative score: ~0.5 means normal, ~0.66 means strong lift.
const USEFULNESS_HIGH_THRESHOLD = 0.66
const USEFULNESS_MEDIUM_THRESHOLD = 0.42
const USEFULNESS_DEFAULT_BASELINE = 0.12
const USEFULNESS_MIN_BASELINE = 0.04
const USEFULNESS_MAX_BASELINE = 0.4
// Compare inferred interest with the reader's weighted baseline.
const USEFULNESS_LOG_ODDS_SCALE = 1.1
const CLICKED_ITEM_USEFULNESS_SCORE = 0.91
let lastModelSyncCheckAt = 0

refreshModelInteractionIndexes()
synchronizeModelState(true)

// Explicit application preparation keeps selectors free of writes/training.
export function prepareView() {
    return synchronizeModelStateIfNeeded()
}

export function getState() {
    return state
}

// The repository owns durable state. RSS content remains local and survives
// read/settings changes; only removed or changed sources invalidate requests.
export function hydrateState(next) {
    const sameGeneration =
        state.predictionGeneration === next.predictionGeneration
    if (!sameGeneration) clearFeedContent()
    const previousFeeds = new Map(
        state.folders.flatMap((f) => f.feeds).map((f) => [f.id, f]),
    )
    const nextFeeds = next.folders.flatMap((f) => f.feeds)
    const urls = new Set(nextFeeds.map((feed) => feed.url))
    for (const url of snapshots.keys())
        if (!urls.has(url)) snapshots.delete(url)
    for (const feed of nextFeeds) {
        const previous = previousFeeds.get(feed.id)
        if (feed.url !== previous?.url || feed.name !== previous?.name) {
            feedItems.delete(feed.id)
            const snapshot = snapshots.get(feed.url)
            if (snapshot) attach(feed, snapshot)
        }
        previousFeeds.delete(feed.id)
    }
    for (const id of previousFeeds.keys()) feedItems.delete(id)
    const changedHistory =
        state.modelState.interactionLog !== next.modelState.interactionLog
    const modelState = sameGeneration
        ? {...state.modelState, interactionLog: next.modelState.interactionLog}
        : next.modelState
    state = {
        ...next,
        modelState,
        lastUpdated: latestSuccess(),
    }
    visitedItemKeysSet = new Set(state.visitedItemKeys)
    clickedItemKeysSet = new Set(state.clickedItemKeys)
    refreshModelInteractionIndexes()
    if (changedHistory || !sameGeneration) synchronizeModelState(true)
}

export async function validateFeedUrl(url, signal) {
    try {
        const parsed = parseFeed(await fetchFeedText(url, signal), url)
        return {ok: true, items: dedupeItems(parsed.items)}
    } catch (error) {
        return {
            ok: false,
            error: `Не удалось проверить ленту: ${formatFeedError(error)}.`,
        }
    }
}

export function ensurePredictionGeneration() {
    if (state.predictionGeneration) return state.predictionGeneration
    const predictionGeneration = createId()
    const next = {...state, predictionGeneration}
    if (!saveState(next))
        throw new Error('Prediction profile could not be saved')
    state = next
    return predictionGeneration
}

export function createFolder(name) {
    state.folders.push({
        id: createId(),
        name,
        feeds: [],
    })
    saveState(state)
}

export function updateFolder({folderId, name}) {
    const folder = state.folders.find((item) => item.id === folderId)
    if (!folder) {
        return {ok: false}
    }

    const nextName = String(name || '').trim()
    if (!nextName) {
        return {ok: false}
    }

    if (folder.name === nextName) {
        return {ok: true}
    }

    folder.name = nextName
    saveState(state)
    return {ok: true}
}

export function reorderFolders(folderIds) {
    const foldersById = new Map(
        state.folders.map((folder) => [folder.id, folder]),
    )
    if (
        !Array.isArray(folderIds) ||
        folderIds.length !== state.folders.length ||
        new Set(folderIds).size !== folderIds.length ||
        folderIds.some((folderId) => !foldersById.has(folderId))
    ) {
        return {ok: false}
    }
    const folders = folderIds.map((folderId) => foldersById.get(folderId))
    if (folders.every((folder, index) => folder === state.folders[index])) {
        return {ok: true}
    }
    if (!saveState({...state, folders})) {
        return {ok: false}
    }
    state.folders = folders
    return {ok: true}
}

/** @param {{folderId:string, name:string, url:string, signal?:AbortSignal}} input */
export async function addFeed({folderId, name, url, signal}) {
    const generation = contentGeneration
    const nextName = String(name || '').trim()
    const rawUrl = String(url || '').trim()
    const nextUrl = normalizeHttpUrl(
        rawUrl.includes('://') ? rawUrl : normalizeUrl(rawUrl),
    )
    if (!nextName || !nextUrl) {
        return {
            ok: false,
            error: 'Укажите название подписки и корректный HTTP(S) URL.',
        }
    }
    if (!state.folders.some((folder) => folder.id === folderId)) {
        return {ok: false, error: 'Выберите существующую колонку.'}
    }

    try {
        const xmlText = await fetchFeedText(nextUrl, signal)
        parseFeed(xmlText, nextUrl)
    } catch (error) {
        const isInvalidFeed = ['INVALID_XML', 'INVALID_FEED'].includes(
            error?.code,
        )
        return {
            ok: false,
            error: isInvalidFeed
                ? 'По этой ссылке нет корректной RSS- или Atom-ленты.'
                : `Не удалось проверить ленту: ${formatFeedError(error)}. Попробуйте ещё раз.`,
        }
    }

    if (signal?.aborted || generation !== contentGeneration)
        return {ok: false, error: 'Добавление отменено.'}
    const folder = state.folders.find((item) => item.id === folderId)
    if (!folder) {
        return {ok: false, error: 'Выберите существующую колонку.'}
    }
    folder.feeds.push({
        id: createId(),
        name: nextName,
        url: nextUrl,
        isFavorite: false,
    })
    saveState(state)
    return {ok: true}
}

export function setFeedFavorite({folderId, feedId, isFavorite}) {
    const folder = state.folders.find((item) => item.id === folderId)
    const feed = folder?.feeds.find((item) => item.id === feedId)
    if (!feed) {
        return {ok: false}
    }

    const nextValue = Boolean(isFavorite)
    if (feed.isFavorite === nextValue) {
        return {ok: true}
    }

    feed.isFavorite = nextValue
    saveState(state)
    return {ok: true}
}

export function updateFeed({folderId, feedId, name, url}) {
    const folder = state.folders.find((item) => item.id === folderId)
    if (!folder) {
        return {ok: false, urlChanged: false}
    }

    const feed = folder.feeds.find((item) => item.id === feedId)
    if (!feed) {
        return {ok: false, urlChanged: false}
    }

    const nextName = String(name || '').trim()
    const nextUrl = normalizeUrl(url)
    if (!nextName || !nextUrl) {
        return {ok: false, urlChanged: false}
    }

    const nameChanged = feed.name !== nextName
    const urlChanged = feed.url !== nextUrl
    if (!nameChanged && !urlChanged) {
        return {ok: true, urlChanged: false}
    }

    feed.name = nextName
    feed.url = nextUrl

    if (urlChanged) {
        feedItems.delete(feedId)
        pruneSnapshots()
    } else if (nameChanged && feedItems.has(feedId)) {
        feedItems.set(
            feedId,
            (feedItems.get(feedId) || []).map((item) => ({
                ...item,
                source: nextName,
                feedId: feedId,
            })),
        )
    }

    saveState(state)
    return {ok: true, urlChanged}
}

export function removeFolder(folderId) {
    const folder = state.folders.find((item) => item.id === folderId)
    if (folder) {
        folder.feeds.forEach((feed) => {
            feedItems.delete(feed.id)
        })
    }
    state.folders = state.folders.filter((folder) => folder.id !== folderId)
    pruneSnapshots()
    saveState(state)
}

export function removeFeed(folderId, feedId) {
    const folder = state.folders.find((item) => item.id === folderId)
    if (!folder) {
        return
    }
    folder.feeds = folder.feeds.filter((feed) => feed.id !== feedId)
    feedItems.delete(feedId)
    pruneSnapshots()
    saveState(state)
}

export function resetState() {
    contentGeneration += 1
    clearState()
    state = loadState()
    visitedItemKeysSet = new Set(state.visitedItemKeys || [])
    clickedItemKeysSet = new Set(state.clickedItemKeys || [])
    feedItems.clear()
    snapshots.clear()
    refreshModelInteractionIndexes()
    synchronizeModelState(true)
}

export function exportState() {
    synchronizeModelStateIfNeeded(true)
    return {
        version: 1,
        exportedAt: new Date().toISOString(),
        folders: state.folders.map((folder) => ({
            id: folder.id,
            name: folder.name,
            feeds: folder.feeds.map((feed) => ({
                id: feed.id,
                name: feed.name,
                url: feed.url,
                isFavorite: Boolean(feed.isFavorite),
            })),
        })),
        lastUpdated: state.lastUpdated,
        settings: {
            ...DEFAULT_SETTINGS,
            ...(state.settings || {}),
        },
        clickedItemKeys: [...clickedItemKeysSet],
        visitedItemKeys: [...visitedItemKeysSet],
        dismissedItemKeys: [...dismissedItemKeysSet],
        modelState: state.modelState,
        ...(state.predictionGeneration
            ? {predictionGeneration: state.predictionGeneration}
            : {}),
    }
}

export function importState(rawState) {
    const normalized = normalizeImportedState(rawState)
    if (!normalized) {
        return {ok: false, error: 'invalid'}
    }
    if (!usesRepository()) rebuildModelState(normalized.modelState, Date.now())
    if (!saveState(normalized)) {
        return {ok: false, error: 'storage'}
    }
    contentGeneration += 1
    state = normalized
    visitedItemKeysSet = new Set(state.visitedItemKeys || [])
    clickedItemKeysSet = new Set(state.clickedItemKeys || [])
    feedItems.clear()
    snapshots.clear()
    refreshModelInteractionIndexes()
    lastModelSyncCheckAt = Date.now()
    return {ok: true, foldersCount: state.folders.length}
}

export function shouldAutoMarkReadOnScroll() {
    return Boolean(state.settings?.autoMarkReadOnScroll)
}

export function shouldAutoRefreshFeeds() {
    return Boolean(state.settings?.autoRefreshFeeds)
}

export function shouldShowRecommendedColumn() {
    return Boolean(state.settings?.showRecommendedColumn)
}

export function setAutoMarkReadOnScroll(isEnabled) {
    const nextValue = Boolean(isEnabled)
    const currentValue = Boolean(state.settings?.autoMarkReadOnScroll)
    if (currentValue === nextValue) {
        return
    }
    state.settings = {
        ...DEFAULT_SETTINGS,
        ...(state.settings || {}),
        autoMarkReadOnScroll: nextValue,
    }
    saveState(state)
}

export function setAutoRefreshFeeds(
    isEnabled,
    interval = state.settings?.refreshInterval,
) {
    const nextValue = Boolean(isEnabled)
    const currentValue = Boolean(state.settings?.autoRefreshFeeds)
    if (
        currentValue === nextValue &&
        state.settings?.refreshInterval === interval
    ) {
        return
    }
    state.settings = {
        ...DEFAULT_SETTINGS,
        ...(state.settings || {}),
        autoRefreshFeeds: nextValue,
        ...(interval && {refreshInterval: interval}),
    }
    saveState(state)
}

export function setShowRecommendedColumn(isEnabled) {
    const nextValue = Boolean(isEnabled)
    const currentValue = Boolean(state.settings?.showRecommendedColumn)
    if (currentValue === nextValue) {
        return
    }
    state.settings = {
        ...DEFAULT_SETTINGS,
        ...(state.settings || {}),
        showRecommendedColumn: nextValue,
    }
    saveState(state)
}

export function setBlockedTitlePhrases(phrases) {
    const nextPhrases = stateNormalizers.normalizeBlockedTitlePhrases(phrases)
    const currentPhrases = state.settings?.blockedTitlePhrases || []
    if (
        currentPhrases.length === nextPhrases.length &&
        currentPhrases.every((phrase, index) => phrase === nextPhrases[index])
    ) {
        return
    }
    state.settings = {
        ...DEFAULT_SETTINGS,
        ...(state.settings || {}),
        blockedTitlePhrases: nextPhrases,
    }
    saveState(state)
}

export function isItemVisited(itemKey) {
    const normalizedItemKey = stateNormalizers.normalizeItemKey(itemKey)
    if (!normalizedItemKey) {
        return false
    }
    return visitedItemKeysSet.has(normalizedItemKey)
}

export function isItemDismissed(itemKey) {
    const normalizedItemKey = stateNormalizers.normalizeItemKey(itemKey)
    if (!normalizedItemKey) {
        return false
    }
    return dismissedItemKeysSet.has(normalizedItemKey)
}

export function markItemsVisited(itemKeys) {
    const keys = Array.isArray(itemKeys) ? itemKeys : [itemKeys]
    let isChanged = false
    keys.forEach((itemKey) => {
        const normalizedItemKey = stateNormalizers.normalizeItemKey(itemKey)
        if (!normalizedItemKey || visitedItemKeysSet.has(normalizedItemKey)) {
            return
        }
        visitedItemKeysSet.add(normalizedItemKey)
        isChanged = true
    })
    if (!isChanged) {
        return
    }
    const normalizedVisitedKeys = stateNormalizers.normalizeVisitedItemKeys(
        Array.from(visitedItemKeysSet),
    )
    visitedItemKeysSet = new Set(normalizedVisitedKeys)
    state.visitedItemKeys = normalizedVisitedKeys
    saveState(state)
}

export function unmarkItemsVisited(itemKeys) {
    const keys = Array.isArray(itemKeys) ? itemKeys : [itemKeys]
    let isChanged = false
    keys.forEach((itemKey) => {
        const normalizedItemKey = stateNormalizers.normalizeItemKey(itemKey)
        if (!normalizedItemKey || !visitedItemKeysSet.has(normalizedItemKey)) {
            return
        }
        visitedItemKeysSet.delete(normalizedItemKey)
        isChanged = true
    })
    if (!isChanged) {
        return
    }
    const normalizedVisitedKeys = stateNormalizers.normalizeVisitedItemKeys(
        Array.from(visitedItemKeysSet),
    )
    visitedItemKeysSet = new Set(normalizedVisitedKeys)
    state.visitedItemKeys = normalizedVisitedKeys
    saveState(state)
}

export function registerFeedItemImpressions(itemsMeta) {
    const items = Array.isArray(itemsMeta) ? itemsMeta : [itemsMeta]
    let addedCount = 0

    items.forEach((itemMeta) => {
        const normalizedItemKey = stateNormalizers.normalizeItemKey(
            itemMeta?.itemKey,
        )
        if (
            !normalizedItemKey ||
            clickedItemKeysSet.has(normalizedItemKey) ||
            dismissedItemKeysSet.has(normalizedItemKey) ||
            impressedItemKeysSet.has(normalizedItemKey)
        ) {
            return
        }

        const didAppend = appendModelEvent(state.modelState, {
            type: 'impression',
            itemKey: normalizedItemKey,
            recordedAt: Date.now(),
            snapshot: buildModelItemSnapshot(itemMeta),
        })
        if (!didAppend) {
            return
        }
        addedCount += 1
        impressedItemKeysSet.add(normalizedItemKey)
    })

    if (!addedCount) {
        return 0
    }

    saveState(state)
    return addedCount
}

export function registerFeedItemClick(itemMeta) {
    const normalizedItemKey = stateNormalizers.normalizeItemKey(
        itemMeta?.itemKey,
    )
    if (
        !normalizedItemKey ||
        clickedItemKeysSet.has(normalizedItemKey) ||
        dismissedItemKeysSet.has(normalizedItemKey)
    ) {
        return false
    }

    clickedItemKeysSet.add(normalizedItemKey)
    const normalizedClickedKeys = stateNormalizers.normalizeClickedItemKeys(
        Array.from(clickedItemKeysSet),
    )
    clickedItemKeysSet = new Set(normalizedClickedKeys)
    state.clickedItemKeys = normalizedClickedKeys

    appendModelEvent(state.modelState, {
        type: 'click',
        itemKey: normalizedItemKey,
        recordedAt: Date.now(),
        snapshot: buildModelItemSnapshot(itemMeta),
    })

    synchronizeModelState(true)
    refreshModelInteractionIndexes()
    saveState(state)
    return true
}

export function setFeedItemReaction(itemMeta, type) {
    const itemKey = stateNormalizers.normalizeItemKey(itemMeta?.itemKey)
    if (!itemKey || (type !== 'clear' && !isReaction(type))) return false
    const interactionLog = state.modelState.interactionLog.filter(
        (event) => event.itemKey !== itemKey || !isReaction(event.type),
    )
    const modelState = {...state.modelState, interactionLog}
    if (type !== 'clear') {
        appendModelEvent(modelState, {
            type,
            itemKey,
            recordedAt: Date.now(),
            snapshot: buildModelItemSnapshot(itemMeta),
        })
    }
    if (!usesRepository()) rebuildModelState(modelState, Date.now())
    const next = {...state, modelState}
    if (!saveState(next)) return false
    state = next
    refreshModelInteractionIndexes()
    return true
}

export function registerFeedItemDismiss(itemMeta) {
    const normalizedItemKey = stateNormalizers.normalizeItemKey(
        itemMeta?.itemKey,
    )
    if (!normalizedItemKey || dismissedItemKeysSet.has(normalizedItemKey)) {
        return false
    }

    const didAppend = appendModelEvent(state.modelState, {
        type: 'dismiss',
        itemKey: normalizedItemKey,
        recordedAt: Date.now(),
        snapshot: buildModelItemSnapshot(itemMeta),
    })
    if (!didAppend) {
        return false
    }

    if (clickedItemKeysSet.has(normalizedItemKey)) {
        clickedItemKeysSet.delete(normalizedItemKey)
        const normalizedClickedKeys = stateNormalizers.normalizeClickedItemKeys(
            Array.from(clickedItemKeysSet),
        )
        clickedItemKeysSet = new Set(normalizedClickedKeys)
        state.clickedItemKeys = normalizedClickedKeys
    }

    dismissedItemKeysSet.add(normalizedItemKey)
    synchronizeModelState(true)
    refreshModelInteractionIndexes()
    saveState(state)
    return true
}

const scores = new WeakMap()
export function getFeedItemUsefulness(
    item,
    {includeClickBoost = true, now = Date.now()} = {},
) {
    if (isKnownDismissedItem(item)) {
        return createDismissedUsefulness()
    }

    if (includeClickBoost && isKnownClickedItem(item)) {
        return createClickedUsefulness()
    }

    const latestModelArtifacts = state.modelState?.modelArtifacts
    const publishedModelArtifacts = state.modelState?.publishedModelArtifacts
    const publishedCalibrationArtifacts =
        state.modelState?.publishedCalibrationArtifacts
    const latestTotalSamples = Number(
        latestModelArtifacts?.totalLabeledSamples || 0,
    )
    const hasPublishedCalibration = isCalibrationReadyForDisplay(
        publishedModelArtifacts,
        publishedCalibrationArtifacts,
    )
    const latestCalibrationArtifacts = state.modelState?.calibrationArtifacts
    const canUseApproximateLatestCalibration =
        isCalibrationReadyForApproximateDisplay(
            latestModelArtifacts,
            latestCalibrationArtifacts,
        )

    if (!hasPublishedCalibration && !latestTotalSamples) {
        return createLearningUsefulness(0)
    }

    if (!hasPublishedCalibration && !canUseApproximateLatestCalibration) {
        return createLearningUsefulness(latestTotalSamples)
    }

    const displayModelArtifacts = hasPublishedCalibration
        ? publishedModelArtifacts
        : latestModelArtifacts
    const displayCalibrationArtifacts = hasPublishedCalibration
        ? publishedCalibrationArtifacts
        : latestCalibrationArtifacts
    const bucket = resolveAgeBucket(item?.date || item?.publishedAt, now)
    const cached = scores.get(item)
    if (
        cached &&
        cached.model === displayModelArtifacts &&
        cached.calibration === displayCalibrationArtifacts &&
        cached.bucket === bucket &&
        cached.title === item.title &&
        cached.source === item.source &&
        cached.feedId === item.feedId &&
        cached.link === item.link
    )
        return cached.value
    const prediction = predictModelProbability(
        {
            modelArtifacts: displayModelArtifacts,
            calibrationArtifacts: displayCalibrationArtifacts,
        },
        item,
        now,
    )
    if (!Number.isFinite(prediction?.probability)) {
        return createLearningUsefulness(latestTotalSamples)
    }

    const probability = clamp(prediction.probability, 0.03, 0.97)
    const usefulnessScale = resolveUsefulnessScale(
        probability,
        displayModelArtifacts,
        displayCalibrationArtifacts,
    )
    const score = usefulnessScale.score
    const displayTotalSamples = Number(
        displayModelArtifacts?.totalLabeledSamples || latestTotalSamples,
    )
    const percentage = Math.round(probability * 100)
    const baselinePercentage = Math.round(usefulnessScale.baseline * 100)
    let tone = 'low'
    if (score >= USEFULNESS_HIGH_THRESHOLD) {
        tone = 'high'
    } else if (score >= USEFULNESS_MEDIUM_THRESHOLD) {
        tone = 'medium'
    }

    const value = {
        tone,
        score,
        percentage,
        samples: displayTotalSamples,
        titleTerm: prediction.titleTerm,
        label: hasPublishedCalibration ? `${percentage}%` : `~${percentage}%`,
        title: hasPublishedCalibration
            ? `Оценка интереса — ${percentage}%. Ваш средний уровень — ${baselinePercentage}%. Учтено публикаций — ${displayTotalSamples}.`
            : `Предварительная оценка интереса — около ${percentage}%. Ваш средний уровень — ${baselinePercentage}%. Учтено публикаций — ${displayTotalSamples}.`,
    }
    if (item && typeof item === 'object')
        scores.set(item, {
            model: displayModelArtifacts,
            calibration: displayCalibrationArtifacts,
            bucket,
            title: item.title,
            source: item.source,
            feedId: item.feedId,
            link: item.link,
            value: Object.freeze(value),
        })
    return value
}

export function getFeedError(feedId) {
    const feed = state.folders
        .flatMap((folder) => folder.feeds)
        .find((feed) => feed.id === feedId)
    return snapshots.get(feed?.url)?.error || ''
}

export function getFeedSnapshot(url) {
    return snapshots.get(url)
}

function latestSuccess() {
    let latest = 0
    for (const entry of snapshots.values())
        latest = Math.max(latest, entry.checkedAt || 0)
    return latest ? new Date(latest).toISOString() : null
}

export function clearFeedContent() {
    contentGeneration++
    snapshots.clear()
    feedItems.clear()
    state.lastUpdated = null
}

function pruneSnapshots() {
    const urls = new Set(
        state.folders.flatMap((f) => f.feeds).map((f) => f.url),
    )
    for (const url of snapshots.keys())
        if (!urls.has(url)) snapshots.delete(url)
    state.lastUpdated = latestSuccess()
}

function attach(feed, snapshot) {
    feedItems.set(
        feed.id,
        snapshot.items.map((item) => ({
            ...item,
            feedId: feed.id,
            source: feed.name || item.source,
        })),
    )
}

export function restoreFeeds(entries) {
    const feeds = state.folders.flatMap((folder) => folder.feeds)
    for (const snapshot of entries) {
        const existing = snapshots.get(snapshot.url)
        if (
            existing &&
            (existing.attemptedAt > snapshot.attemptedAt ||
                (existing.attemptedAt === snapshot.attemptedAt &&
                    (existing.checkedAt ?? -1) >= (snapshot.checkedAt ?? -1) &&
                    (!existing.error || snapshot.error)))
        )
            continue
        const matches = feeds.filter((feed) => feed.url === snapshot.url)
        if (!matches.length) continue
        snapshots.set(snapshot.url, snapshot)
        for (const feed of matches) attach(feed, snapshot)
    }
    state.lastUpdated = latestSuccess()
}

export function getFolderItems(folder) {
    const feeds = Array.isArray(folder?.feeds) ? folder.feeds : []
    const items = feeds.flatMap((feed) => feedItems.get(feed.id) || [])
    const blockedPhrases = (state.settings?.blockedTitlePhrases || []).map(
        (phrase) => phrase.toLowerCase(),
    )
    return items
        .filter((item) => {
            const title = String(item?.title || '')
                .trim()
                .toLowerCase()
            return (
                title &&
                !blockedPhrases.some((phrase) => title.includes(phrase))
            )
        })
        .sort((a, b) => {
            const aTime = getItemTimestamp(a)
            const bTime = getItemTimestamp(b)
            return bTime - aTime
        })
}

/** @param {{signal?:AbortSignal,url?:string,now?:()=>number,prepared?:any[]}} [options] */
export async function refreshAll({signal, url, now = Date.now, prepared} = {}) {
    const generation = contentGeneration
    synchronizeModelStateIfNeeded()
    const feeds = () => state.folders.flatMap((folder) => folder.feeds)
    const urls = new Set(
        feeds()
            .map((feed) => feed.url)
            .filter((value) => !url || value === url),
    )
    const errors = []
    for (const address of urls) {
        if (signal?.aborted || generation !== contentGeneration) break
        const attemptedAt = now()
        let items
        let message = ''
        try {
            items =
                prepared ??
                dedupeItems(
                    parseFeed(await fetchFeedText(address, signal), address)
                        .items,
                )
        } catch (error) {
            message = formatFeedError(error)
        }
        if (signal?.aborted || generation !== contentGeneration) break
        const matches = feeds().filter((feed) => feed.url === address)
        if (!matches.length) continue
        const previous = snapshots.get(address)
        const checkedAt = message ? (previous?.checkedAt ?? null) : now()
        const known = new Set(previous?.items.map((item) => item.id) || [])
        const recent = items && recentItems(items)
        const changed = recent?.some((item) => !known.has(item.id))
        const newAt = changed ? checkedAt : (previous?.newAt ?? null)
        const snapshot = {
            ...timing(previous, recent, checkedAt, changed),
            url: address,
            attemptedAt,
            checkedAt,
            newAt,
            error: message,
            items: items ?? previous?.items ?? [],
        }
        snapshots.set(address, snapshot)
        for (const feed of matches) {
            if (message)
                errors.push({feedId: feed.id, feedName: feed.name, message})
            else attach(feed, snapshot)
        }
        if (!message) {
            state.lastUpdated = latestSuccess()
            saveState(state)
        }
    }
    return {hasFeeds: urls.size > 0, errorsCount: errors.length, errors}
}

async function fetchFeedText(url, signal) {
    const proxyUrl = `${CORS_PROXY}${encodeURIComponent(url)}`
    return await fetchWithTimeout(
        proxyUrl,
        async (response) => {
            if (!response.ok) {
                throw createHttpError(response.status)
            }
            return await response.text()
        },
        signal,
    )
}

function createHttpError(status) {
    const error = new Error('HTTP error')
    error.code = 'HTTP_ERROR'
    error.status = status
    return error
}

async function fetchWithTimeout(
    url,
    consumeResponse = (response) => response,
    externalSignal,
) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    externalSignal?.addEventListener('abort', abort, {once: true})
    if (externalSignal?.aborted) controller.abort()
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT)
    try {
        const response = await fetch(url, {signal: controller.signal})
        return await consumeResponse(response)
    } finally {
        clearTimeout(timeout)
        externalSignal?.removeEventListener('abort', abort)
    }
}

function parseFeed(xmlText, feedUrl) {
    const doc = new DOMParser().parseFromString(xmlText, 'text/xml')
    const errorNode = doc.querySelector('parsererror')
    if (errorNode) {
        const error = new Error('Invalid XML')
        error.code = 'INVALID_XML'
        throw error
    }
    if (!isFeedDocument(doc)) {
        const error = new Error('Not an RSS or Atom feed')
        error.code = 'INVALID_FEED'
        throw error
    }
    const feedTitle = decodeHtmlEntities(
        doc.querySelector('channel > title, feed > title')?.textContent || '',
    ).trim()
    const entries = Array.from(
        doc.querySelectorAll('item').length
            ? doc.querySelectorAll('item')
            : doc.querySelectorAll('entry'),
    )

    const items = entries.map((entry) => {
        const title = getText(entry, 'title')
        const link = getLink(entry, feedUrl)
        const dateText =
            getText(entry, 'pubDate') ||
            getText(entry, 'updated') ||
            getText(entry, 'published')
        const date = parseFeedDate(dateText)
        const id =
            getText(entry, 'guid') || getText(entry, 'id') || link || title
        return {
            id,
            title,
            description: getDescription(entry),
            link,
            date,
            source: feedTitle,
        }
    })

    return {title: feedTitle, items}
}

function isFeedDocument(doc) {
    const root = doc.documentElement
    if (!root) {
        return false
    }
    if (
        root.localName === 'feed' &&
        root.namespaceURI === 'http://www.w3.org/2005/Atom'
    ) {
        return true
    }
    const isRss = root.localName === 'rss' && !root.namespaceURI
    const isRdf =
        root.localName === 'RDF' &&
        root.namespaceURI === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'
    if (!isRss && !isRdf) {
        return false
    }
    return Array.from(root.children).some(
        (child) =>
            child.localName === 'channel' &&
            (isRss
                ? !child.namespaceURI
                : child.namespaceURI === 'http://purl.org/rss/1.0/'),
    )
}

function formatFeedError(error) {
    if (error?.name === 'AbortError') {
        return 'таймаут запроса'
    }
    if (error?.code === 'INVALID_XML') {
        return 'ошибка парсинга XML'
    }
    if (error?.code === 'INVALID_FEED') {
        return 'ссылка не ведёт на RSS- или Atom-ленту'
    }
    if (error?.code === 'HTTP_ERROR') {
        return `ошибка загрузки (HTTP ${error.status || 'unknown'})`
    }
    if (error instanceof TypeError) {
        return 'ошибка сети/CORS'
    }
    return 'не удалось обновить фид'
}

function getDescription(entry) {
    const raw =
        getText(entry, 'description') ||
        getText(entry, 'summary') ||
        getText(entry, 'content') ||
        Array.from(entry.children || []).find(
            (node) => node.localName === 'encoded',
        )?.textContent ||
        ''
    if (!raw) return ''
    const parsed = new DOMParser().parseFromString(
        raw.slice(0, 20000),
        'text/html',
    )
    parsed
        .querySelectorAll('script,style,noscript')
        .forEach((node) => node.remove())
    return String(parsed.body?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 2000)
}

export function setSemanticEnabled(enabled) {
    const settings = {...state.settings, semanticEnabled: Boolean(enabled)}
    const next = {...state, settings}
    if (!saveState(next)) return false
    state = next
    return true
}

function getText(parent, selector) {
    const node = parent.querySelector(selector)
    return node ? decodeHtmlEntities(String(node.textContent || '')).trim() : ''
}

function getLink(entry, feedUrl) {
    const linkNode =
        entry.querySelector('link[rel="alternate"]') ||
        entry.querySelector('link')
    if (!linkNode) {
        return ''
    }
    const href = linkNode.getAttribute('href')
    const rawLink = href
        ? href.trim()
        : String(linkNode.textContent || '').trim()
    return normalizeHttpUrl(rawLink, feedUrl)
}

function dedupeItems(items) {
    const seen = new Set()
    return items.filter((item) => {
        const key = String(item.id || item.link || item.title || '').trim()
        if (!key || seen.has(key)) {
            return false
        }
        seen.add(key)
        return true
    })
}

function normalizeImportedState(rawState) {
    if (!rawState || typeof rawState !== 'object') {
        return null
    }
    const payload =
        rawState && typeof rawState.data === 'object' ? rawState.data : rawState
    return stateNormalizers.normalizeStatePayload(payload)
}

function parseFeedDate(value) {
    if (!value) {
        return null
    }
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) {
        return null
    }
    return date
}

function getItemTimestamp(item) {
    const date = item?.date
    if (!(date instanceof Date)) {
        return 0
    }
    const time = date.getTime()
    if (Number.isNaN(time)) {
        return 0
    }
    return time
}

function resolveUsefulnessScale(
    probability,
    modelArtifacts,
    calibrationArtifacts,
) {
    const baseline = resolveUsefulnessBaseline(
        modelArtifacts,
        calibrationArtifacts,
    )
    const probabilityLogOdds = toLogOdds(clamp(probability, 0.01, 0.99))
    const baselineLogOdds = toLogOdds(baseline)
    const relativeScore = sigmoid(
        (probabilityLogOdds - baselineLogOdds) / USEFULNESS_LOG_ODDS_SCALE,
    )

    return {
        baseline,
        score: clamp(relativeScore, 0.03, 0.97),
    }
}

function resolveUsefulnessBaseline(modelArtifacts, calibrationArtifacts) {
    const candidates = [
        calibrationArtifacts?.metrics?.baselineCtr,
        modelArtifacts?.baselineCtr,
        USEFULNESS_DEFAULT_BASELINE,
    ]
    const baseline = candidates.find((value) => {
        const numericValue = Number(value)
        return Number.isFinite(numericValue) && numericValue > 0
    })

    return clamp(
        Number(baseline || USEFULNESS_DEFAULT_BASELINE),
        USEFULNESS_MIN_BASELINE,
        USEFULNESS_MAX_BASELINE,
    )
}

function toLogOdds(probability) {
    const normalizedProbability = clamp(probability, 0.01, 0.99)
    return Math.log(normalizedProbability / (1 - normalizedProbability))
}

function sigmoid(value) {
    return 1 / (1 + Math.exp(-clamp(value, -16, 16)))
}

function createLearningUsefulness(totalSamples) {
    const detailsText = totalSamples
        ? `Нужно больше данных для прогноза (сейчас ${totalSamples} размеченных публикаций)`
        : 'Нужны первые взаимодействия, чтобы обучить прогноз полезности'
    return {
        tone: 'learning',
        score: null,
        percentage: null,
        label: 'обучается',
        title: detailsText,
    }
}

function createClickedUsefulness() {
    return {
        tone: 'high',
        score: CLICKED_ITEM_USEFULNESS_SCORE,
        percentage: Math.round(CLICKED_ITEM_USEFULNESS_SCORE * 100),
        label: 'посетил',
        title: 'Вы уже открывали эту публикацию',
    }
}

function createDismissedUsefulness() {
    return {
        tone: 'low',
        score: 0,
        percentage: 0,
        label: 'Неинтересно',
        title: 'Исключено из рекомендаций',
    }
}

function isKnownClickedItem(item) {
    const itemKey = resolveFeedItemKey(item)
    if (!itemKey) {
        return false
    }
    return clickedItemKeysSet.has(itemKey)
}

function isKnownDismissedItem(item) {
    const itemKey = resolveFeedItemKey(item)
    if (!itemKey) {
        return false
    }
    return dismissedItemKeysSet.has(itemKey)
}

function resolveFeedItemKey(item) {
    const primaryKey = stateNormalizers.normalizeItemKey(item?.link || item?.id)
    if (primaryKey) {
        return primaryKey
    }
    const publishedAt =
        item?.date instanceof Date && !Number.isNaN(item.date.getTime())
            ? item.date.toISOString()
            : ''
    return stateNormalizers.normalizeItemKey(
        `${item?.source || ''}|${item?.title || ''}|${publishedAt}`,
    )
}

function refreshModelInteractionIndexes() {
    dismissedItemKeysSet = new Set()
    impressedItemKeysSet = new Set()

    const interactionLog = Array.isArray(state.modelState?.interactionLog)
        ? state.modelState.interactionLog
        : []

    interactionLog.forEach((event) => {
        const itemKey = stateNormalizers.normalizeItemKey(event?.itemKey)
        if (!itemKey) {
            return
        }
        if (hidesItem(event.type)) {
            dismissedItemKeysSet.add(itemKey)
        }
        if (event.type === 'impression') {
            impressedItemKeysSet.add(itemKey)
        }
    })
}

// The IndexedDB app trains in a worker. Only the standalone localStorage
// adapter still needs the synchronous implementation.
export function applyTraining(generation, artifacts) {
    if (generation !== state.predictionGeneration) return false
    state.modelState = {
        ...artifacts,
        interactionLog: state.modelState.interactionLog,
    }
    return true
}

function synchronizeModelState(force = false) {
    if (usesRepository()) return false
    state.modelState = stateNormalizers.normalizeModelState(state.modelState)
    rebuildModelState(state.modelState, Date.now())
    lastModelSyncCheckAt = Date.now()
    return true
}

function synchronizeModelStateIfNeeded(force = false) {
    if (usesRepository()) return false
    const now = Date.now()
    if (!force && now - lastModelSyncCheckAt < MODEL_SYNC_INTERVAL_MS) {
        return false
    }
    if (!force && !hasPendingWeakNegativeTransitions(state.modelState, now)) {
        lastModelSyncCheckAt = now
        return false
    }

    synchronizeModelState(true)
    saveState(state)
    return true
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max)
}
