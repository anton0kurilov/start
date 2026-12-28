// Explicit preferences are independent of whether a link was opened.
export const reactions = /** @type {const} */ ([
    'like',
    'dismiss',
    'item',
    'topic',
    'source',
    'seen',
])

/** @returns {value is typeof reactions[number]} */
export function isReaction(value) {
    return reactions.includes(value)
}

export function hidesItem(value) {
    return isReaction(value) && value !== 'like'
}
