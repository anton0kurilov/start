<script lang="ts">
    import {tick} from 'svelte'
    import type {AppController} from '../app/controller'
    import type {Card, AppViewState, Reaction} from '../app/types'
    import {reactionLabels} from '../app/feedback'
    import Button from './ui/button.svelte'
    import {dismissOnBackdrop} from '../app/dialog'
    import IconButton from './ui/icon-button.svelte'
    import Icon from './ui/icon.svelte'

    let {
        controller,
        state: view,
    }: {controller: AppController; state: AppViewState} = $props()
    let dialog: HTMLDialogElement
    let active = $state.raw<Card>()
    let details = $state(false)
    let busy = $state(false)
    let paused = $state(false)
    let notice = $state.raw<{
        card: Card
        value: Reaction
        previous?: Reaction
    }>()
    let generation = $state<string>()
    const current = $derived(active && view.reactions.get(active.itemKey))
    const options = ['item', 'topic', 'source', 'seen'] as const
    const hints = {
        item: 'Убрать публикацию. Похожие материалы останутся.',
        topic: 'Реже показывать заголовки с теми же словами.',
        source: 'Показывать источник реже, сохранив подписку.',
        seen: 'Убрать все публикации об этом событии, сохранив интерес к теме.',
    }

    $effect(() => {
        if (generation !== view.feedbackGeneration) {
            notice = undefined
            dialog.close()
        }
    })
    $effect(() => {
        if (
            !notice ||
            paused ||
            active ||
            view.persistenceError ||
            view.feedCacheError
        )
            return
        const timer = setTimeout(() => (notice = undefined), 10000)
        return () => clearTimeout(timer)
    })

    export async function explain(card: Card, refine = false) {
        generation = view.feedbackGeneration
        active = card
        details = refine
        await tick()
        if (active) dialog.showModal()
    }
    export function dismiss(card: Card) {
        void apply(card, card.dismissed ? 'clear' : 'dismiss')
    }
    async function apply(card: Card, value: Reaction | 'clear', undo = false) {
        if (busy) return
        busy = true
        generation = view.feedbackGeneration
        const previous = view.reactions.get(card.itemKey)
        if (!undo && value === previous) value = 'clear'
        const before =
            details &&
            notice?.card.itemKey === card.itemKey &&
            previous === notice.value
                ? notice.previous
                : previous
        const saved = await controller.react(card, value, previous)
        busy = false
        if (!saved || generation !== view.feedbackGeneration) return
        dialog.close()
        paused = false
        notice =
            undo || value === 'clear'
                ? undefined
                : {card, value, previous: before}
    }
</script>

{#if notice && view.reactions.get(notice.card.itemKey) === notice.value && !view.persistenceError && !view.feedCacheError}
    {@const action = notice}
    <div
        class="fab__toast fab__toast--feedback"
        role="group"
        aria-label="Ваша оценка"
        onpointerenter={() => (paused = true)}
        onpointerleave={() => (paused = false)}
        onfocusin={() => (paused = true)}
        onfocusout={() => (paused = false)}
    >
        <span class="fab__toast-text" role="status"
            >{reactionLabels[action.value]}</span
        >
        {#if action.value === 'dismiss'}
            <Button
                class="btn--compact"
                onclick={() => explain(action.card, true)}>Уточнить</Button
            >
        {/if}
        <Button
            class="btn--compact"
            disabled={busy}
            onclick={() => apply(action.card, action.previous || 'clear', true)}
            >Отменить</Button
        >
    </div>
{/if}

<dialog
    use:dismissOnBackdrop
    class="popup feedback"
    bind:this={dialog}
    aria-labelledby="feedback-heading"
    onclose={() => {
        active = undefined
        details = false
        paused = false
    }}
>
    {#if active}
        {@const card = active}
        <div class="feedback__body">
            <div class="feedback__header">
                <h3 id="feedback-heading">
                    {details
                        ? 'Что учесть?'
                        : card.reasons
                          ? 'Почему рекомендуем'
                          : 'Рекомендации'}
                </h3>
                <IconButton
                    icon="close"
                    label="Закрыть"
                    class="btn--dialog-icon"
                    onclick={() => dialog.close()}
                />
            </div>
            <div class="feedback__article">{card.title}</div>
            {#if details}
                {#each options as option}
                    <Button
                        class="feedback__option"
                        disabled={busy}
                        aria-pressed={current === option}
                        onclick={() => apply(card, option)}
                    >
                        {reactionLabels[option]}
                        <span>{hints[option]}</span>
                    </Button>
                {/each}
            {:else}
                {#if card.reasons}
                    <ul class="feedback__reasons">
                        {#each card.reasons as reason}<li>{reason}</li>{/each}
                    </ul>
                {:else}
                    <div class="feedback__note">
                        В этой колонке публикации идут по времени. Ваша оценка
                        влияет на «Рекомендуемое».
                    </div>
                {/if}
                {#if card.usefulness.samples}
                    <details>
                        <summary>Оценка интереса</summary>{card.usefulness
                            .title}
                    </details>
                {/if}
                <div class="feedback__actions">
                    <Button
                        disabled={busy}
                        aria-pressed={current === 'like'}
                        onclick={() =>
                            apply(card, current === 'like' ? 'clear' : 'like')}
                    >
                        <Icon
                            name="like"
                            class="feed__item-utility-icon"
                        />Больше похожего
                    </Button>
                    <Button
                        disabled={busy}
                        aria-pressed={!!current && current !== 'like'}
                        onclick={() => apply(card, 'dismiss')}
                    >
                        <Icon
                            name="dislike"
                            class="feed__item-utility-icon"
                        />Неинтересно
                    </Button>
                </div>
                <Button class="btn--compact" onclick={() => (details = true)}
                    >Уточнить причину</Button
                >
            {/if}
            {#if current}
                <div class="feedback__current">
                    <span>{reactionLabels[current]}</span>
                    <Button
                        class="btn--compact"
                        disabled={busy}
                        onclick={() => apply(card, 'clear')}
                        >Отменить реакцию</Button
                    >
                </div>
            {/if}
            {#if view.persistenceError}<span role="alert"
                    >{view.persistenceError}</span
                >{/if}
        </div>
    {/if}
</dialog>
