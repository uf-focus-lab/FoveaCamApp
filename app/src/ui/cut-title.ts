// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** For `@pointerenter` on a text that may be elided: the whole of it as its tooltip while it is cut. */
export function titleWhileCut({ currentTarget }: { currentTarget: EventTarget | null }) {
  const text = currentTarget as HTMLElement;
  if (text.scrollWidth > text.clientWidth) text.title = text.textContent!.trim();
  else text.removeAttribute("title");
}
