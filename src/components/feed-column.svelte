<script lang="ts">
    import {onMount, tick} from 'svelte'
    import type {Column} from '../app/types'
    import type {AppController} from '../app/controller'
    import {createReadingPosition} from '../app/reading'
    import FeedCard from './feed-card.svelte'
    import Icon from './ui/icon.svelte'
    import IconButton from './ui/icon-button.svelte'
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
    let newItems = $state(0)
    const pending = $derived(
        column.recommended ? (column.newRecommendations ?? 0) : newItems,
    )
    const notice = $derived.by(() => {
        if (!pending) return column.updateAvailable ? 'Обновить подборку' : ''
        const form = new Intl.PluralRules('ru').select(pending)
        if (column.recommended) {
            if (form === 'one') return pending + ' новая рекомендация'
            if (form === 'few') return pending + ' новые рекомендации'
            return pending + ' новых рекомендаций'
        }
        if (form === 'one') return pending + ' новый материал'
        if (form === 'few') return pending + ' новых материала'
        return pending + ' новых материалов'
    })
    const stories = $derived(
        column.cards.flatMap((card) => [card, ...(card.related ?? [])]),
    )
    const allRead = $derived(
        !!stories.length && stories.every((card) => card.visited),
    )
    onMount(() => {
        reading = createReadingPosition(
            element,
            content,
            (count) => (newItems = count),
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
                    aria-label={notice
                        ? notice +
                          (column.recommended
                              ? '. Показать новую подборку'
                              : '. Перейти к началу колонки')
                        : `К началу колонки «${column.title}»`}
                    onclick={() => {
                        reading?.toTop()
                        if (notice && column.recommended)
                            controller.acceptRecommendations()
                    }}
                    >{#if column.recommended}<Icon
                            name="recommended"
                            class="columns__title-icon"
                        />{/if}<span
                        class="columns__title-label"
                        class:columns__title-label--pending={!!notice}
                        >{column.title}{#if notice}<span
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
                class:columns__empty--error={column.hasErrors}
            >
                {column.loading
                    ? 'Загружаем публикации…'
                    : column.hasErrors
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
            {#each column.cards as card (card.cardKey)}<FeedCard
                    {card}
                    {controller}
                    {now}
                />{/each}
        {/if}
    </div>
</article>
