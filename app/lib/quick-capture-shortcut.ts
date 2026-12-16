/** Shared shortcut router. Shift-S is consumed separately from capture preview. */
export type CaptureShortcutEvent = Pick<KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "repeat" |
  "preventDefault" | "stopImmediatePropagation">;

export function quickCaptureShortcut(
  event: CaptureShortcutEvent,
  save: () => void,
): boolean {
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey ||
      event.key.toLowerCase() !== "s") return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (!event.repeat) save();
  return true;
}
