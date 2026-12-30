import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {defineConfig} from 'vite'
import {svelte} from '@sveltejs/vite-plugin-svelte'
// Supabase Auth probes Web Storage for lock debugging even with custom
// session storage. Disable its fallback at compile time in dev and production.
// No browser globals are changed. Sessions use the IndexedDB adapter.
const rolldownOptions = {
    transform: {define: {'globalThis.localStorage': 'undefined'}},
}
export default defineConfig({
    optimizeDeps: {rolldownOptions},
    plugins: [
        svelte(),
        {
            name: 'start-offline-shell',
            apply: 'build',
            enforce: 'post',
            generateBundle(_, bundle) {
                const assets = [
                    '/index.html',
                    '/assets/fonts/onest-variable.woff2',
                    '/assets/icons/site.webmanifest',
                    '/assets/icons/app.svg',
                    ...Object.keys(bundle)
                        .filter((path) =>
                            /^assets\/[^/]+\.(js|css)$/.test(path),
                        )
                        .sort()
                        .map((path) => '/' + path),
                ]
                const worker = readFileSync('src/feeds/shell.js', 'utf8')
                const version = createHash('sha256')
                    .update(JSON.stringify(assets))
                    .update(readFileSync('index.html'))
                    .update(worker)
                    .digest('hex')
                this.emitFile({
                    type: 'asset',
                    fileName: 'sw.js',
                    source: `const shellVersion = ${JSON.stringify(version)}
const shellAssets = ${JSON.stringify(assets)}
${worker}`,
                })
            },
        },
    ],
    server: {host: 'localhost', port: 1234},
    preview: {host: 'localhost', port: 4173},
    build: {outDir: 'dist', target: 'es2020', rolldownOptions},
})
