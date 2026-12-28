// A URL may represent several subscriptions. Jobs added while a batch is
// running share its completion promise, but can start as soon as a slot opens.
export function createFeedQueue(
    run: (url: string, signal: AbortSignal) => Promise<void>,
    progress: () => void,
    limit = 4,
) {
    const waiting = new Set<string>()
    const running = new Map<string, AbortController>()
    let batch: Promise<void> | undefined
    let finish: () => void
    function pump() {
        while (waiting.size && running.size < limit) {
            const url = waiting.values().next().value!
            waiting.delete(url)
            const request = new AbortController()
            running.set(url, request)
            void run(url, request.signal).finally(() => {
                if (running.get(url) !== request) return
                running.delete(url)
                pump()
                if (batch) progress()
            })
        }
        if (!running.size && batch) {
            batch = undefined
            finish()
        }
    }
    return {
        add(urls: Iterable<string>) {
            for (const url of urls) if (!running.has(url)) waiting.add(url)
            const pending = (batch ??= new Promise<void>(
                (resolve) => (finish = resolve),
            ))
            pump()
            return pending
        },
        retain(urls: Set<string>) {
            for (const url of waiting) if (!urls.has(url)) waiting.delete(url)
            for (const [url, request] of running)
                if (!urls.has(url)) {
                    running.delete(url)
                    request.abort()
                }
            pump()
        },
        pending: (url: string) => waiting.has(url) || running.has(url),
    }
}
