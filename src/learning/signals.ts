import type {Card} from '../app/types'

// Both learning targets see the same article, timestamp and presentation
// context. A later click or dismissal cannot change the original exposure.
export function captureSignal(
    kind: string,
    card: Card,
    context: Record<string, unknown>,
    recordedAt: number,
) {
    return {
        itemKey: card.itemKey,
        recordedAt,
        snapshot: {
            title: card.title.trim().slice(0, 512),
            description: (card.description || '').trim().slice(0, 2000),
            source: card.source.trim().slice(0, 512),
            feedId: card.feedId,
            link: card.link,
            publishedAt: card.date?.toISOString() || null,
        },
        context: structuredClone({
            ...context,
            ...(kind === 'exposure' && card.usefulness?.samples
                ? {interestScore: card.usefulness.score}
                : {}),
            referenceTime: recordedAt,
            firstShownAt: recordedAt,
            exposureSource: kind,
        }),
    }
}
