import type {ClickModel} from '../app/click-worker'
import {semanticManifest} from '../app/semantic-manifest.ts'
import {
    CLICK_FEATURE_VERSION,
    CLICK_MODEL_SCHEMA_VERSION,
} from '../scripts/click-model.js'
import {digest} from '../app/item-identity.ts'

const modelAsset = semanticManifest.assets.find((asset) =>
    asset.path.endsWith('.onnx'),
)!
export const encoderId = 'rubert-tiny-cls-q8-' + modelAsset.sha256.slice(0, 8)
export const day = 86400000
export const minimumPairs = 500
export const minimumClicks = 50
const minimumDays = 14

type Pair = {a1: ClickModel; b: ClickModel}
export type Trial = Pair & {
    id: string
    start: number
    cutoff: number
    encoder: string
    // Local decision for this exact pair. Never imported or synced.
    initial?: {
        through: number
        count: number
        coverage: number
        passed: boolean
    }
}

export function createTrial(
    heads: Pair,
    start: number,
    cutoff: number,
    encoder: string,
): Trial {
    // A trial refers to one immutable pair, including the feature version.
    const id = digest(
        JSON.stringify([
            'comparison-v1',
            CLICK_FEATURE_VERSION,
            CLICK_MODEL_SCHEMA_VERSION,
            semanticManifest.version,
            encoder,
            start,
            cutoff,
            heads.a1,
            heads.b,
        ]),
    )
    return {...heads, start, cutoff, encoder, id}
}

export function validTrial(trial: Trial, encoder: string, now: number) {
    return (
        trial &&
        trial.encoder === encoder &&
        Number.isSafeInteger(trial.start) &&
        trial.start <= now &&
        Number.isSafeInteger(trial.cutoff) &&
        trial.cutoff <= trial.start &&
        (!trial.initial ||
            (Number.isSafeInteger(trial.initial.through) &&
                trial.initial.through > trial.start &&
                trial.initial.through + day <= now &&
                trial.initial.count >= minimumPairs &&
                probability(trial.initial.coverage) &&
                typeof trial.initial.passed === 'boolean')) &&
        trial.id === createTrial(trial, trial.start, trial.cutoff, encoder).id
    )
}

type Observation = {
    firstShownAt: number
    deadlineAt: number
    outcome: number | null
    versions: Record<string, unknown>
    predictions: Record<string, unknown>
    context: Record<string, unknown>
}
type Point = {day: number; a: number; b: number; y: number}
function loss(p: number, y: number) {
    return -Math.log(Math.max(1e-15, y ? p : 1 - p))
}

// Day-clustered sandwich SE of the paired mean. 2.161 is conservative
// for the two-sided 95% t interval with at least 14 independent days.
function interval(rows: Point[], measure: (row: Point) => number) {
    if (!rows.length) return null
    const mean = rows.reduce((sum, row) => sum + measure(row), 0) / rows.length
    const totals = new Map<number, number>()
    for (const row of rows)
        totals.set(row.day, (totals.get(row.day) ?? 0) + measure(row) - mean)
    const n = totals.size
    if (n < minimumDays) return null
    const variance =
        ([...totals.values()].reduce((sum, v) => sum + v * v, 0) * n) / (n - 1)
    const error = (2.161 * Math.sqrt(variance)) / rows.length
    return {mean, low: mean - error, high: mean + error, days: n}
}

function within(bounds: ReturnType<typeof interval>, margin: number) {
    return !!bounds && bounds.low >= -margin && bounds.high <= margin
}

function probability(value: unknown): value is number {
    return typeof value === 'number' && value >= 0 && value <= 1
}

// Input is the deduplicated, mature, exposure-only history of one learner.
// Never recompute a forecast from the current text or from a known outcome.
export function checkTrial(
    trial: Trial,
    observations: Observation[],
    now: number,
) {
    const pairs: Point[] = []
    const views = new Map<number, number>()
    for (const row of observations) {
        if (
            row.firstShownAt < trial.start ||
            row.deadlineAt > now ||
            row.firstShownAt < now - 90 * day ||
            row.outcome === null ||
            row.context.exposureSource !== 'exposure' ||
            row.context.bMissingReason === 'semantic-disabled'
        )
            continue
        // Older clients and early impressions before IndexedDB is ready
        // have no pair id. They can lower coverage, never supply a pair.
        const matched =
            row.versions.trial === trial.id &&
            row.versions.encoder === trial.encoder
        const startupMiss =
            row.versions.trial == null &&
            (row.versions.encoder == null ||
                row.versions.encoder === trial.encoder) &&
            (row.context.bMissingReason === 'encoder-not-ready' ||
                row.context.bMissingReason === 'encoder-error')
        if (!matched && !startupMiss) continue
        const date = Math.floor(row.firstShownAt / day)
        views.set(date, (views.get(date) ?? 0) + 1)
        if (!matched) continue
        const {a1: a, b} = row.predictions
        if (!probability(a) || !probability(b)) continue
        pairs.push({
            day: date,
            a,
            b,
            y: row.outcome,
        })
    }
    // The first decision uses whole UTC exposure days, allowing another
    // day for each outcome. Pick the boundary by sample size alone before
    // inspecting losses. A later favourable slice cannot rescue a poor fit.
    pairs.sort((a, b) => a.day - b.day)
    let end = 0,
        shown = 0,
        clicks = 0,
        days = 0
    let initial = trial.initial ?? null
    for (const date of [...views.keys()].sort((a, b) => a - b)) {
        shown += views.get(date)!
        if (pairs[end]?.day === date) days++
        while (pairs[end]?.day === date) clicks += pairs[end++].y
        if (
            !initial &&
            (date + 2) * day <= now &&
            enoughData(end, clicks, days)
        ) {
            const result = metrics(pairs.slice(0, end), shown)
            if (
                result.bands.every(
                    (band) => !band.count || (band.count >= 50 && band.bias),
                )
            )
                initial = {
                    through: (date + 1) * day,
                    count: end,
                    coverage: result.coverage,
                    passed: result.passed,
                }
        }
    }
    const current = metrics(pairs, shown)
    return {
        id: trial.id,
        start: trial.start,
        ...current,
        initial,
        passed: initial?.passed === true && current.passed,
    }
}

function enoughData(count: number, clicks: number, days: number) {
    return (
        count >= minimumPairs &&
        clicks >= minimumClicks &&
        count - clicks >= minimumClicks &&
        days >= minimumDays
    )
}

function metrics(pairs: Point[], shown: number) {
    const count = pairs.length
    const clicks = pairs.reduce((s, r) => s + r.y, 0)
    const days = new Set(pairs.map((r) => r.day)).size
    const coverage = shown ? count / shown : 0
    const lossDelta = interval(pairs, (r) => loss(r.b, r.y) - loss(r.a, r.y))
    const baseline = count
        ? pairs.reduce((s, r) => s + loss(r.a, r.y), 0) / count
        : 0
    const gain = baseline && lossDelta ? -lossDelta.mean / baseline : null
    const brierDelta = count
        ? pairs.reduce((s, r) => s + (r.b - r.y) ** 2 - (r.a - r.y) ** 2, 0) /
          count
        : null
    const bias = interval(pairs, (r) => r.b - r.y)
    const bands = [0, 0.2, 0.5].map((low, index) => {
        const high = [0.2, 0.5, 1][index]
        const rows = pairs.filter(
            (r) => r.b >= low && (r.b < high || high === 1),
        )
        return {
            low,
            high,
            count: rows.length,
            bias: interval(rows, (r) => r.b - r.y),
        }
    })
    const enough = enoughData(count, clicks, days)
    const passed =
        enough &&
        coverage >= 0.8 &&
        gain !== null &&
        gain >= 0.03 &&
        lossDelta !== null &&
        lossDelta.high < 0 &&
        brierDelta !== null &&
        brierDelta <= 0 &&
        within(bias, 0.03) &&
        bands.every(
            (band) =>
                !band.count || (band.count >= 50 && within(band.bias, 0.05)),
        )
    return {
        count,
        shown,
        clicks,
        days,
        coverage,
        gain,
        lossDelta,
        brierDelta,
        bias,
        bands,
        minimumPairs,
        minimumClicks,
        minimumDays,
        enough,
        passed,
    }
}
export type SemanticCheck = ReturnType<typeof checkTrial>
