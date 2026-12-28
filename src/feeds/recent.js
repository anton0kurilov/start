// Compare the same window before and after reloading a truncated snapshot.
// Otherwise every older item outside the cache would look new on each launch.
export const cachedItemLimit = 100
export function recentItems(items) {
    if (items.length <= cachedItemLimit) return items
    return [...items]
        .sort((a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0))
        .slice(0, cachedItemLimit)
}
