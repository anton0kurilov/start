import {mount, unmount} from 'svelte'
import {openActiveRepository, type Repository} from './app/repository.ts'
import {createLocalDatabase} from './app/local-database.ts'
import {createCloud} from './app/cloud.ts'
import './styles/base.scss'

async function start() {
    const database = createLocalDatabase()
    let repository = await openActiveRepository(database)
    const {default: App} = await import('./app.svelte')
    let app: ReturnType<typeof mount>
    const cloud = createCloud(database, async (next: Repository) => {
        if (app) await unmount(app)
        if (next !== repository) repository.close()
        repository = next
        app = mount(App, {
            target: document.getElementById('app')!,
            props: {repository, cloud},
        })
    })
    app = mount(App, {
        target: document.getElementById('app')!,
        props: {repository, cloud},
    })
    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
        void navigator.serviceWorker.register('/sw.js').catch(() => {
            // A blocked service worker must not prevent normal online use.
        })
    }
    void cloud.bootstrap(repository)
}
void start().catch(() => {
    const target = document.getElementById('app')!
    const message = document.createElement('p')
    message.setAttribute('role', 'alert')
    message.textContent =
        'Не удалось открыть локальное хранилище. Данные прежней версии сохранены. Проверьте свободное место и разрешение на хранение данных, затем перезагрузите страницу.'
    const retry = document.createElement('button')
    retry.className = 'btn'
    retry.textContent = 'Повторить'
    retry.onclick = () => location.reload()
    target.replaceChildren(message, retry)
})
