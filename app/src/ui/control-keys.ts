export function isFocusedControlKey(event: KeyboardEvent, control: Element | null | undefined): boolean {
  return !!control && event.target === control && control.ownerDocument.activeElement === control
    && !event.defaultPrevented && !event.isComposing;
}
