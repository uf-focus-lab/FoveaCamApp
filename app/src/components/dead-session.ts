// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onUnmounted, provide, watch, type InjectionKey, type Ref } from "vue";

const CONTROLS = "button, input, select, textarea, a, label, [contenteditable], [draggable=true]";
/** What only shows more of the page. */
const READING = ".drawer-button, summary";
const POINTER = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "contextmenu", "dragstart", "touchstart",
  "beforeinput", "input", "change", "submit"] as const;

/** Whether an event of a page whose session died must go no further, and whether its default is a control's too. */
export function verdict(target: Element | null, page: Element | null, key?: { key: string; ctrlKey: boolean }): { stop: boolean; prevent: boolean } {
  const own = !!target && !!page?.contains(target), nowhere = !target || target === target.ownerDocument.body;
  if (!own && !(key && nowhere)) return { stop: false, prevent: false };
  const nearest = own ? target.closest(`${CONTROLS}, ${READING}`) : null;
  if (nearest?.matches(READING) || key && (key.key === "Escape" || key.key === "Tab" || key.ctrlKey && key.key === "`"))
    return { stop: false, prevent: false };
  return { stop: true, prevent: !!nearest };
}

/** Whether the window's session died, for what stands outside its page. */
export const PAGE_DEAD: InjectionKey<Ref<boolean>> = Symbol("page dead");

/** Once `dead`, nothing on the page can be operated, while it still scrolls, opens its drawer and shows its titles.
 *  Call it in the window's setup: its listeners must come before the page's own. */
export function guardDeadSession(page: Ref<HTMLElement | null>, dead: Ref<boolean>): void {
  provide(PAGE_DEAD, dead);
  const stop = (event: Event) => {
    if (!dead.value) return;
    const target = event.target instanceof Element ? event.target : null;
    const { stop, prevent } = verdict(target, page.value, event instanceof KeyboardEvent ? event : undefined);
    if (stop) event.stopImmediatePropagation();
    if (prevent) event.preventDefault();
  };
  const types = [...POINTER, "keydown", "keyup"];
  for (const type of types) window.addEventListener(type, stop, { capture: true, passive: false });
  onUnmounted(() => { for (const type of types) window.removeEventListener(type, stop, true); });
  watch(dead, (now) => {
    const focused = document.activeElement;
    if (now && focused instanceof HTMLElement && page.value?.contains(focused)) focused.blur();
  });
}
