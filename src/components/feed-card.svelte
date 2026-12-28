<script lang="ts">
    import {onMount, getContext} from 'svelte'
    import {presentation, type ImpressionTracker} from '../app/impressions'
    import type {AppController} from '../app/controller'
    import type {Card} from '../app/types'
    import {
        formatRelativeTime,
        formatDateTime,
        normalizeHttpUrl,
    } from '../scripts/utils.js'
    import {reactionLabels, type FeedbackActions} from '../app/feedback'
    import Icon from './ui/icon.svelte'
    let {
        card,
        controller,
        now,
    }: {card: Card; controller: AppController; now: number} = $props()
    let element: HTMLElement
    const href = $derived(normalizeHttpUrl(card.link))
    const label = $derived(card.usefulness.label)
    const feedback = getContext<FeedbackActions>('feedback')
    const indicator = $derived(
        card.reasons ? 'Почему рекомендуем' : 'Настроить рекомендации',
    )
    const dismissLabel = $derived(
        card.dismissed ? 'Отменить реакцию' : 'Неинтересно',
    )
    const status = $derived(card.reaction ? reactionLabels[card.reaction] : '')
    const time = $derived.by(() => {
        now
        return formatRelativeTime(card.date)
    })
    const fresh = $derived(
        !!card.date &&
            now - card.date.getTime() >= 0 &&
            now - card.date.getTime() <= 1800000,
    )
    function open(event: MouseEvent) {
        if (!href) event.preventDefault()
        else if (event.type !== 'auxclick' || event.button === 1)
            controller.open(card, presentation(element))
    }
    const impressions = getContext<ImpressionTracker>('impressions')
    onMount(() => (href ? impressions.observe(element, () => card) : undefined))
</script>

<article
    bind:this={element}
    class="feed__item"
    class:feed__item--favorite-feed={card.favorite}
    class:feed__item--visited={card.visited}
    class:feed__item--dismissed={card.dismissed}
    data-item-key={card.itemKey}
    data-card-key={card.cardKey}
>
    <a
        class="feed__item-link"
        href={href || '#'}
        target={href ? '_blank' : undefined}
        rel="noopener noreferrer"
        aria-disabled={!href || undefined}
        tabindex={href ? undefined : -1}
        data-feed-link="true"
        onclick={open}
        onauxclick={open}
    >
        <div class="feed__item-source">{card.source || 'Источник'}</div>
        <div class="feed__item-title">{card.title || 'Без заголовка'}</div>
    </a>
    <div class="feed__item-meta">
        <div
            class="feed__item-time"
            class:feed__item-time--fresh={fresh}
            title={formatDateTime(card.date)}
        >
            {time}
        </div>
        <div class="feed__item-meta-controls">
            <div class="feed__item-actions">
                <button
                    class={`btn btn--ghost feed__item-utility feed__item-utility--${card.reaction === 'like' ? 'high' : card.usefulness.tone}`}
                    class:feed__item-utility--icon-only={!card.dismissed}
                    type="button"
                    aria-haspopup="dialog"
                    title={status || indicator}
                    aria-label={indicator}
                    onclick={() => feedback.explain(card)}
                >
                    {#if card.dismissed}
                        <span class="feed__item-utility-text"
                            >{card.reaction === 'seen'
                                ? 'Уже видел'
                                : 'Неинтересно'}</span
                        >
                    {:else}
                        <Icon
                            name={card.reaction === 'like'
                                ? 'like'
                                : label === 'посетил'
                                  ? 'eye'
                                  : 'recommended'}
                            class="feed__item-utility-icon"
                        />
                    {/if}
                </button>
                <button
                    type="button"
                    class="btn btn--ghost feed__item-dismiss"
                    class:feed__item-dismiss--active={card.dismissed}
                    aria-label={dismissLabel}
                    title={dismissLabel}
                    aria-pressed={card.dismissed}
                    data-action="dismiss-feed-item"
                    onclick={() => feedback.dismiss(card)}
                    ><Icon
                        name={card.dismissed ? 'close' : 'dislike'}
                        class="feed__item-dismiss-icon"
                    /></button
                >
            </div>
        </div>
    </div>
</article>
