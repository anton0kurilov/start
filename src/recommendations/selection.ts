import type {DomainState} from '../app/sync-types'
import type {Item, Usefulness, Reaction} from '../app/types'
import {hidesItem, isReaction} from '../scripts/reactions.js'
import {itemKey} from '../app/item-identity.ts'
import type * as domain from '../scripts/domain.js'
import {matchesArticle, rankRecommendations, type Candidate} from './ranker.ts'

type Selectors = Pick<
    typeof domain,
    'isItemVisited' | 'isItemDismissed' | 'getFeedItemUsefulness'
>

type Signals = (item: Item, now: number) => Pick<Candidate, 'vector' | 'lift'>
export interface Selection {
    signals?: Signals
    preferences: ReadonlyMap<string, Reaction>
    inputs: Candidate[]
    generation?: string
    model?: object
    result: ReturnType<typeof rankRecommendations>
}

export function currentReactions(state: DomainState) {
    const preferences = new Map<string, Reaction>()
    for (const event of state.modelState?.interactionLog || []) {
        if (isReaction(event.type)) preferences.set(event.itemKey, event.type)
    }
    return preferences
}

// Freeze order between refreshes, even when scrolling marks articles read.
// RSS replaces item objects on load. A filter, a dismissal, a change to
// favorites or a different profile must also invalidate the selection.
export function selectRecommendations(
    previous: Selection | undefined,
    items: Item[],
    state: DomainState,
    api: Selectors,
    now: number,
    preferences = currentReactions(state),
    signals?: Signals,
): Selection {
    const feeds = new Map(
        state.folders.flatMap((folder) =>
            folder.feeds.map((feed) => [feed.id, feed] as const),
        ),
    )
    if (
        previous &&
        previous.signals === signals &&
        previous.preferences.size === preferences.size &&
        [...preferences].every(
            ([key, value]) => previous.preferences.get(key) === value,
        ) &&
        previous.generation === state.predictionGeneration &&
        previous.model === state.modelState?.modelArtifacts &&
        previous.inputs.length === items.length &&
        previous.inputs.every((input, i) => {
            const feed = feeds.get(input.item.feedId)
            return (
                input.item === items[i] &&
                input.favorite === Boolean(feed?.isFavorite) &&
                input.sourceKey === (feed?.url || input.item.feedId) &&
                input.dismissed === api.isItemDismissed(itemKey(input.item))
            )
        })
    )
        return previous

    const inputs = items.map((item) => {
        const feed = feeds.get(item.feedId)
        const prediction: Usefulness = api.getFeedItemUsefulness(item, {
            includeClickBoost: false,
            now,
        })
        const key = itemKey(item)
        return {
            item,
            ...signals?.(item, now),
            dismissed: api.isItemDismissed(key),
            visited: api.isItemVisited(key),
            favorite: Boolean(feed?.isFavorite),
            sourceKey: feed?.url || item.feedId,
            score: prediction.score,
            samples: prediction.samples,
            titleTerm: prediction.titleTerm,
            liked: preferences.get(key) === 'like',
        }
    })
    return {
        inputs,
        signals,
        preferences,
        generation: state.predictionGeneration,
        model: state.modelState?.modelArtifacts,
        result: rankRecommendations(
            inputs,
            now,
            state.modelState?.interactionLog,
        ),
    }
}

export interface RecommendationSession {
    configuration: string
    displayed: Selection['result']
    known: (item: Item) => boolean
    latest: Selection
    pending: Item[]
    updateAvailable?: boolean
}

// Keep the actual displayed objects and their original explanations even
// after an article drops out of the latest RSS response. Live read and
// reaction flags are applied by the controller when building cards.
export function readingSession(
    previous: RecommendationSession | undefined,
    selection: Selection,
    state: DomainState,
): RecommendationSession {
    const configuration = JSON.stringify([
        state.predictionGeneration,
        state.settings.blockedTitlePhrases,
        state.folders.flatMap((folder) => folder.feeds),
    ])
    if (
        previous?.latest === selection &&
        previous.configuration === configuration
    )
        return previous
    const restored =
        previous &&
        [...previous.latest.preferences].some(
            ([key, value]) =>
                hidesItem(value) &&
                !hidesItem(selection.preferences.get(key)) &&
                !previous.displayed.items.some((item) => itemKey(item) === key),
        )
    if (
        !previous?.displayed.items.length ||
        previous.configuration !== configuration ||
        restored
    ) {
        return {
            configuration,
            displayed: selection.result,
            known: matchesArticle(selection.inputs.map((input) => input.item)),
            latest: selection,
            pending: [],
        }
    }
    // A new source covering a known event can replace its lead article.
    // Offer to update the group without counting it as a new event.
    const displayed = previous.displayed
    const groups = new Map<string, Set<string>>()
    for (const item of displayed.items) {
        const members = new Set(
            [item, ...(displayed.related.get(item) ?? [])].map(itemKey),
        )
        for (const key of members) groups.set(key, members)
    }
    let updateAvailable =
        displayed.semanticRanking !== selection.result.semanticRanking &&
        selection.result.items.some(
            (item, index) =>
                !displayed.items[index] ||
                itemKey(displayed.items[index]) !== itemKey(item),
        )
    const pending = selection.result.items.filter((item) => {
        const members = [item, ...(selection.result.related.get(item) ?? [])]
        const old = members
            .map((other) => groups.get(itemKey(other)))
            .find(Boolean)
        if (old && members.some((other) => !old.has(itemKey(other))))
            updateAvailable = true
        return !members.some(previous.known)
    })
    return {
        ...previous,
        updateAvailable,
        latest: selection,
        pending,
    }
}
