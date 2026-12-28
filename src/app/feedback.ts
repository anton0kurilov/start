import type {Card, Reaction} from './types'

export const reactionLabels: Record<Reaction, string> = {
    like: 'Больше похожего',
    dismiss: 'Неинтересно',
    item: 'Только эта публикация',
    topic: 'Меньше по этой теме',
    source: 'Реже из этого источника',
    seen: 'Уже видел',
}

export interface FeedbackActions {
    explain: (card: Card) => void
    dismiss: (card: Card) => void
}
