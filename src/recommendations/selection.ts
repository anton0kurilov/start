import type {DomainState} from '../app/sync-types'
import type {Item, Usefulness} from '../app/types'
import {itemKey} from '../app/item-identity.ts'
import type * as domain from '../scripts/domain.js'
import {rankRecommendations, type Candidate} from './ranker.ts'

type Selectors = Pick<
    typeof domain,
    'isItemVisited' | 'isItemDismissed' | 'getFeedItemUsefulness'
>

export interface Selection {
    inputs: Candidate[]
    generation?: string
    result: ReturnType<typeof rankRecommendations>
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
): Selection {
    const feeds = new Map(
        state.folders.flatMap((folder) =>
            folder.feeds.map((feed) => [feed.id, feed] as const),
        ),
    )
    if (
        previous &&
        previous.generation === state.predictionGeneration &&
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
        })
        const key = itemKey(item)
        return {
            item,
            dismissed: api.isItemDismissed(key),
            visited: api.isItemVisited(key),
            favorite: Boolean(feed?.isFavorite),
            sourceKey: feed?.url || item.feedId,
            score: prediction.score,
            samples: prediction.samples,
        }
    })
    return {
        inputs,
        generation: state.predictionGeneration,
        result: rankRecommendations(
            inputs,
            now,
            state.modelState?.interactionLog,
        ),
    }
}
