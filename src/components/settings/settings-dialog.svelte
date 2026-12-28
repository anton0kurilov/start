<script lang="ts">
    import {onMount, tick} from 'svelte'
    import type {AppViewState} from '../../app/types'
    import type {AppController} from '../../app/controller'
    import Button from '../ui/button.svelte'
    import IconButton from '../ui/icon-button.svelte'
    import Icon from '../ui/icon.svelte'
    import CheckboxOption from '../ui/checkbox-option.svelte'
    import SourcesSection from './sources-section.svelte'
    import PublicationFilter from './publication-filter.svelte'
    import TransferSection from './transfer-section.svelte'
    import SyncSection from './sync-section.svelte'
    let {
        state: view,
        controller,
        open,
        onclose,
        createColumnOnOpen = false,
        returnFocus = null,
    }: {
        state: AppViewState
        controller: AppController
        open: boolean
        onclose: () => void
        createColumnOnOpen?: boolean
        returnFocus?: HTMLElement | null
    } = $props()
    const sections = [
        {id: 'sources', label: 'Колонки и подписки'},
        {id: 'interface', label: 'Поведение интерфейса'},
        {id: 'filter', label: 'Фильтр публикаций'},
        {id: 'transfer', label: 'Импорт и экспорт'},
        {id: 'sync', label: 'Синхронизация'},
    ] as const
    type Section = (typeof sections)[number]['id']
    const check = $derived(view.semantics?.check)
    const semanticStatus = $derived.by(() => {
        switch (view.semantics?.status) {
            case 'ready':
                return {label: 'Включён', tone: 'on'}
            case 'checking':
                return {label: 'Проверка', tone: 'busy'}
            case 'downloading':
                return {label: 'Загружается', tone: 'busy'}
            case 'preparing':
                return {label: 'Подготовка', tone: 'busy'}
            case 'error':
                return {label: 'Ошибка', tone: 'error'}
            default:
                return {label: 'Выключен', tone: 'off'}
        }
    })
    let active = $state<Section>('sources'),
        sectionOpen = $state(false),
        mobile = $state(false)
    let panel: HTMLElement
    let content: HTMLElement
    let root: HTMLElement
    let sources: ReturnType<typeof SourcesSection> | undefined
    let filter: ReturnType<typeof PublicationFilter> | undefined
    const positions = new Map<Section, number>()
    let origin: HTMLElement | null = null
    let wasOpen = false
    onMount(() => {
        const query = matchMedia('(max-width:720px)')
        mobile = query.matches
        const resize = () => {
            mobile = query.matches
        }
        query.addEventListener('change', resize)
        return () => {
            query.removeEventListener('change', resize)
            document.body.classList.remove('settings-is-open')
        }
    })
    $effect(() => {
        if (open && !wasOpen) {
            wasOpen = true
            origin = returnFocus || (document.activeElement as HTMLElement)
            document.body.classList.add('settings-is-open')
            if (createColumnOnOpen) {
                active = 'sources'
                sectionOpen = true
            } else if (mobile) sectionOpen = false
            void tick().then(() => {
                if (createColumnOnOpen) {
                    content.scrollTop = 0
                    void sources?.beginCreate()
                } else
                    root.querySelector<HTMLButtonElement>(
                        mobile ? '[data-settings-section]' : '.settings__close',
                    )?.focus()
            })
        } else if (!open && wasOpen) {
            wasOpen = false
            document.body.classList.remove('settings-is-open')
            sources?.cancelEditing()
            const target = origin?.isConnected
                ? origin
                : document.querySelector<HTMLElement>(
                      '[data-action="toggle-settings"]',
                  )
            target?.focus()
        }
    })
    function remember() {
        if (content && (!mobile || sectionOpen))
            positions.set(active, content.scrollTop)
    }
    async function select(id: Section) {
        remember()
        active = id
        sectionOpen = true
        await tick()
        content.scrollTop = positions.get(id) || 0
        if (mobile)
            root.querySelector<HTMLButtonElement>('.settings__back')?.focus()
    }
    async function menu() {
        remember()
        sectionOpen = false
        await tick()
        root.querySelector<HTMLButtonElement>(
            `[data-settings-section="${active}"]`,
        )?.focus()
    }
    function close() {
        sources?.cancelEditing()
        onclose()
    }
    function key(event: KeyboardEvent) {
        if (!open || event.defaultPrevented) return
        if (event.key === 'Escape') {
            event.preventDefault()
            close()
            return
        }
        if (event.key !== 'Tab') return
        const targets = Array.from(
            panel.querySelectorAll<HTMLElement>(
                'button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href],[tabindex="0"]',
            ),
        ).filter((el) => el.getClientRects().length && !el.closest('[hidden]'))
        const first = targets[0],
            last = targets.at(-1)
        if (!first) {
            event.preventDefault()
            panel.focus()
        } else if (
            event.shiftKey &&
            (document.activeElement === first ||
                !panel.contains(document.activeElement))
        ) {
            event.preventDefault()
            last?.focus()
        } else if (
            !event.shiftKey &&
            (document.activeElement === last ||
                !panel.contains(document.activeElement))
        ) {
            event.preventDefault()
            first.focus()
        }
    }
    function resetDrafts() {
        sources?.resetDrafts()
        filter?.resetDraft()
    }
    async function reset() {
        const message = view.sync?.userId
            ? 'Удалить все колонки, подписки, настройки и историю Start. на всех подключённых устройствах?'
            : 'Удалить все колонки, подписки и настройки приложения на этом устройстве?'
        if (confirm(message)) {
            await controller.reset()
            void tick().then(resetDrafts)
        }
    }
</script>

<svelte:window onkeydown={key} />
<div
    bind:this={root}
    class="settings"
    class:settings--open={open}
    class:settings--section-open={sectionOpen}
    aria-hidden={!open}
    inert={!open}
>
    <button
        class="settings__backdrop"
        tabindex="-1"
        aria-label="Закрыть настройки"
        onclick={close}
    ></button>
    <div
        class="settings__panel"
        bind:this={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Настройки ленты"
        tabindex="-1"
    >
        <div class="settings__header-shell">
            <div class="settings__header">
                <IconButton
                    class="settings__back"
                    icon="back"
                    iconClass="settings__nav-icon"
                    label="Назад к разделам настроек"
                    onclick={menu}
                />
                <div class="settings__heading">
                    <div class="settings__brand settings__brand--root">
                        Настройки
                    </div>
                    <div class="settings__brand settings__brand--section">
                        {sections.find((section) => section.id === active)
                            ?.label}
                    </div>
                </div>
                <IconButton
                    class="settings__close"
                    icon="close"
                    iconClass="settings__close-icon"
                    label="Закрыть"
                    onclick={close}
                />
            </div>
        </div>
        <div class="settings__body">
            <div class="settings__navigation">
                <nav class="settings__nav" aria-label="Разделы настроек">
                    {#each sections as section}<button
                            class="settings__nav-item"
                            class:settings__nav-item--active={active ===
                                section.id}
                            type="button"
                            id={`settings-section-${section.id}`}
                            aria-current={active === section.id
                                ? 'true'
                                : undefined}
                            aria-controls={`settings-panel-${section.id}`}
                            data-settings-section={section.id}
                            onclick={() => select(section.id)}
                            ><span
                                class="settings__nav-copy"
                                id={`settings-label-${section.id}`}
                                >{section.label}</span
                            ><Icon
                                name="back"
                                class="settings__nav-icon settings__forward-icon"
                            /></button
                        >{/each}
                </nav>
                <div class="settings__nav-footer">
                    <Button
                        variant="danger"
                        class="settings__reset"
                        data-action="reset"
                        onclick={reset}>Сбросить всё</Button
                    >
                </div>
            </div>
            <div class="settings__content" bind:this={content}>
                <section
                    class="settings__section settings__panel-section"
                    aria-labelledby="settings-label-sources"
                    id="settings-panel-sources"
                    hidden={active !== 'sources'}
                >
                    <SourcesSection
                        bind:this={sources}
                        folders={view.folders}
                        {controller}
                    />
                </section>
                <section
                    class="settings__section settings__panel-section"
                    aria-labelledby="settings-label-interface"
                    id="settings-panel-interface"
                    hidden={active !== 'interface'}
                >
                    <div class="settings__card settings__block">
                        <div class="settings__card-head">
                            <h4 class="settings__subtitle">
                                Чтение и обновление
                            </h4>
                        </div>
                        <div class="settings__options settings__options--plain">
                            <CheckboxOption
                                name="autoMarkReadOnScroll"
                                label="Отмечать публикации как прочитанные при прокрутке"
                                checked={view.settings.autoMarkReadOnScroll}
                                onchange={(checked) =>
                                    controller.setting(
                                        'autoMarkReadOnScroll',
                                        checked,
                                    )}
                            />
                            <label for="refresh-mode">Обновление лент</label>
                            <select
                                class="control"
                                id="refresh-mode"
                                value={view.settings.autoRefreshFeeds
                                    ? (view.settings.refreshInterval ?? '5')
                                    : 'manual'}
                                onchange={(event) =>
                                    controller.refreshMode(
                                        event.currentTarget.value,
                                    )}
                            >
                                <option value="adaptive">Автоматически</option>
                                <option value="5">Каждые 5 минут</option>
                                <option value="15">Каждые 15 минут</option>
                                <option value="30">Каждые 30 минут</option>
                                <option value="manual">Только вручную</option>
                            </select>
                            <p class="settings__note">
                                {#if !view.settings.autoRefreshFeeds}
                                    Ленты проверяются при открытии страницы и по
                                    кнопке обновления.
                                {:else if view.settings.refreshInterval === 'adaptive'}
                                    Чем чаще выходят публикации, тем чаще
                                    проверяем источник. Интервал — от 5 минут до
                                    3 часов.
                                {:else}
                                    После нескольких ошибок проверяем источник
                                    реже.
                                {/if}
                            </p>
                        </div>
                    </div>
                    <div class="settings__card settings__block">
                        <div class="settings__card-head">
                            <h4 class="settings__subtitle">Рекомендации</h4>
                            <p class="settings__note">
                                В подборке учитываются открытия, ваши реакции,
                                свежесть и избранные источники. Нажмите на
                                значок рядом со временем публикации, чтобы
                                изменить предпочтения.
                            </p>
                            <p class="settings__note">
                                Публикаций с вашей оценкой — {view.reactions
                                    .size}
                            </p>
                        </div>
                        <div class="settings__options settings__options--plain">
                            <CheckboxOption
                                name="showRecommendedColumn"
                                label="Показывать колонку с рекомендуемыми публикациями"
                                checked={view.settings.showRecommendedColumn}
                                onchange={(checked) =>
                                    controller.setting(
                                        'showRecommendedColumn',
                                        checked,
                                    )}
                            />
                        </div>
                        {#if view.trainingFailed}
                            <p class="settings__form-error" role="status">
                                Не удалось обновить модель рекомендаций. История
                                сохранена.
                            </p>
                            <Button onclick={() => controller.retryLearning()}
                                >Повторить обучение</Button
                            >
                        {/if}
                        {#if view.predictionHistory === 'error'}
                            <p class="settings__form-error" role="status">
                                История прогнозов не сохраняется. Проверьте
                                доступное место на устройстве и перезапустите
                                приложение.
                            </p>
                        {/if}
                    </div>
                    <div class="settings__card settings__block">
                        <div class="settings__card-head">
                            <div class="settings__prediction-heading">
                                <h4 class="settings__subtitle">
                                    Смысловой прогноз
                                </h4>
                                <span
                                    class={`settings__prediction-status settings__prediction-status--${semanticStatus.tone}`}
                                    role="status"
                                    aria-label={`Смысловой прогноз: ${semanticStatus.label}`}
                                    aria-atomic="true"
                                    data-semantic-status={view.semantics
                                        ?.status || 'off'}
                                    >{semanticStatus.label}</span
                                >
                            </div>
                            <p class="settings__note">
                                Модель помогает объединять новости об одном
                                событии. Она влияет на порядок рекомендаций,
                                только если точнее предсказывает, какие статьи
                                вы откроете.
                            </p>
                        </div>
                        {#if ['checking', 'downloading', 'preparing'].includes(view.semantics?.status || '')}
                            <p class="settings__note" role="status">
                                {view.semantics?.status === 'preparing'
                                    ? 'Подготовка прогноза…'
                                    : `Загрузка: ${Math.round(((view.semantics?.loaded || 0) / Math.max(1, view.semantics?.total || 1)) * 100)}%`}
                            </p>
                            <Button
                                onclick={() => controller.disableSemantics()}
                                >Отменить</Button
                            >
                        {:else if view.semantics?.status === 'ready'}
                            <p class="settings__note" role="status">
                                Локальная обработка включена.
                                {#if view.semantics.trialError}
                                    Проверка прогноза недоступна. Порядок задаёт
                                    базовая модель.
                                {:else if check?.passed}
                                    Прогноз прошёл проверку и учитывается в
                                    новых подборках.
                                {:else if check?.initial}
                                    Преимущество прогноза пока не подтверждено.
                                    Порядок задаёт базовая модель.
                                {:else if check?.enough}
                                    Минимум показов собран. Ждём полных данных
                                    для проверки точности.
                                {:else if check}
                                    Сравниваем прогнозы. Для проверки нужно от {check.minimumPairs}
                                    показов и {check.minimumClicks} открытий за {check.minimumDays}
                                    или больше дней. Сейчас показов — {check.count},
                                    открытий — {check.clicks}, дней — {check.days}.
                                {:else}
                                    Для проверки прогноза собираем историю
                                    чтения. Порядок задаёт базовая модель.
                                {/if}
                            </p>
                            <Button
                                onclick={() => controller.disableSemantics()}
                                >Выключить обработку</Button
                            >
                            <Button
                                onclick={() => controller.clearSemanticFiles()}
                                >Удалить загруженные данные</Button
                            >
                        {:else}
                            {#if view.semantics?.status === 'error'}
                                <p class="settings__form-error" role="status">
                                    Не удалось подготовить прогноз. Можно
                                    повторить загрузку.
                                </p>
                                <Button
                                    onclick={() =>
                                        controller.clearSemanticFiles()}
                                    >Удалить загруженные данные</Button
                                >
                            {/if}
                            <Button
                                onclick={() => controller.enableSemantics()}
                            >
                                Загрузить данные для прогноза · {Math.ceil(
                                    (view.semantics?.total || 0) / 1000000,
                                )} МБ
                            </Button>
                        {/if}
                    </div>
                </section>
                <section
                    class="settings__section settings__panel-section"
                    aria-labelledby="settings-label-filter"
                    id="settings-panel-filter"
                    hidden={active !== 'filter'}
                >
                    <PublicationFilter
                        bind:this={filter}
                        phrases={view.settings.blockedTitlePhrases}
                        {controller}
                    />
                </section>
                <section
                    class="settings__section settings__panel-section"
                    aria-labelledby="settings-label-transfer"
                    id="settings-panel-transfer"
                    hidden={active !== 'transfer'}
                >
                    <TransferSection
                        {controller}
                        onimport={() => void tick().then(resetDrafts)}
                    />
                </section>
                <section
                    class="settings__section settings__panel-section"
                    aria-labelledby="settings-label-sync"
                    id="settings-panel-sync"
                    hidden={active !== 'sync'}
                >
                    <SyncSection
                        state={view.sync}
                        {controller}
                        open={open && active === 'sync'}
                    />
                </section>
            </div>
        </div>
    </div>
</div>
