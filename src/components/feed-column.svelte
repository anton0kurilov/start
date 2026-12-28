<script lang="ts">
    import {onMount, tick} from 'svelte'
    import type {Column} from '../app/types'
    import type {AppController} from '../app/controller'
    import {createReadingPosition} from '../app/reading'
    import FeedCard from './feed-card.svelte'
    import Icon from './ui/icon.svelte'
    import IconButton from './ui/icon-button.svelte'
    import Button from './ui/button.svelte'
    let {
        column,
        controller,
        autoRead,
        now,
    }: {
        column: Column
        controller: AppController
        autoRead: boolean
        now: number
    } = $props()
    let element: HTMLElement
    let content: HTMLElement
    let reading: ReturnType<typeof createReadingPosition> | undefined
    let newItems = $state(false)
    const pending = $derived(column.newRecommendations ?? 0)
    const canUpdate = $derived(!!pending || !!column.updateAvailable)
    const notice = $derived.by(() => {
        if (!pending) return 'Обновить подборку'
        const form = new Intl.PluralRules('ru').select(pending)
        if (form === 'one') return pending + ' новая рекомендация'
        if (form === 'few') return pending + ' новые рекомендации'
        return pending + ' новых рекомендаций'
    })
    let dismissedErrors = $state('')
    const errorsKey = $derived(
        column.errors.map((e) => `${e.id}:${e.name}:${e.message}`).join('|'),
    )
    const stories = $derived(
        column.cards.flatMap((card) => [card, ...(card.related ?? [])]),
    )
    const allRead = $derived(
        !!stories.length && stories.every((card) => card.visited),
    )
    $effect(() => {
        if (!errorsKey) dismissedErrors = ''
    })
    onMount(() => {
        reading = createReadingPosition(
            element,
            content,
            (visible) => (newItems = visible),
            (keys) => void controller.read(keys, true, 'auto'),
            () => autoRead,
        )
        const key = column.key
        const observer = column.recommended
            ? null
            : new IntersectionObserver(([entry]) => {
                  controller.columnVisibility(key, entry.isIntersecting)
              })
        observer?.observe(element)
        const unsubscribe = controller.beforeUpdate(() => {
            reading?.capture()
            void tick().then(() => reading?.restore())
        })
        return () => {
            observer?.disconnect()
            if (observer) controller.columnVisibility(key, false)
            unsubscribe()
        }
    })
    $effect(() => {
        autoRead
        reading?.baseline()
    })
</script>

<article
    bind:this={element}
    class="columns__item"
    class:columns__item--recommended={column.recommended}
    data-column-key={column.key}
    onscroll={() => reading?.scroll()}
>
    <Button
        class="columns__new-items-notice"
        hidden={!newItems || canUpdate}
        aria-live="polite"
        aria-label="Новые материалы сверху. Перейти к началу колонки"
        data-action="scroll-new-items-to-top"
        onclick={() => reading?.toTop()}>↑ Новые материалы</Button
    >
    <div
        class="columns__content"
        bind:this={content}
        onscroll={() => reading?.scroll()}
    >
        <div class="columns__header">
            <h2 class="columns__header-text columns__title">
                <button
                    class="columns__top-button"
                    type="button"
                    aria-label={pending
                        ? notice + '. Показать новую подборку'
                        : canUpdate
                          ? notice
                          : `К началу колонки «${column.title}»`}
                    onclick={() => {
                        reading?.toTop()
                        if (canUpdate) controller.acceptRecommendations()
                    }}
                    >{#if column.recommended}<Icon
                            name="recommended"
                            class="columns__title-icon"
                        />{/if}<span
                        class="columns__title-label"
                        class:columns__title-label--pending={canUpdate}
                        >{column.title}{#if canUpdate}<span
                                class="columns__new-picks"
                                aria-live="polite">↑ {notice}</span
                            >{/if}</span
                    ></button
                >
            </h2>
            <IconButton
                class="columns__mark-read"
                icon="read"
                iconClass="columns__mark-read-icon"
                disabled={!column.cards.length}
                data-action="mark-column-read"
                label={allRead
                    ? 'Отметить публикации как непрочитанные'
                    : 'Отметить публикации как прочитанные'}
                onclick={() =>
                    controller.read(
                        stories.map((c) => c.itemKey),
                        !allRead,
                    )}
            />
        </div>
        {#if !column.hasFeeds}
            <div class="columns__empty">
                {column.recommended
                    ? 'Добавьте потоки, чтобы собрать рекомендации.'
                    : 'Добавьте потоки в эту колонку.'}
            </div>
        {:else if !column.cards.length}
            <div
                class="columns__empty"
                class:columns__empty--error={column.errors.length > 0}
            >
                {column.loading
                    ? 'Загружаем публикации…'
                    : column.errors.length
                      ? 'Не удалось загрузить публикации. Попробуйте обновить позже.'
                      : column.recommended
                        ? 'Рекомендуемых публикаций пока нет.'
                        : 'Здесь пока нет публикаций.'}
            </div>
        {:else}
            {#if column.learning}
                <div class="columns__learning">
                    Пока показываем свежее из ваших подписок. По мере чтения
                    подборка станет точнее.
                </div>
            {/if}
            {#if errorsKey && errorsKey !== dismissedErrors}
                <div class="columns__notice">
                    <div class="columns__notice-text">
                        Ошибка обновления: {column.errors
                            .map((e) => e.name)
                            .join(', ')}
                    </div>
                    <IconButton
                        class="columns__notice-close"
                        icon="close"
                        iconClass="columns__notice-close-icon"
                        label="Скрыть ошибку обновления"
                        onclick={() => (dismissedErrors = errorsKey)}
                    />
                </div>
            {/if}
            {#each column.cards as card (card.cardKey)}<FeedCard
                    {card}
                    {controller}
                    {now}
                />{/each}
        {/if}
    </div>
</article>
