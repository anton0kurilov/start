import {
    checkTrial,
    createTrial,
    validTrial,
    encoderId,
    day as DAY,
    type Trial,
    type SemanticCheck,
} from '../learning/semantic-check.ts'
import {
    buildClickFeatures,
    predictClickProbability,
} from '../scripts/click-model.js'
import {
    getEligibleClickObservations,
    hasRecordedExposure,
    normalizeClickObservation,
} from '../scripts/click-observations.js'
import type {
    ClickModel,
    ClickTrainingRequest,
    ClickTrainingResponse,
} from './click-worker'

export type PredictionSnapshot = {
    title?: string
    description?: string
    source?: string
    feedId?: string
    link?: string
    publishedAt?: string | null
}
export type PredictionContext = {
    column?: string
    position?: number
    referenceTime?: number
    [key: string]: unknown
}
export type ClickForecast = {
    predictions: Record<string, number | null>
    versions: Record<string, unknown>
    bMissingReason?: string | null
}
type TrainingWorker = Pick<
    Worker,
    'postMessage' | 'terminate' | 'onmessage' | 'onerror'
>
export function createShadowPredictions({
    embed,
    encoderVersion = encoderId,
    initialTrial,
    saveTrial,
    createWorker = () =>
        new Worker(new URL('./click-worker.ts', import.meta.url), {
            type: 'module',
        }),
}: {
    embed: (text: string) => Promise<number[]>
    encoderVersion?: string
    initialTrial?: Trial
    saveTrial?: (trial: Trial, previousId?: string) => void | Promise<Trial>
    createWorker?: () => TrainingWorker
}) {
    let disposed = false
    let epoch = 0
    let preparation = 0
    let sequence = 0
    let worker: TrainingWorker | undefined
    let heads: {a1: ClickModel | null; b: ClickModel | null} = {
        a1: null,
        b: null,
    }
    let trial: Trial | undefined = initialTrial
    let check: SemanticCheck | undefined
    let cutoff = 0
    let trainedSignature = ''
    let bTrainingStatus = 'training-not-started'
    const vectors = new Map<string, number[]>()
    const failedVectors = new Set<string>()
    const inFlight = new Map<string, Promise<number[] | null>>()
    const pending = new Map<
        number,
        (value: ClickTrainingResponse | null) => void
    >()

    function text(snapshot: PredictionSnapshot) {
        return [
            snapshot.title?.trim().slice(0, 512),
            snapshot.description?.trim().slice(0, 2000),
        ]
            .filter(Boolean)
            .join('\n\n')
    }
    function frozenContext(
        context: PredictionContext,
        firstShownAt = context.referenceTime,
    ) {
        return {...context, firstShownAt}
    }
    async function prepareItem(snapshot: PredictionSnapshot) {
        if (disposed) return null
        const key = text(snapshot)
        if (!key) return null
        if (vectors.has(key)) return vectors.get(key)!
        if (inFlight.has(key)) return inFlight.get(key)!
        const current = epoch
        const task = (async () => {
            try {
                const vector = await Promise.resolve().then(() => embed(key))
                if (disposed || current !== epoch) return null
                if (
                    !Array.isArray(vector) ||
                    vector.length !== 312 ||
                    !vector.every(Number.isFinite) ||
                    !vector.some((value) => value !== 0)
                )
                    throw new Error('Invalid embedding')
                const copy = [...vector]
                if (vectors.size >= 2000)
                    vectors.delete(vectors.keys().next().value!)
                vectors.set(key, copy)
                failedVectors.delete(key)
                return copy
            } catch {
                if (current === epoch) {
                    if (failedVectors.size >= 2000)
                        failedVectors.delete(
                            failedVectors.values().next().value!,
                        )
                    failedVectors.add(key)
                }
                return null
            } finally {
                if (current === epoch) inFlight.delete(key)
            }
        })()
        inFlight.set(key, task)
        return task
    }
    function stopWorker() {
        worker?.terminate()
        worker = undefined
        pending.forEach((resolve) => resolve(null))
        pending.clear()
    }
    function train(request: Omit<ClickTrainingRequest, 'id'>) {
        return new Promise<ClickTrainingResponse | null>((resolve) => {
            try {
                if (!worker) {
                    worker = createWorker()
                    worker.onmessage = ({
                        data,
                    }: MessageEvent<ClickTrainingResponse>) => {
                        pending.get(data.id)?.(data)
                        pending.delete(data.id)
                    }
                    worker.onerror = () => stopWorker()
                }
                const id = ++sequence
                pending.set(id, resolve)
                worker.postMessage({id, ...request})
            } catch {
                stopWorker()
                resolve(null)
            }
        })
    }
    async function prepare(observations: unknown[], now: number) {
        if (disposed || !Number.isSafeInteger(now) || now < 0) return
        const current = epoch
        const job = ++preparation
        const seen = new Set<string>()
        const valid = observations.flatMap((raw) => {
            const row = normalizeClickObservation(raw)
            if (!row) return []
            const identity = JSON.stringify([row.profileId, row.itemKey])
            if (seen.has(identity)) return []
            seen.add(identity)
            return [row]
        })
        const eligible = getEligibleClickObservations(valid, now)
            .filter(hasRecordedExposure)
            .filter((row) => row.firstShownAt >= now - 90 * DAY)
            .sort((a, b) => a.firstShownAt - b.firstShownAt)
            .slice(-10000)
        const previousId = trial?.id
        if (trial && validTrial(trial, encoderVersion, now)) {
            let report = checkTrial(trial, eligible, now)
            if (!trial.initial && report.initial) {
                // Preserve the first decision when the rolling history drops
                // its oldest rows. Continue monitoring on every refresh.
                const decided = {...trial, initial: report.initial}
                const saved = await saveTrial?.(decided, trial.id)
                if (disposed || current !== epoch || job !== preparation) return
                trial = saved || decided
                if (saved) report = checkTrial(trial, eligible, now)
            }
            check = report
            // Never train on the comparison window while using its results.
            // Retry a rejected candidate with fresher data after a month.
            if (
                check.passed ||
                now - trial.start < 30 * DAY ||
                (!check.initial && now - trial.start < 90 * DAY)
            ) {
                heads = trial
                cutoff = trial.cutoff
                return
            }
        }
        if (trial) {
            trial = undefined
            check = undefined
            heads = {a1: null, b: null}
            trainedSignature = ''
        }
        const rows = eligible.slice(-500)
        const positive = rows.filter((row) => row.outcome === 1).length
        if (positive < 5 || rows.length - positive < 5) {
            bTrainingStatus = 'training-insufficient-history'
            return
        }
        const signature = JSON.stringify(
            rows.map((row) => [row.observationId, row.outcome]),
        )
        if (signature === trainedSignature) return
        bTrainingStatus = 'training-in-progress'
        const a1 = rows.map((row) => ({
            snapshot: row.snapshot,
            context: frozenContext(row.context, row.firstShownAt),
            outcome: row.outcome,
        }))
        const b: ClickTrainingRequest['b'] = []
        for (let index = 0; index < rows.length; index++) {
            const embedding = await prepareItem(rows[index].snapshot)
            if (disposed || current !== epoch || job !== preparation) return
            if (embedding) b.push({...a1[index], embedding})
        }
        const paired =
            b.length >= 50 &&
            b.filter((row) => row.outcome === 1).length >= 5 &&
            b.filter((row) => row.outcome === 0).length >= 5
        const result = await train({
            a1: paired
                ? b.map(({snapshot, context, outcome}) => ({
                      snapshot,
                      context,
                      outcome,
                  }))
                : a1,
            b,
        })
        if (disposed || current !== epoch || job !== preparation) return
        if (!result || result.error) {
            bTrainingStatus = 'training-failed'
            return
        }
        const trainedUntil = Math.max(...rows.map((row) => row.deadlineAt))
        if (paired && result.a1 && result.b) {
            const candidate = createTrial(
                {a1: result.a1, b: result.b},
                now,
                trainedUntil,
                encoderVersion,
            )
            const winner = await saveTrial?.(candidate, previousId)
            if (disposed || current !== epoch || job !== preparation) return
            trial = winner || candidate
            heads = trial
            cutoff = trial.cutoff
            check = checkTrial(trial, eligible, now)
        } else {
            heads = {a1: result.a1 ?? null, b: result.b ?? null}
            cutoff = trainedUntil
        }
        trainedSignature = result.b ? signature : ''
        if (!heads.b) bTrainingStatus = 'training-insufficient-embeddings'
    }
    function bMissingReason(key: string, active: boolean) {
        if (!active) return 'model-not-applicable'
        if (!heads.b) return bTrainingStatus
        if (!key) return 'empty-text'
        if (inFlight.has(key)) return 'embedding-in-progress'
        if (failedVectors.has(key)) return 'embedding-failed'
        if (!vectors.has(key)) return 'embedding-cache-miss'
        return 'prediction-failed'
    }
    function predict(
        snapshot: PredictionSnapshot,
        context: PredictionContext,
    ): ClickForecast {
        const key = text(snapshot)
        const vector = vectors.get(key)
        const metadata = frozenContext(context)
        const active =
            !disposed &&
            Number.isFinite(context.referenceTime) &&
            context.referenceTime! >= cutoff
        const b =
            active && heads.b && vector
                ? predictClickProbability(
                      heads.b,
                      buildClickFeatures(snapshot, metadata, vector),
                  )
                : null
        return {
            predictions: {
                a1:
                    active && heads.a1
                        ? predictClickProbability(
                              heads.a1,
                              buildClickFeatures(snapshot, metadata),
                          )
                        : null,
                b,
            },
            bMissingReason: b === null ? bMissingReason(key, active) : null,
            versions: {
                a1: heads.a1 ? `click-a1-v1@${cutoff}` : null,
                b: heads.b ? `click-b-v1@${cutoff}` : null,
                encoder: encoderVersion,
                ...(trial && active ? {trial: trial.id} : {}),
                calibration: 'unvalidated-shadow-v1',
            },
        }
    }
    function signal(snapshot: PredictionSnapshot, now: number) {
        const vector = vectors.get(text(snapshot))
        if (!vector || !check?.passed || !heads.b || now < check.start)
            return {vector}
        // Evaluate every candidate in the same slot, independently of its rank.
        const p = predictClickProbability(
            heads.b,
            buildClickFeatures(
                snapshot,
                {
                    firstShownAt: now,
                    column: 'recommended',
                    position: 0,
                },
                vector,
            ),
        )
        const prior = heads.b.prior
        return {
            vector,
            lift: p === null ? undefined : (p - prior) / (p + prior),
        }
    }
    function reset() {
        trial = undefined
        check = undefined
        epoch++
        preparation++
        stopWorker()
        vectors.clear()
        failedVectors.clear()
        inFlight.clear()
        heads = {a1: null, b: null}
        trainedSignature = ''
        bTrainingStatus = 'training-not-started'
        cutoff = 0
    }
    return {
        get trial() {
            return trial
        },
        get check() {
            return check
        },
        hasVector(snapshot: PredictionSnapshot) {
            return vectors.has(text(snapshot))
        },
        signal,
        prepareItem,
        prepare,
        predict,
        reset,
        dispose() {
            disposed = true
            reset()
        },
    }
}
