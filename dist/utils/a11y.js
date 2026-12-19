export function submitIntent(event) {
    if (event.isComposing === true || event.keyCode === 229)
        return 'none';
    if (event.key !== 'Enter')
        return 'none';
    return event.shiftKey === true ? 'newline' : 'send';
}
export function isDismissKey(event) {
    if (event.isComposing === true)
        return false;
    return event.key === 'Escape' || event.key === 'Esc';
}
export function focusWhen(node, active) {
    let was = false;
    function apply(next) {
        if (next && !was)
            node.focus({ preventScroll: true });
        was = next;
    }
    apply(active);
    return {
        update: apply,
        destroy() {
            was = false;
        }
    };
}
