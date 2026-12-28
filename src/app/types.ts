import type {reactions} from '../scripts/reactions.js'

export type Reaction = (typeof reactions)[number]
export interface Feed {
    id: string
    name: string
    url: string
    isFavorite: boolean
}
export interface Folder {
    id: string
    name: string
    feeds: Feed[]
}
export interface Settings {
    semanticEnabled?: boolean
    autoMarkReadOnScroll: boolean
    autoRefreshFeeds: boolean
    refreshInterval?: 'adaptive' | '5' | '15' | '30'
    showRecommendedColumn: boolean
    blockedTitlePhrases: string[]
}
export interface Usefulness {
    tone: string
    score: number | null
    label: string
    title: string
    percentage?: number | null
    samples?: number
    titleTerm?: string
}
export interface Item {
    description?: string
    id: string
    feedId: string
    title: string
    source: string
    link: string
    date: Date | null
}
export interface Card extends Item {
    itemKey: string
    cardKey: string
    visited: boolean
    dismissed: boolean
    favorite: boolean
    usefulness: Usefulness
    reaction?: Reaction
    reasons?: string[]
    related?: Card[]
}
export interface Column {
    key: string
    title: string
    loading: boolean
    recommended: boolean
    learning?: boolean
    newRecommendations?: number
    updateAvailable?: boolean
    cards: Card[]
    hasFeeds: boolean
    errors: {id: string; name: string; message: string}[]
}
export interface FeedStatus {
    id: string
    name: string
    url: string
    pending: boolean
    requested: boolean
    nextAt: number | null
    attemptedAt: number | null
    checkedAt: number | null
    newAt: number | null
    error: string
}

export interface AppViewState {
    feedStatuses: FeedStatus[]
    offline: boolean
    sync?: import('./sync-types').SyncStatus
    persistenceError?: string
    reactions: ReadonlyMap<string, Reaction>
    feedbackGeneration?: string
    trainingFailed?: boolean
    predictionHistory?: 'loading' | 'ready' | 'error'
    semantics?: {
        status: string
        loaded: number
        total: number
        trialError?: boolean
        check?: import('../learning/semantic-check').SemanticCheck
    }
    folders: Folder[]
    settings: Settings
    columns: Column[]
    lastUpdated: string | null
    refreshing: boolean
    refreshError: string
    now: number
}
export interface FeedInput {
    folderId: string
    name: string
    url: string
}
export interface Result {
    ok: boolean
    error?: string
    urlChanged?: boolean
}
