/** A camera or matrix press can start a drag, which browsers may still follow
 * with a click when the release stays within the same element. */
export function decoderClick() {
  let start: { pointerId: number; x: number; y: number } | undefined;
  let dragged = false;

  function down(event: PointerEvent) {
    start = event.button === 0 && event.isPrimary
      ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
    dragged = false;
  }
  function move(event: PointerEvent) {
    if (start && start.pointerId === event.pointerId &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) dragged = true;
  }
  function end(event: PointerEvent) {
    move(event);
    start = undefined;
  }
  function cancel() {
    if (start) dragged = true;
    start = undefined;
  }
  function accept(event: MouseEvent) {
    const macContextClick = event.ctrlKey && !event.metaKey && /Mac/.test(navigator.platform);
    const accepted = event.button === 0 && !dragged && !macContextClick;
    dragged = false;
    start = undefined;
    return accepted;
  }
  return { down, move, end, cancel, accept };
}
