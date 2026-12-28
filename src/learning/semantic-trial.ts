import type {LocalDatabase} from '../app/local-database'
import type {Profile} from '../app/sync-types'
import {encoderId, validTrial, type Trial} from './semantic-check.ts'

type Stored = {generation: string; trial: Trial}
const key = (profile: Profile) => 'semantic-trial:' + profile.key

function active(entry: Stored | undefined, profile: Profile, now: number) {
    if (
        entry?.generation === profile.generation &&
        validTrial(entry.trial, encoderId, now)
    )
        return entry.trial
}

export async function loadTrial(
    database: LocalDatabase,
    profile: Profile,
    now: number,
) {
    return active(
        await database.getMetadata<Stored>(key(profile)),
        profile,
        now,
    )
}

// Competing workers may finish different fits for the same history. Only
// replace the exact pair that was evaluated and rejected in this tab.
export function claimTrial(
    database: LocalDatabase,
    profile: Profile,
    candidate: Trial,
    previousId: string | undefined,
    now: number,
) {
    return database.transaction<Trial>(
        ['metadata', 'profiles'],
        'readwrite',
        (tx, result, protect) => {
            const metadata = tx.objectStore('metadata')
            const current = tx.objectStore('profiles').get(profile.key)
            const request = metadata.get(key(profile))
            request.onsuccess = protect(() => {
                if (
                    current.result?.generation !== profile.generation ||
                    !current.result.semanticEnabled ||
                    !validTrial(candidate, encoderId, now)
                )
                    throw new Error('Inactive semantic trial')
                const stored = active(request.result?.value, profile, now)
                if (
                    stored &&
                    (stored.id !== previousId ||
                        (stored.id === candidate.id && stored.initial))
                )
                    return result(stored)
                if (!stored && candidate.initial)
                    throw new Error('Semantic trial removed')
                metadata.put({
                    key: key(profile),
                    value: {generation: profile.generation, trial: candidate},
                })
                result(candidate)
            })
        },
    )
}

export function clearTrial(database: LocalDatabase, profile: Profile) {
    return database.transaction<void>(
        ['metadata', 'profiles'],
        'readwrite',
        (tx, _, protect) => {
            const current = tx.objectStore('profiles').get(profile.key)
            const metadata = tx.objectStore('metadata')
            const request = metadata.get(key(profile))
            request.onsuccess = protect(() => {
                if (current.result?.generation !== profile.generation) return
                if (
                    !current.result.semanticEnabled ||
                    request.result?.value?.generation !== profile.generation
                )
                    metadata.delete(key(profile))
            })
        },
    )
}
