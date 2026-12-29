<script lang="ts">
    import type {AppViewState} from '../app/types'
    import type {AppController} from '../app/controller'
    import {formatRelativeTime, formatDateTime} from '../scripts/utils.js'
    import Button from './ui/button.svelte'
    import {dismissOnBackdrop} from '../app/dialog'
    import IconButton from './ui/icon-button.svelte'
    let {
        state: view,
        controller,
        openSettings,
        settingsOpen,
        children,
    }: {
        state: AppViewState
        controller: AppController
        openSettings: () => void
        settingsOpen: boolean
        children: import('svelte').Snippet
    } = $props()
    let details: HTMLDialogElement
    let status: HTMLSpanElement
    const sources = $derived(view.feedStatuses)
    const failed = $derived(sources.filter((source) => source.error))
    const requested = $derived(
        sources.filter((source) => source.requested).length,
    )
    const pending = $derived(sources.filter((source) => source.pending).length)
    const text = $derived.by(() => {
        view.now
        const date = view.lastUpdated
            ? formatRelativeTime(new Date(view.lastUpdated))
            : ''
        const saved = view.lastUpdated
            ? new Date(view.lastUpdated).toLocaleTimeString('ru-RU', {
                  hour: '2-digit',
                  minute: '2-digit',
              })
            : ''
        if (view.offline)
            return saved ? 'Нет сети · данные на ' + saved : 'Нет сети'
        if (view.refreshing)
            return pending && requested > 1
                ? `Проверено ${requested - pending} из ${requested}`
                : 'Обновляем…'
        if (failed.length === sources.length && failed.length)
            return saved ? 'Сбой · данные на ' + saved : 'Сбой обновления'
        if (failed.length)
            return `Обновлено ${sources.length - failed.length} из ${sources.length}`
        return date ? 'Обновлено ' + date : 'Ещё не обновлялось'
    })
    $effect(() => {
        if (!failed.length && details.open) {
            details.close()
            status.focus({preventScroll: true})
        }
    })
    function time(value: number | null) {
        return value ? formatDateTime(new Date(value)) : '—'
    }
</script>

<div class="fab" role="group" aria-label="Управление лентой">
    <div
        class="fab__toast"
        data-refresh-toast
        role="status"
        aria-live="polite"
        aria-atomic="true"
        hidden={!view.feedCacheError && !view.persistenceError}
    >
        <div class="fab__toast-text">
            {view.persistenceError || view.feedCacheError}
        </div>
        <IconButton
            class="fab__toast-close"
            icon="close"
            iconClass="fab__toast-close-icon"
            label="Скрыть сообщение об обновлении"
            onclick={() =>
                view.persistenceError
                    ? controller.hidePersistenceError()
                    : controller.hideFeedCacheError()}
        />
    </div>
    {@render children()}
    <span
        bind:this={status}
        class="fab__updated"
        class:fab__updated--error={failed.length > 0 || view.offline}
        role="status"
        tabindex="-1"
        data-last-updated
        data-last-updated-value={view.lastUpdated}
    >
        {#if failed.length}
            <button
                type="button"
                aria-haspopup="dialog"
                title="Ленты с ошибками"
                aria-label={`Статус обновления лент. ${text}`}
                onclick={() => details.showModal()}>{text}</button
            >
        {:else}
            {text}
        {/if}
    </span>
    <dialog
        use:dismissOnBackdrop
        bind:this={details}
        class="popup feed-status"
        aria-labelledby="feed-status-title"
    >
        <div class="feed-status__header">
            <h3 id="feed-status-title">Ленты с ошибками</h3>
            <IconButton
                icon="close"
                class="btn--dialog-icon"
                label="Закрыть"
                onclick={() => details.close()}
            />
        </div>
        {#if view.offline}
            <p>Нет подключения к интернету. Доступны сохранённые публикации.</p>
        {:else if failed.length}
            <Button
                class="btn--compact"
                disabled={failed.every((source) => source.pending)}
                onclick={() => controller.retryFeeds()}
                >Повторить для лент с ошибками</Button
            >
        {/if}
        {#each failed as source (source.id)}
            <section class="feed-status__source">
                <div class="feed-status__row">
                    <strong>{source.name}</strong>
                    <IconButton
                        icon="refresh"
                        class="btn--dialog-icon"
                        label={`Обновить «${source.name}»`}
                        disabled={source.pending || view.offline}
                        onclick={() => controller.retryFeeds(source.url)}
                    />
                </div>
                {#if source.pending}
                    <div>Обновляем…</div>
                {:else if source.error}
                    <div class="feed-status__error">{source.error}</div>
                {/if}
                <dl>
                    <dt>Последняя попытка</dt>
                    <dd>{time(source.attemptedAt)}</dd>
                    <dt>Успешная проверка</dt>
                    <dd>{time(source.checkedAt)}</dd>
                    <dt>Новые материалы</dt>
                    <dd>{time(source.newAt)}</dd>
                    {#if source.nextAt !== null && !source.pending}
                        <dt>Следующая проверка</dt>
                        <dd>
                            {source.nextAt > view.now
                                ? time(source.nextAt)
                                : view.offline
                                  ? 'При подключении'
                                  : 'Скоро'}
                        </dd>
                    {/if}
                </dl>
            </section>
        {/each}
    </dialog>
    <div class="fab__actions">
        <IconButton
            class={`fab__icon-btn ${view.refreshing ? 'fab__icon-btn--refreshing' : ''}`}
            icon="refresh"
            iconClass="fab__icon"
            label="Обновить ленту"
            title="Обновить ленту (Ctrl/Cmd+R, F5)"
            data-action="refresh"
            disabled={view.refreshing}
            onclick={() => controller.refresh()}
        />
        <IconButton
            class="fab__icon-btn"
            variant="primary"
            icon="settings"
            iconClass="fab__icon"
            label="Настройки"
            aria-expanded={settingsOpen}
            data-action="toggle-settings"
            onclick={openSettings}
        />
    </div>
</div>
