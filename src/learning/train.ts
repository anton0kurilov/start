import {rebuildModelState, nextWeakNegativeAt} from '../scripts/model-state.js'
import {normalizeModelState} from '../scripts/state-normalizers.js'

export type TrainingInput = {
    id: number
    generation: string
    now: number
    model: Record<string, any>
}

// Keep the durable events in the repository. Only derived data goes back
// to the UI so a worker can never overwrite a newer event or a reaction.
export function train({id, generation, model, now}: TrainingInput) {
    const normalized = normalizeModelState(model)
    const {interactionLog, ...artifacts} = rebuildModelState(normalized, now)
    return {
        id,
        generation,
        artifacts,
        nextAt: nextWeakNegativeAt(interactionLog, now),
    }
}

export type TrainingResult = ReturnType<typeof train>
