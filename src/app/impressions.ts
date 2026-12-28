import type {Card} from './types'

const dwellMs = 1200
const visibleRatio = 0.6

export function presentation(element: HTMLElement) {
    const column = element.closest?.('[data-column-key]')
    const siblings = column?.querySelectorAll('.feed__item')
    return {
        column:
            column?.getAttribute('data-column-key') === 'recommended'
                ? 'recommended'
                : 'folder',
        position: siblings
            ? Array.from(siblings).indexOf(
                  element.closest?.('.feed__item') ?? element,
              )
            : null,
    }
}

export function createImpressionTracker(
    onShow: (card: Card, context: Record<string, unknown>) => void,
) {
    let observer: IntersectionObserver | undefined
    let overlays: MutationObserver | undefined
    const cards = new Map<HTMLElement, () => Card>()
    const visible = new Set<HTMLElement>()
    const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
    const blocked = () =>
        document.hidden ||
        !!document.querySelector('.settings--open, dialog[open]')
    function cancel(element: HTMLElement) {
        clearTimeout(timers.get(element))
        timers.delete(element)
    }
    function begin(element: HTMLElement) {
        const key = cards.get(element)?.().itemKey
        if (!key || timers.has(element) || blocked()) return
        timers.set(
            element,
            setTimeout(() => {
                timers.delete(element)
                const card = cards.get(element)?.()
                if (card?.itemKey === key && !blocked())
                    onShow(card, {
                        ...presentation(element),
                        dwellMs,
                        visibleRatio,
                    })
            }, dwellMs),
        )
    }
    function visibilityChanged() {
        for (const element of visible) {
            cancel(element)
            begin(element)
        }
    }
    function start() {
        document.addEventListener?.('visibilitychange', visibilityChanged)
        if (typeof MutationObserver !== 'undefined') {
            overlays = new MutationObserver(visibilityChanged)
            overlays.observe(document.body, {
                attributes: true,
                subtree: true,
                attributeFilter: ['inert', 'open'],
            })
        }
        return new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    const element = entry.target as HTMLElement
                    if (!cards.has(element)) continue
                    if (
                        !entry.isIntersecting ||
                        entry.intersectionRatio < visibleRatio
                    ) {
                        visible.delete(element)
                        cancel(element)
                    } else if (!visible.has(element)) {
                        visible.add(element)
                        begin(element)
                    }
                }
            },
            {threshold: [0, visibleRatio]},
        )
    }
    return {
        observe(element: HTMLElement, getCard: () => Card) {
            if (typeof IntersectionObserver === 'undefined') return () => {}
            observer ??= start()
            cards.set(element, getCard)
            observer.observe(element)
            return () => {
                observer?.unobserve(element)
                visible.delete(element)
                cancel(element)
                cards.delete(element)
            }
        },
        dispose() {
            if (observer)
                document.removeEventListener?.(
                    'visibilitychange',
                    visibilityChanged,
                )
            overlays?.disconnect()
            observer?.disconnect()
            observer = undefined
            timers.forEach(clearTimeout)
            timers.clear()
            cards.clear()
            visible.clear()
        },
    }
}
export type ImpressionTracker = ReturnType<typeof createImpressionTracker>
