// Native light dismiss where available. Older engines send both backdrop
// clicks and clicks on the inner padding to the dialog itself.
export function dismissOnBackdrop(dialog: HTMLDialogElement) {
    if ('closedBy' in HTMLDialogElement.prototype) {
        dialog.closedBy = 'any'
        return
    }
    let startedOutside = false
    function outside(event: MouseEvent) {
        if (event.target !== dialog) return false
        const {left, top, right, bottom} = dialog.getBoundingClientRect()
        return (
            event.clientX < left ||
            event.clientX >= right ||
            event.clientY < top ||
            event.clientY >= bottom
        )
    }
    function start(event: PointerEvent) {
        startedOutside = outside(event)
    }
    function click(event: MouseEvent) {
        if (startedOutside && outside(event)) dialog.close()
        startedOutside = false
    }
    dialog.addEventListener('pointerdown', start)
    dialog.addEventListener('click', click)
    return {
        destroy() {
            dialog.removeEventListener('pointerdown', start)
            dialog.removeEventListener('click', click)
        },
    }
}
