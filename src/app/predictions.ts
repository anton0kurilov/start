import {finalizeClickObservations} from '../scripts/click-observations.js'
import {command} from './commands.ts'
import type {Repository} from './repository.ts'

export type PredictionHistoryStatus = 'loading' | 'ready' | 'error'

// Exposures, clicks and dismissals are already part of item.signal. Only the
// deadline needs background work. Recompute inside dispatch on every retry so
// a concurrent click is never overwritten by an earlier snapshot.
export function createPredictions({
    repository,
    now = Date.now,
    onStatus,
}: {
    repository: Repository
    now?: () => number
    onStatus: (status: PredictionHistoryStatus) => void
}) {
    let epoch = 0
    let disposed = false
    let status: PredictionHistoryStatus = 'loading'
    let pending = Promise.resolve()
    function update(next: PredictionHistoryStatus) {
        if (status === next) return
        status = next
        onStatus(status)
    }
    function tick() {
        if (disposed) return
        const current = epoch
        const {generation, learnerId} = repository.profile
        const active = () =>
            !disposed &&
            current === epoch &&
            generation === repository.profile.generation
        pending = repository
            .dispatch(() => {
                if (!active()) return []
                const timestamp = now()
                const {deviceId} = repository.profile
                const due = repository
                    .observations(learnerId)
                    .filter(
                        (row) =>
                            row.completedAt === null &&
                            row.deadlineAt <= timestamp,
                    )
                return finalizeClickObservations(due, timestamp).map(
                    (observation) =>
                        command('prediction.update', {
                            observation,
                            deviceId,
                            generation,
                        }),
                )
            })
            .then(
                () => {
                    if (active()) update('ready')
                },
                () => {
                    if (active()) update('error')
                },
            )
    }
    return {
        start() {
            epoch++
            update('loading')
            tick()
        },
        tick,
        async observations() {
            const current = epoch
            await pending
            if (disposed || current !== epoch || status !== 'ready')
                throw new Error('Prediction history unavailable')
            const rows = repository.observations(repository.profile.learnerId)
            const since = now() - 90 * 86400000
            // Bound the model input, never the stored history or the backup.
            return [
                ...rows.filter((row) => row.completedAt === null),
                ...rows
                    .filter(
                        (row) =>
                            row.completedAt !== null &&
                            row.firstShownAt >= since,
                    )
                    .sort((a, b) => b.firstShownAt - a.firstShownAt)
                    .slice(0, 10000),
            ]
        },
        dispose() {
            disposed = true
        },
    }
}
