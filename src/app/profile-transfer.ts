import {refreshIntervals} from '../feeds/schedule.js'
import {isReaction} from '../scripts/reactions.js'
import {normalizeHttpUrl} from '../scripts/utils.js'
import {normalizeClickObservation} from '../scripts/click-observations.js'
import {digest, itemDigest} from './item-identity.ts'
import {orderedJson} from './commands.ts'
import {entityKey, type Entity, type Profile} from './sync-types.ts'

type PortableRow = Pick<Entity, 'kind' | 'id' | 'data'>
type Transfer = {
    format: 'start-profile'
    version: 3
    exportedAt: string
    source: 'guest' | 'synced'
    pending: number
    semanticEnabled: boolean
    records: PortableRow[]
    checksum: string
}

function requireValid(value: unknown): asserts value {
    if (!value) throw new Error('Некорректная копия профиля Start.')
}

function object(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim()
}

function position(value: number) {
    return Number.isSafeInteger(value) && value >= 0
}

// Export only live user data. The sync cursor, device and ownership of old
// observations belong to the source device, even when importing on that device.
function portable(records: Entity[]): PortableRow[] {
    return records
        .filter((row) => !row.deleted)
        .map(({kind, id, data}) => ({
            kind,
            id,
            data:
                kind === 'observation' ? {observation: data.observation} : data,
        }))
}

function validateRow({kind, id, data}: PortableRow) {
    requireValid(text(id) && object(data))
    switch (kind) {
        case 'folder':
            return text(data.name) && position(data.position)
        case 'subscription':
            return (
                text(data.name) &&
                text(data.folderId) &&
                position(data.position) &&
                typeof data.isFavorite === 'boolean' &&
                text(data.url) &&
                normalizeHttpUrl(data.url)
            )
        case 'preference':
            return id === 'refreshInterval'
                ? refreshIntervals.includes(data.value)
                : [
                      'autoRefreshFeeds',
                      'autoMarkReadOnScroll',
                      'showRecommendedColumn',
                  ].includes(id) && typeof data.value === 'boolean'
        case 'phrase':
            return (
                text(data.phrase) &&
                typeof data.enabled === 'boolean' &&
                id === digest(data.phrase.toLowerCase())
            )
        case 'read':
        case 'feedback':
            return (
                text(data.itemKey) &&
                id === itemDigest(data.itemKey) &&
                (kind === 'read'
                    ? typeof data.value === 'boolean' &&
                      text(data.version) &&
                      ['auto', 'manual', 'open', 'legacy'].includes(data.origin)
                    : typeof data.clicked === 'boolean' &&
                      typeof data.dismissed === 'boolean')
            )
        case 'event': {
            const snapshot = data.snapshot
            return (
                text(data.itemKey) &&
                (isReaction(data.type) ||
                    ['click', 'impression'].includes(data.type)) &&
                position(data.recordedAt) &&
                object(snapshot) &&
                [
                    'title',
                    'link',
                    'source',
                    'feedId',
                    'description',
                    'publishedAt',
                ].every(
                    (key) =>
                        snapshot[key] == null ||
                        typeof snapshot[key] === 'string',
                ) &&
                (snapshot.seenMembers === undefined ||
                    (Array.isArray(snapshot.seenMembers) &&
                        snapshot.seenMembers.every(
                            (key: unknown) =>
                                text(key) && /^[a-f0-9]{64}$/.test(key),
                        )))
            )
        }
        case 'observation': {
            const row = normalizeClickObservation(data.observation)
            return (
                row &&
                id === row.profileId + ':' + itemDigest(row.itemKey) &&
                row.outcome === data.observation.outcome &&
                ['snapshot', 'context', 'predictions', 'versions'].every(
                    (key) => object(data.observation[key]),
                )
            )
        }
        default:
            return false
    }
}

// Checking the checksum alone cannot establish that the rows are restorable.
// Validate the actual identifiers before building a Map or writing to IndexedDB.
function inspect(records: PortableRow[]) {
    const keys = new Set<string>()
    const counts = {
        folders: 0,
        subscriptions: 0,
        read: 0,
        clicks: 0,
        reactions: 0,
        events: 0,
        observations: 0,
    }
    for (const row of records) {
        requireValid(object(row) && validateRow(row))
        const {kind, id, data} = row
        const key = entityKey(kind, id)
        requireValid(!keys.has(key))
        keys.add(key)
        if (kind === 'folder') counts.folders++
        if (kind === 'subscription') counts.subscriptions++
        if (kind === 'read' && data.value) counts.read++
        if (kind === 'feedback' && data.clicked) counts.clicks++
        if (kind === 'observation') counts.observations++
        if (kind === 'event') {
            counts.events++
            if (isReaction(data.type)) counts.reactions++
        }
    }
    for (const row of records)
        if (row.kind === 'subscription')
            requireValid(keys.has(entityKey('folder', row.data.folderId)))
    return counts
}

export function createTransfer(
    profile: Profile,
    records: Entity[],
    pending: number,
    now: number,
): Transfer {
    const payload = {
        format: 'start-profile' as const,
        version: 3 as const,
        exportedAt: new Date(now).toISOString(),
        source: profile.userId ? ('synced' as const) : ('guest' as const),
        pending,
        semanticEnabled: profile.semanticEnabled,
        records: portable(records),
    }
    inspect(payload.records)
    return {...payload, checksum: digest(JSON.stringify(payload))}
}

export function readTransfer(raw: unknown) {
    requireValid(object(raw))
    const {checksum, ...payload} = raw
    requireValid(
        payload.format === 'start-profile' &&
            payload.version === 3 &&
            ['guest', 'synced'].includes(payload.source) &&
            position(payload.pending) &&
            text(payload.exportedAt) &&
            Number.isFinite(Date.parse(payload.exportedAt)) &&
            typeof payload.semanticEnabled === 'boolean' &&
            Array.isArray(payload.records) &&
            checksum === digest(JSON.stringify(payload)),
    )
    const file = raw as Transfer
    const counts = inspect(file.records)
    return {file, counts}
}

export function transferRecords(file: Transfer, generation: string): Entity[] {
    return file.records.map(({kind, id, data}) => ({
        kind,
        id,
        revision: '0',
        deleted: false,
        data:
            kind === 'observation'
                ? {
                      observation: data.observation,
                      ownerDeviceId: null,
                      generation,
                  }
                : data,
    }))
}

// Compare every value, including explicit unread marks and disabled filters.
// IndexedDB returns records in key order. Object field order can change on sync.
export function matchesTransfer(
    file: Transfer,
    profile: Profile,
    records: Entity[],
) {
    if (profile.semanticEnabled !== file.semanticEnabled) return false
    const rows = portable(records)
    if (rows.length !== file.records.length) return false
    const expected = new Map(
        file.records.map((row) => [entityKey(row.kind, row.id), row.data]),
    )
    return rows.every(({kind, id, data}) => {
        const key = entityKey(kind, id)
        const original = expected.get(key)
        return (
            expected.delete(key) &&
            (JSON.stringify(data) === JSON.stringify(original) ||
                orderedJson(data) === orderedJson(original))
        )
    })
}
