import {MODEL_IMPRESSION_NEGATIVE_DELAY_MS} from '../scripts/constants.js'
import type {TrainingInput, TrainingResult} from './train.ts'
import type {DomainState} from '../app/sync-types'

type Trainer = Pick<
    Worker,
    'postMessage' | 'onmessage' | 'onerror' | 'terminate'
>

export function createLearning({
    now,
    state,
    publish,
    failed,
    createWorker = () =>
        new Worker(new URL('./worker.ts', import.meta.url), {type: 'module'}),
}: {
    now: () => number
    state: () => DomainState
    publish: (result: TrainingResult) => void
    failed: () => void
    createWorker?: () => Trainer
}) {
    let worker: Trainer | undefined
    let generation: string | undefined
    let history: unknown[] | undefined
    let sequence = 0
    let active: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let nextAt = Infinity
    let stopped = false
    let unavailable = false

    const waiting = new Set<() => void>()
    function settle() {
        for (const done of waiting) done()
        waiting.clear()
    }

    function reset() {
        settle()
        clearTimeout(timer)
        clearTimeout(timeout)
        timer = undefined
        active = undefined
        worker?.terminate()
        worker = undefined
        history = undefined
        nextAt = Infinity
        unavailable = false
    }

    function fail() {
        reset()
        unavailable = true
        failed()
    }

    function run() {
        timer = undefined
        if (stopped || !generation || active !== undefined) return
        try {
            if (!worker) {
                const target = createWorker()
                worker = target
                target.onerror = () => {
                    if (worker === target) fail()
                }
                target.onmessage = ({data}: MessageEvent<TrainingResult>) => {
                    if (
                        worker !== target ||
                        data.id !== active ||
                        data.generation !== generation
                    )
                        return
                    clearTimeout(timeout)
                    active = undefined
                    if (data.id !== sequence) {
                        run()
                        return
                    }
                    nextAt = data.nextAt
                    publish(data)
                    settle()
                }
            }
            const {
                schemaVersion,
                interactionLog,
                publishedModelArtifacts,
                publishedCalibrationArtifacts,
            } = state().modelState
            active = sequence
            timeout = setTimeout(fail, 60000)
            worker.postMessage({
                id: active,
                generation,
                now: now(),
                model: {
                    schemaVersion,
                    interactionLog,
                    publishedModelArtifacts,
                    publishedCalibrationArtifacts,
                },
            } satisfies TrainingInput)
        } catch {
            fail()
        }
    }

    // Coalesce bursts of visible cards. At most one fit is in flight and
    // only the latest history may be published for this generation.
    function prepare() {
        if (stopped) return
        const {predictionGeneration, modelState} = state()
        if (generation !== predictionGeneration) {
            reset()
            generation = predictionGeneration
        }
        if (!generation || unavailable) return
        const events = modelState.interactionLog
        const timestamp = now()
        if (events === history && timestamp < nextAt) return
        // Fresh views have no label yet. A page of new impressions should
        // not refit the same model. Replacements, evictions and undo still do.
        if (
            history &&
            modelState.modelArtifacts?.trainedAt &&
            active === undefined &&
            timer === undefined &&
            timestamp < nextAt &&
            events.length > history.length &&
            history.every((event, index) => event === events[index])
        ) {
            const added = events.slice(history.length)
            if (
                added.every(
                    (event: {type: string; recordedAt: number}) =>
                        event.type === 'impression' &&
                        event.recordedAt + MODEL_IMPRESSION_NEGATIVE_DELAY_MS >
                            timestamp,
                )
            ) {
                for (const event of added)
                    nextAt = Math.min(
                        nextAt,
                        event.recordedAt + MODEL_IMPRESSION_NEGATIVE_DELAY_MS,
                    )
                history = events
                return
            }
        }
        const initial = !history
        history = events
        nextAt = Infinity
        if (
            initial &&
            !events.length &&
            !modelState.modelArtifacts?.totalLabeledSamples
        )
            return
        sequence++
        if (active !== undefined || timer !== undefined) return
        if (initial) run()
        else timer = setTimeout(run, 150)
    }

    return {
        prepare,
        async flush() {
            prepare()
            if (timer !== undefined) {
                clearTimeout(timer)
                run()
            }
            if (active !== undefined)
                await new Promise<void>((resolve) => waiting.add(resolve))
        },
        retry() {
            reset()
            prepare()
        },
        dispose() {
            stopped = true
            reset()
        },
    }
}
