<script lang="ts">
    import type {AppController} from '../../app/controller'
    import Button from '../ui/button.svelte'
    let {
        controller,
        onimport,
    }: {controller: AppController; onimport: () => void} = $props()
    let fileInput: HTMLInputElement
    let exportError = $state('')
    let importError = $state('')
    let pending = $state<'export' | 'import' | 'transfer' | 'check' | null>(
        null,
    )
    let checking = $state(false)
    let transferStatus = $state('')
    let transferError = $state('')
    let status = $state('')
    async function download(transfer = false) {
        if (pending) return
        pending = transfer ? 'transfer' : 'export'
        exportError = ''
        transferError = transferStatus = ''
        try {
            const copy = transfer ? await controller.prepareTransfer() : null
            const content = copy
                ? JSON.stringify(copy)
                : JSON.stringify(await controller.exportBackup(), null, 2)
            const blob = new Blob([content], {type: 'application/json'})
            const url = URL.createObjectURL(blob)
            const link = document.createElement('a')
            link.href = url
            const date = new Date()
            const pad = (n: number) => String(n).padStart(2, '0')
            const prefix = copy ? `start-profile-${copy.source}` : 'start-feeds'
            link.download = `${prefix}-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}-${pad(date.getMinutes())}.json`
            link.click()
            URL.revokeObjectURL(url)
            if (copy)
                transferStatus = copy.pending
                    ? `В очереди синхронизации осталось изменений — ${copy.pending}. После синхронизации создайте копию ещё раз.`
                    : 'Копия подготовлена. Выберите скачанный файл для сверки с текущим профилем.'
        } catch {
            if (transfer)
                transferError =
                    'Не удалось подготовить копию профиля. Данные не изменены.'
            else
                exportError =
                    'Не удалось экспортировать сохранённую историю. Повторите попытку.'
        } finally {
            pending = null
        }
    }
    async function check(file: File) {
        pending = 'check'
        transferError = transferStatus = ''
        try {
            const {
                counts,
                matches,
                source,
                pending: queued,
                currentPending,
            } = await controller.checkTransfer(await file.text())
            const result = matches
                ? 'Копия совпадает с текущим профилем.'
                : 'Файл цел, но его данные отличаются от текущего профиля.'
            const profile =
                source === 'guest'
                    ? 'Локальный профиль'
                    : 'Профиль с синхронизацией'
            transferStatus = [
                result,
                `${profile}. Колонок — ${counts.folders}, подписок — ${counts.subscriptions}, прочитано — ${counts.read}, открытий — ${counts.clicks}, реакций — ${counts.reactions}, событий — ${counts.events}, наблюдений — ${counts.observations}.`,
                queued || currentPending
                    ? 'Дождитесь завершения синхронизации и повторите экспорт.'
                    : '',
            ].join(' ')
        } catch {
            transferError =
                'Не удалось проверить копию. Выберите файл start-profile из раздела «Перенос профиля».'
        } finally {
            pending = null
            fileInput.value = ''
            checking = false
        }
    }
    async function upload() {
        const file = fileInput.files?.[0]
        if (!file || pending) return
        if (checking) return check(file)
        if (
            !confirm(
                'Импорт заменит колонки, подписки, настройки и историю локального профиля. Продолжить?',
            )
        ) {
            fileInput.value = ''
            return
        }
        importError = ''
        transferStatus = transferError = ''
        pending = 'import'
        status = 'Чтение файла и импорт данных…'
        try {
            const result = await controller.importBackup(file)
            if (result.ok) {
                onimport()
                status =
                    'Импорт завершён. Настройки можно закрыть — ленты обновляются в фоне.'
            } else {
                status = ''
                importError = result.error || 'Не удалось импортировать данные.'
            }
        } catch {
            status = ''
            importError =
                'Не удалось прочитать или импортировать файл. Попробуйте ещё раз.'
        } finally {
            pending = null
            fileInput.value = ''
        }
    }
</script>

<div class="settings__transfer-grid">
    <div class="settings__card settings__block settings__action-card">
        <div class="settings__card-head">
            <h4 class="settings__subtitle">Перенос профиля</h4>
            <p class="settings__note">
                Сохраните подписки, настройки и всю историю текущего профиля.
                Проверка сравнит файл с данными на этом устройстве без замены.
            </p>
        </div>
        <div class="settings__actions-row">
            <Button
                variant="primary"
                class="settings__submit"
                disabled={pending !== null}
                aria-busy={pending === 'transfer'}
                onclick={() => download(true)}
                >{pending === 'transfer'
                    ? 'Готовим копию…'
                    : 'Скачать копию профиля'}</Button
            >
            <Button
                class="settings__submit"
                disabled={pending !== null}
                aria-busy={pending === 'check'}
                onclick={() => {
                    checking = true
                    fileInput.click()
                }}
                >{pending === 'check'
                    ? 'Проверяем…'
                    : 'Проверить копию'}</Button
            >
        </div>
        <p class="settings__note" role="status" hidden={!transferStatus}>
            {transferStatus}
        </p>
        <p class="settings__form-error" role="alert" hidden={!transferError}>
            {transferError}
        </p>
    </div>
    <div class="settings__card settings__block settings__action-card">
        <div class="settings__card-head">
            <h4 class="settings__subtitle">Экспорт</h4>
            <p class="settings__note">
                Экспорт в прежнем формате JSON v2 с отчётом по прогнозам.
            </p>
        </div>
        <div class="settings__actions-row">
            <Button
                variant="primary"
                class="settings__submit"
                data-action="export-json"
                disabled={pending !== null}
                aria-busy={pending === 'export'}
                aria-describedby="export-error"
                onclick={() => download()}
                >{pending === 'export'
                    ? 'Экспортируем…'
                    : 'Экспортировать в JSON'}</Button
            >
        </div>
    </div>
    <p
        id="export-error"
        class="settings__form-error"
        role="alert"
        hidden={!exportError}
    >
        {exportError}
    </p>
    <div class="settings__card settings__block settings__action-card">
        <div class="settings__card-head">
            <h4 class="settings__subtitle">Импорт</h4>
            <p class="settings__note">
                Восстанавливает копию профиля или прежний JSON-файл. Заменяет
                данные локального профиля.
            </p>
        </div>
        <input
            class="form__file-input"
            type="file"
            bind:this={fileInput}
            onchange={upload}
            oncancel={() => (checking = false)}
            disabled={pending !== null}
            accept="application/json,.json,text/json,text/plain"
            aria-label={checking
                ? 'Файл для проверки'
                : 'JSON-файл для импорта'}
            aria-describedby="import-status import-error"
        />
        <div class="settings__actions-row">
            <Button
                variant="primary"
                class="settings__submit"
                data-action="trigger-import-file"
                disabled={pending !== null}
                aria-busy={pending === 'import'}
                aria-describedby="import-status import-error"
                onclick={() => {
                    checking = false
                    fileInput.click()
                }}
                >{pending === 'import'
                    ? 'Импортируем…'
                    : 'Импортировать JSON'}</Button
            >
        </div>
        <p
            id="import-status"
            class="settings__note"
            role="status"
            hidden={!status}
        >
            {status}
        </p>
    </div>
    <p
        id="import-error"
        class="settings__form-error"
        role="alert"
        hidden={!importError}
    >
        {importError}
    </p>
</div>
