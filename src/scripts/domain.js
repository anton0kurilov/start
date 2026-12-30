import {timing} from '../feeds/schedule.js'
import {recentItems} from '../feeds/recent.js'
import {hidesItem} from './reactions.js'
import {CORS_PROXY, DEFAULT_SETTINGS, FETCH_TIMEOUT} from './constants.js'
import {
    isCalibrationReadyForApproximateDisplay,
    isCalibrationReadyForDisplay,
    predictModelProbability,
    resolveAgeBucket,
} from './model-state.js'
import {decodeHtmlEntities, normalizeHttpUrl} from './utils.js'
import * as stateNormalizers from './state-normalizers.js'

let state = stateNormalizers.createDefaultState()
let visitedItemKeysSet = new Set(state.visitedItemKeys || [])
let clickedItemKeysSet = new Set(state.clickedItemKeys || [])
let dismissedItemKeysSet = new Set()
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

export function exportState() {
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

export function getFeedSnapshot(url) {
    return snapshots.get(url)
}

function latestSuccess() {
    let latest = 0
    for (const entry of snapshots.values())
        latest = Math.max(latest, entry.checkedAt || 0)
    return latest ? new Date(latest).toISOString() : null
}

function clearFeedContent() {
    contentGeneration++
    snapshots.clear()
    feedItems.clear()
    state.lastUpdated = null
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
        if (!message) state.lastUpdated = latestSuccess()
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
    })
}

export function applyTraining(generation, artifacts) {
    if (generation !== state.predictionGeneration) return false
    state.modelState = {
        ...artifacts,
        interactionLog: state.modelState.interactionLog,
    }
    return true
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max)
}
