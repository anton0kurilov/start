// The production build prepends shellAssets and shellVersion. Cache only
// this application's public static files, never RSS, auth or model requests.
const prefix = 'start:app-shell:'
const cacheName = prefix + shellVersion
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(cacheName).then((cache) => cache.addAll(shellAssets)),
    )
})
self.addEventListener('activate', (event) => {
    event.waitUntil(
        (async () => {
            for (const name of await caches.keys()) {
                if (name.startsWith(prefix) && name !== cacheName)
                    await caches.delete(name)
            }
            await self.clients.claim()
        })(),
    )
})
self.addEventListener('fetch', (event) => {
    const request = event.request
    const url = new URL(request.url)
    if (request.method !== 'GET' || url.origin !== self.location.origin) return
    const navigation =
        request.mode === 'navigate' &&
        (url.pathname === '/' || url.pathname === '/index.html')
    if (!navigation && !shellAssets.includes(url.pathname)) return
    event.respondWith(
        (async () => {
            const cache = await caches.open(cacheName)
            if (navigation) {
                try {
                    return await fetch(request)
                } catch (error) {
                    const saved = await cache.match('/index.html')
                    if (saved) return saved
                    throw error
                }
            }
            return (
                (await cache.match(url.pathname, {ignoreVary: true})) ||
                fetch(request)
            )
        })(),
    )
})
