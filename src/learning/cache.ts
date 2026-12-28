import type {LocalDatabase} from '../app/local-database'
import type {Profile} from '../app/sync-types'
import {normalizeModelState} from '../scripts/state-normalizers.js'

type Entry = {generation: string; artifacts: Record<string, unknown>}

// Different tabs and profile replacement can outlive a worker request.
// Stale results may neither populate the active cache nor resurrect a profile.
export async function loadModel(database: LocalDatabase, profile: Profile) {
    const entry = await database.getMetadata<Entry>(
        'model-cache:' + profile.key,
    )
    if (entry?.generation !== profile.generation) return
    return normalizeModelState(entry.artifacts)
}

export function saveModel(
    database: LocalDatabase,
    profile: Profile,
    model: Record<string, unknown>,
) {
    const {interactionLog, ...artifacts} = model
    return database.transaction<void>(
        ['metadata', 'profiles'],
        'readwrite',
        (tx, _, protect) => {
            const request = tx.objectStore('profiles').get(profile.key)
            request.onsuccess = protect(() => {
                if (
                    request.result?.generation !== profile.generation ||
                    request.result.version !== profile.version
                )
                    return
                tx.objectStore('metadata').put({
                    key: 'model-cache:' + profile.key,
                    value: {generation: profile.generation, artifacts},
                })
            })
        },
    )
}
